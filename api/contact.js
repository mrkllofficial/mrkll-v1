"use strict";

// POST /api/contact — the contact form (contact.html, records.html).
// POST /api/contact?op=inquiry — project inquiry: saved first (migration 14),
// then confirmation + internal e-mails (api/_lib/inquiry.js).
// POST /api/contact?op=request — registers a WhatsApp booking request
//   (Recording, Studio Rental, Mix & Master, project requests) and returns
//   its server reference: api/_lib/request-create.js. Both share this one
//   Vercel Function (the Hobby plan allows at most 12).
// Body (JSON): { name, email, phone?, service, projectType?, preferredDate?,
//                preferredTime?, message, page?, website (honeypot), elapsedMs }
//
// The request is e-mailed to the studio (Brevo), with reply-to set to the
// sender. Its content is not stored. The sender then gets a fixed-text
// acknowledgement that repeats nothing they typed except the chosen service
// and date, so the form cannot relay arbitrary content to a third party
// (honeypot, timing and rate limits apply before anything is sent).
//
// Duplicates: each form fill carries a random `submissionId`. The first
// request with that id is e-mailed; a repeat (double click, a retry after a
// lost answer) is answered from the record of the first one and sends
// nothing again. The record (table email_notifications, migration 3) holds a
// hash of the id, the kind of e-mail and its delivery status — no name,
// address or message. If the database cannot be reached the request is
// still e-mailed (without duplicate protection): the request matters more.
//
// 200 { sent: true, confirmation[, duplicate: true] }
//     confirmation: the acknowledgement to the sender left
//     (bots get { sent: true } and nothing is sent)
// 400 INVALID_INPUT { fields: [...] } | INVALID_JSON   403 ORIGIN_NOT_ALLOWED
// 405  413  415  429 RATE_LIMITED (Retry-After)  500 CONFIG_ERROR
// 409 REQUEST_IN_PROGRESS  the same submission is being sent right now
// 503 SERVICE_UNAVAILABLE   nothing was sent: the customer is told so

const crypto = require("crypto");
const { sendJson, sendError, allowMethods, getQuery, log } = require("./_lib/http");
const { readJsonBody, BodyError } = require("./_lib/body");
const { getSiteConfig, getEmailConfig, EMAIL_RE } = require("./_lib/config");
const { createRateLimiter } = require("./_lib/rate-limit");
const security = require("./_lib/security");
const { templates } = require("./_lib/emails");
const { sendBrevoEmail } = require("./_lib/brevo");
const { previewDetail } = require("./_lib/diagnostics");
const db = require("./_lib/db");
const { createRequestHandler } = require("./_lib/request-create");
const { createInquiryHandler } = require("./_lib/inquiry");

const MAX_BODY_BYTES = 16 * 1024; // 3000 characters of non-Latin text fit
const MIN_FILL_MS = 2500; // faster than this is a script
const DEDUP_TIMEOUT_MS = 3000; // the duplicate check never delays a request for long
const SUBMISSION_ID_RE = /^[A-Za-z0-9-]{16,64}$/;

// Duplicate protection, best effort: every failure of the record turns it off
// for this request (null) instead of blocking the request.
function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function createDedup(getRepository, submissionId, service, timeoutMs = DEDUP_TIMEOUT_MS) {
  if (!SUBMISSION_ID_RE.test(submissionId)) return null;
  let repository;
  try {
    repository = getRepository();
  } catch (error) {
    log("warn", "contact_dedup_unavailable", { reason: (error && error.name) || "Error" });
    return null;
  }
  if (!repository || typeof repository.claimNotification !== "function") return null;
  const base = `contact:${crypto.createHash("sha256").update(`${service}:${submissionId}`).digest("hex").slice(0, 40)}`;
  const safe = async (what, fn, fallback) => {
    try {
      return await withTimeout(fn(), timeoutMs);
    } catch (error) {
      log("warn", "contact_dedup_failed", { what, message: error && error.message, code: error && error.code });
      return fallback;
    }
  };
  return {
    key: (part) => `${base}:${part}`,
    // true: go ahead and send; false: already sent / being sent; null: no record available.
    claim: (part) => safe("claim", () => repository.claimNotification(`${base}:${part}`, null, `contact_${part}`), null),
    status: (part) => safe("status", () => repository.notificationStatus(`${base}:${part}`), null),
    // A failed e-mail is recorded as "failed" (never "abandoned"), so the
    // customer's retry with the same submission can send it once fixed.
    complete: (part, ok, messageId, errorCode) => safe("complete",
      () => repository.completeNotification(`${base}:${part}`, ok ? "sent" : "failed", messageId || null, ok ? null : String(errorCode || "send_failed").slice(0, 80)), null),
  };
}

const SERVICES = {
  recording: "Recording",
  content: "Content Creation",
  mixing: "Mixing",
  mastering: "Mastering",
  mixmaster: "Mixing + Mastering",
  rental: "Studio Rental", // studio-rental.html: self-operated, no engineer
  records: "Records — Artist Submission", // records.html#submit, role: rapper, singer, artist or band, other
  producer: "Records — Producer Network", // records.html#submit, role: producer, beatmaker, sound designer (expression of interest)
  clothing: "Clothing — First Drop Interest", // reservation interest by e-mail; clothing.html now reserves through WhatsApp only (kept for older pages and links)
  other: "Other",
};
// Services a WhatsApp booking request (?op=request) may name: not the two
// expressions of interest above, which are never bookings.
const PROJECT_SERVICES = Object.fromEntries(Object.entries(SERVICES).filter(([key]) => key !== "producer" && key !== "clothing"));
const PROJECT_TYPES = ["Single", "EP", "Album", "Podcast", "Video Content", "Other"];

const str = (v) => (typeof v === "string" ? v.trim() : "");
const hasControl = (v) => /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v);
const singleLine = (v) => !/[\r\n]/.test(v) && !hasControl(v);

function validDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

// Returns { data } or { fields: [names of invalid fields] }.
function validateContact(body) {
  const data = {
    name: str(body.name),
    email: str(body.email).toLowerCase(),
    phone: str(body.phone),
    service: str(body.service).toLowerCase(),
    projectType: str(body.projectType),
    preferredDate: str(body.preferredDate),
    preferredTime: str(body.preferredTime),
    message: str(body.message).replace(/\r\n?/g, "\n"),
    page: str(body.page),
  };
  const fields = [];
  if (data.name.length < 2 || data.name.length > 100 || !singleLine(data.name)) fields.push("name");
  if (data.email.length > 254 || !EMAIL_RE.test(data.email)) fields.push("email");
  if (data.phone && !/^[+()0-9 .-]{6,30}$/.test(data.phone)) fields.push("phone");
  if (!Object.prototype.hasOwnProperty.call(SERVICES, data.service)) fields.push("service");
  if (data.projectType && !PROJECT_TYPES.includes(data.projectType)) fields.push("projectType");
  if (data.preferredDate && !validDate(data.preferredDate)) fields.push("preferredDate");
  if (data.preferredTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(data.preferredTime)) fields.push("preferredTime");
  if (data.message.length < 10 || data.message.length > 3000 || hasControl(data.message.replace(/[\n\t]/g, ""))) fields.push("message");
  if (!/^\/[A-Za-z0-9._/-]{0,100}$/.test(data.page)) data.page = "";
  return fields.length ? { fields } : { data };
}

function createContactHandler({
  getSite = getSiteConfig,
  getEmail = getEmailConfig,
  sendEmail = sendBrevoEmail,
  // Best effort per warm instance (see api/_lib/rate-limit.js).
  perClient = createRateLimiter({ limit: 5, windowMs: 10 * 60 * 1000 }),
  perInstance = createRateLimiter({ limit: 40, windowMs: 10 * 60 * 1000 }),
  salt = crypto.randomBytes(32).toString("hex"), // instance-only: raw IPs are never kept
  env = process.env,
  getRepository = db.getRepository,
  dedupTimeoutMs = DEDUP_TIMEOUT_MS,
} = {}) {
  return async function contact(req, res) {
    if (!allowMethods(req, res, ["POST"])) return;

    let site, email;
    try {
      site = getSite();
      email = getEmail();
    } catch (error) {
      log("error", "contact_config_error", { message: error && error.message });
      // Preview only: which variable is missing or invalid (names, never values).
      return sendError(res, 500, "CONFIG_ERROR", "The form is temporarily unavailable. Please e-mail us instead.",
        previewDetail({ reason: "configuration", detail: error && error.name === "ConfigError" ? error.message : undefined }, env));
    }

    if (!security.isAllowedOrigin(req, site.allowedOrigins)) {
      log("info", "contact_origin_refused", { origin: String(req.headers.origin || "").slice(0, 200) });
      return sendError(res, 403, "ORIGIN_NOT_ALLOWED", "Request not allowed.",
        previewDetail({ reason: "origin_not_allowed", hint: "SITE_URL host differs from this deployment" }, env));
    }

    let body;
    try {
      body = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
    } catch (error) {
      if (error instanceof BodyError) return sendError(res, error.status, error.code, error.message);
      return sendError(res, 400, "INVALID_JSON", "Invalid JSON body.");
    }

    // Bots: same answer as a person, nothing sent.
    const elapsed = Number(body.elapsedMs);
    if (str(body.website) !== "" || !Number.isFinite(elapsed) || elapsed < MIN_FILL_MS) {
      log("info", "contact_dropped", { reason: str(body.website) ? "honeypot" : "too_fast" });
      return sendJson(res, 200, { sent: true });
    }

    const result = validateContact(body);
    if (result.fields) {
      return sendError(res, 400, "INVALID_INPUT", "Please check the highlighted fields.", { fields: result.fields });
    }

    // Only valid requests count towards the limits.
    const client = perClient.take(security.hashIp(security.getClientIp(req), salt));
    const instance = client.allowed ? perInstance.take("all") : client;
    if (!instance.allowed) {
      log("info", "contact_rate_limited", {});
      return sendError(res, 429, "RATE_LIMITED", "Too many requests. Please try again later or e-mail us.", {},
        { "Retry-After": String(instance.retryAfterSeconds) });
    }

    const d = result.data;
    const dedup = createDedup(getRepository, str(body.submissionId), d.service, dedupTimeoutMs);

    // 1. The request to the studio, at most once per submission.
    const claimed = dedup ? await dedup.claim("studio") : null;
    if (claimed === false) {
      const studioStatus = await dedup.status("studio");
      if (studioStatus === "sent") {
        const ackStatus = await dedup.status("ack");
        log("info", "contact_duplicate", { service: d.service });
        return sendJson(res, 200, { sent: true, confirmation: ackStatus === "sent", duplicate: true });
      }
      // Being sent by the first request right now (or the record is unreadable).
      log("info", "contact_in_progress", { service: d.service, status: studioStatus });
      return sendError(res, 409, "REQUEST_IN_PROGRESS",
        "Your request is still being sent. Please wait a few seconds before trying again.", {}, { "Retry-After": "5" });
    }

    const message = templates.contact_request({ ...d, serviceLabel: SERVICES[d.service] });
    try {
      const sent = await sendEmail({
        apiKey: email.apiKey,
        sender: email.sender,
        to: email.studio,
        replyTo: { email: d.email, name: d.name },
        subject: message.subject,
        html: message.html,
        text: message.text,
        tags: ["mrkll-website", `contact-${d.service}`],
      });
      if (claimed) await dedup.complete("studio", true, sent && sent.messageId);
    } catch (error) {
      log("error", "contact_send_failed", {
        service: d.service, message: error && error.message, status: error && error.status, hint: error && error.hint,
      });
      if (claimed) await dedup.complete("studio", false, null, (error && error.hint) || "email_failed");
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Your request could not be sent. Please try again or e-mail us.",
        previewDetail({ reason: (error && error.hint) || "email_failed", providerStatus: error && error.status }, env));
    }

    // 2. The request is accepted once the studio has it. The acknowledgement
    // to the sender is best effort: its failure is reported, not hidden.
    let confirmation = false;
    const ackClaimed = dedup ? await dedup.claim("ack") : null;
    if (ackClaimed !== false) {
      try {
        const ack = templates.contact_ack({
          serviceLabel: SERVICES[d.service], preferredDate: d.preferredDate, preferredTime: d.preferredTime,
          isRental: d.service === "rental", isClothing: d.service === "clothing", isProducer: d.service === "producer",
        });
        const sent = await sendEmail({
          apiKey: email.apiKey, sender: email.sender, to: { email: d.email }, replyTo: email.studio,
          subject: ack.subject, html: ack.html, text: ack.text, tags: ["mrkll-website", `contact-ack-${d.service}`],
        });
        confirmation = true;
        if (ackClaimed) await dedup.complete("ack", true, sent && sent.messageId);
      } catch (error) {
        log("error", "contact_ack_failed", { service: d.service, status: error && error.status, hint: error && error.hint });
        if (ackClaimed) await dedup.complete("ack", false, null, (error && error.hint) || "email_failed");
      }
    } else {
      confirmation = (await dedup.status("ack")) === "sent";
    }

    log("info", "contact_sent", { service: d.service, confirmation });
    return sendJson(res, 200, { sent: true, confirmation });
  };
}

// ?op=request -> WhatsApp booking request; no op -> contact form.
function createContactRouter({ contact, request, inquiry }) {
  return async function contactRouter(req, res) {
    const op = String(getQuery(req).op || "");
    if (op === "request") return request(req, res);
    if (op === "inquiry" && inquiry) return inquiry(req, res);
    if (op) return sendError(res, 404, "NOT_FOUND", "Not found.");
    return contact(req, res);
  };
}

module.exports = createContactRouter({
  contact: createContactHandler(),
  request: createRequestHandler({ projectServices: PROJECT_SERVICES }),
  inquiry: createInquiryHandler(),
});
module.exports.createContactHandler = createContactHandler;
module.exports.createContactRouter = createContactRouter;
module.exports.validateContact = validateContact;
module.exports.SERVICES = SERVICES;
module.exports.PROJECT_SERVICES = PROJECT_SERVICES;
module.exports.createDedup = createDedup;
module.exports.PROJECT_TYPES = PROJECT_TYPES;
