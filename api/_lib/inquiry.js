"use strict";

// POST /api/contact?op=inquiry — public project inquiry (Contact and Records
// forms).
//
// Two modes (INQUIRY_STORAGE, api/_lib/config.js):
//
// E-MAIL MODE (default, the first public version — needs no migration 14):
//   1. the same checks as below (origin, honeypot, fill time, limits,
//      validation, consent);
//   2. the inquiry is e-mailed to the studio inbox (Brevo), reply-to set to
//      the sender. Nothing is stored except the duplicate record (table
//      email_notifications, migration 3: a hash and a delivery status, no
//      personal data). If this e-mail is not accepted by Brevo the visitor
//      is told it was NOT sent (503): success is never shown without it;
//   3. the confirmation e-mail goes to the visitor, with a summary of what
//      they sent (best effort, its outcome is reported as confirmation:
//      "accepted" | "not_sent").
//   Duplicates: the same e-mail address, service and description on the same
//   day (Barcelona time) is sent once; a repeat is answered from the record
//   (duplicate: true), or 409 REQUEST_IN_PROGRESS while the first is being
//   sent. A failed send can be retried by the visitor.
//   200 { sent: true, saved: false, reference: null, duplicate, confirmation }
//
// CRM MODE (INQUIRY_STORAGE=crm, needs migration 14 — not active):
//
// Order, never changed:
//   1. checks: allowed origin, honeypot, minimum fill time, in-memory limit,
//      field validation (the database checks again);
//   2. the inquiry is SAVED (public.inquiry_create, which also refuses
//      duplicates and applies the shared limits). If saving fails the
//      visitor is told it was NOT sent: success is never shown without it;
//   3. the confirmation e-mail to the visitor and the internal notification
//      to the studio are sent (Brevo), each one claimed first so it is never
//      sent twice, and the outcome of each is recorded on the inquiry
//      (accepted by the provider / failed / abandoned). A failed e-mail
//      never loses the inquiry: staff see it and can retry it (/admin).
//
// Idempotency: the page sends one submission id per form fill. The same id
// again (double click, retry after a lost answer) returns the inquiry
// already saved and only retries e-mails that were not accepted.
//
// 200 { saved: true, reference, duplicate, confirmation: "accepted" | "not_sent" }
// 400 INVALID_INPUT {fields} | CONSENT_REQUIRED | REQUEST_NOT_ACCEPTED
// 403 ORIGIN_NOT_ALLOWED  405  413  415  429 RATE_LIMITED
// 503 INQUIRIES_NOT_INSTALLED (CRM mode without migration 14) | SERVICE_UNAVAILABLE
// 409 REQUEST_IN_PROGRESS (e-mail mode: the same inquiry is being sent)

const crypto = require("crypto");
const { sendJson, sendError, allowMethods, log } = require("./http");
const { readJsonBody, BodyError } = require("./body");
const { getSiteConfig, getIpSalt, getEmailConfig, EMAIL_RE, crmEnabled } = require("./config");
const { createDedup, DEDUP_TIMEOUT_MS } = require("./email-dedup");
const { sendBrevoEmail } = require("./brevo");
const { createRateLimiter } = require("./rate-limit");
const security = require("./security");
const db = require("./db");
const mails = require("./inquiry-emails");

const PRIVACY_VERSION = "2026-12-20"; // privacy.html "Last updated"
const MAX_BODY_BYTES = 16 * 1024;
const MIN_FILL_MS = 2500;
const TIME_ZONE = "Europe/Madrid";

const INQUIRY_SERVICES = {
  recording: "Recording",
  rental: "Studio Rental",
  content: "Content Creation",
  mixing: "Mixing",
  mastering: "Mastering",
  mixmaster: "Mixing + Mastering",
  records: "MRKLL Records — Artist Submission",
  producer: "MRKLL Records — Producer Network",
  live: "Live",
  clothing: "Clothing and partnerships",
  press: "Press",
  other: "Other",
};

const BUDGETS = {
  under_250: "Under €250",
  "250_500": "€250 – €500",
  "500_1000": "€500 – €1,000",
  "1000_2500": "€1,000 – €2,500",
  over_2500: "Over €2,500",
  not_sure: "Not sure yet",
};

const KINDS = ["client_confirmation", "internal_notification"];
const own = (obj, key) => typeof key === "string" && Object.prototype.hasOwnProperty.call(obj, key);
const str = (v) => (typeof v === "string" ? v.trim() : "");
const hasControl = (v) => /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v);
const singleLine = (v) => !/[\r\n]/.test(v) && !hasControl(v);

function validDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

function madridToday(nowMs) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(nowMs));
}

// "@name", "name" or an instagram.com profile link -> "@name".
function normaliseInstagram(value) {
  let v = str(value);
  if (!v) return "";
  const m = /^(?:https?:\/\/)?(?:www\.)?instagram\.com\/([A-Za-z0-9._]{1,30})\/?(?:\?.*)?$/i.exec(v);
  if (m) v = m[1];
  v = v.replace(/^@/, "");
  return /^[A-Za-z0-9._]{1,30}$/.test(v) ? `@${v}` : null;
}

function readLinks(value) {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[\s,]+/) : [];
  const links = list.map(str).filter(Boolean);
  if (links.length > 5) return null;
  for (const link of links) {
    if (link.length > 500 || hasControl(link)) return null;
    let u;
    try { u = new URL(link); } catch { return null; }
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  }
  return links;
}

// Returns { data } or { fields: [invalid field names] }.
function validateInquiry(body, nowMs = Date.now()) {
  const fields = [];
  const name = str(body.name);
  const email = str(body.email).toLowerCase();
  const artist = str(body.artist);
  const instagram = normaliseInstagram(body.instagram);
  const service = str(body.service).toLowerCase() || "other";
  const description = str(body.description);
  const notes = str(body.notes);
  const deadline = str(body.deadline);
  const budget = str(body.budget);
  const page = str(body.page);
  const links = readLinks(body.links);
  let tracks = null;

  if (name.length < 2 || name.length > 100 || !singleLine(name)) fields.push("name");
  if (!EMAIL_RE.test(email) || email.length > 254) fields.push("email");
  if (artist.length > 100 || !singleLine(artist)) fields.push("artist");
  if (instagram === null) fields.push("instagram");
  if (!own(INQUIRY_SERVICES, service)) fields.push("service");
  if (description.length < 10 || description.length > 4000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(description)) fields.push("description");
  if (body.tracks !== undefined && body.tracks !== null && String(body.tracks).trim() !== "") {
    const n = typeof body.tracks === "number" ? body.tracks : /^\s*\d{1,3}\s*$/.test(String(body.tracks)) ? Number(body.tracks) : NaN;
    if (Number.isInteger(n) && n >= 1 && n <= 100) tracks = n;
    else fields.push("tracks");
  }
  if (deadline) {
    const today = madridToday(nowMs);
    const latest = `${Number(today.slice(0, 4)) + 3}${today.slice(4)}`;
    if (!validDate(deadline) || deadline < today || deadline > latest) fields.push("deadline");
  }
  if (links === null) fields.push("links");
  if (budget && !own(BUDGETS, budget)) fields.push("budget");
  if (notes.length > 2000 || hasControl(notes)) fields.push("notes");
  if (!security.isUuid(str(body.submissionId))) fields.push("submissionId");
  if (fields.length) return { fields };
  if (body.consent !== true) return { consent: true };
  return {
    data: {
      submissionId: str(body.submissionId).toLowerCase(),
      name, email, artist: artist || null, instagram: instagram || null, service,
      description, tracks, deadline: deadline || null, links, budget: budget || null, notes: notes || null,
      page: /^\/[A-Za-z0-9._\-/]{0,119}$/.test(page) ? page : null,
    },
  };
}

function contentHash(d) {
  const norm = (v) => String(v || "").replace(/\s+/g, " ").trim().toLowerCase();
  return crypto.createHash("sha256").update([d.email, d.service, norm(d.description)].join("\u0000")).digest("hex");
}

function submittedLabel(nowMs) {
  return `${new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE, weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(nowMs))} (Barcelona time)`;
}

// The studio inbox for inquiries: INQUIRY_NOTIFICATION_EMAIL, else the
// existing STUDIO_NOTIFICATION_EMAIL (api/_lib/config.js). Kept out of the
// public repository on purpose.
function notificationRecipient(env, emailConfig) {
  const v = str(env.INQUIRY_NOTIFICATION_EMAIL);
  if (v && EMAIL_RE.test(v)) return { email: v, name: "MRKLL" };
  return emailConfig.studio;
}

// Sends the e-mails of one inquiry that are not accepted yet. Each one is
// claimed in the database first (a second request cannot send it too), then
// the outcome is recorded. Never throws for an e-mail problem.
// inquiry: { id, reference, name, email, artist, instagram, service, description, tracks, deadline, links, budget, notes, page, createdAt? }
// Returns { client_confirmation: outcome, internal_notification: outcome }
// outcome: accepted | failed | abandoned | skipped (already accepted or being sent) | error (not recorded)
async function deliverInquiryEmails({ repository, inquiry, env, getEmail, sendEmail, siteUrl, nowMs, force = false, kinds = KINDS }) {
  const outcome = {};
  let config = null;
  let configProblem = null;
  try {
    config = getEmail();
  } catch (error) {
    configProblem = "email_not_configured";
    log("error", "inquiry_email_config_error", { message: error && error.message });
  }

  await Promise.all(kinds.map(async (kind) => {
    let claimed;
    try {
      claimed = await repository.inquiryEmailClaim(inquiry.id, kind, force);
    } catch (error) {
      log("error", "inquiry_email_claim_failed", { kind, code: error && error.code });
      outcome[kind] = "error";
      return;
    }
    if (!claimed) { outcome[kind] = "skipped"; return; }

    let result = "failed";
    let messageId = null;
    let problem = configProblem;
    if (config) {
      const message = kind === "client_confirmation"
        ? mails.clientConfirmation({
          siteUrl, inquiry, serviceLabel: INQUIRY_SERVICES[inquiry.service] || inquiry.service,
          budgetLabel: inquiry.budget ? BUDGETS[inquiry.budget] : null,
        })
        : mails.internalNotification({
          inquiry,
          serviceLabel: INQUIRY_SERVICES[inquiry.service] || inquiry.service,
          budgetLabel: inquiry.budget ? BUDGETS[inquiry.budget] : null,
          submittedAt: submittedLabel(nowMs),
          adminUrl: siteUrl ? `${siteUrl.replace(/\/$/, "")}/admin#inquiry=${inquiry.id}` : null,
          siteUrl,
        });
      const to = kind === "client_confirmation" ? { email: inquiry.email, name: inquiry.name } : notificationRecipient(env, config);
      try {
        const r = await sendEmail({
          apiKey: config.apiKey,
          sender: config.sender,
          to,
          replyTo: kind === "client_confirmation" ? config.studio : { email: inquiry.email, name: inquiry.name },
          subject: message.subject,
          html: message.html,
          text: message.text,
          tags: ["inquiry", kind],
        });
        result = "accepted";
        messageId = r && r.messageId ? r.messageId : null;
        problem = null;
      } catch (error) {
        result = error && error.retryable === false ? "abandoned" : "failed";
        problem = (error && (error.hint || error.code)) || "send_failed";
        log("warn", "inquiry_email_failed", { kind, reference: inquiry.reference, hint: problem, status: error && error.status });
      }
    }
    try {
      await repository.inquiryEmailComplete(inquiry.id, kind, result, messageId, problem);
    } catch (error) {
      log("error", "inquiry_email_record_failed", { kind, code: error && error.code });
    }
    outcome[kind] = result;
  }));
  return outcome;
}

// E-mail mode: the studio e-mail first (it decides success), then the
// receipt to the visitor. See the header for the answers.
async function sendInquiryByEmail({ res, d, env, getEmail, sendEmail, getRepository, siteUrl, nowMs, dedupTimeoutMs }) {
  let config;
  try {
    config = getEmail();
  } catch (error) {
    log("error", "inquiry_email_config_error", { message: error && error.message });
    return sendError(res, 503, "SERVICE_UNAVAILABLE", "Your inquiry could not be sent right now. Nothing was sent.");
  }

  const dedup = createDedup(getRepository, contentHash(d), `${d.service}:${madridToday(nowMs)}`, dedupTimeoutMs, "inquiry");
  const claimed = dedup ? await dedup.claim("studio") : null;
  if (claimed === false) {
    const studioStatus = await dedup.status("studio");
    if (studioStatus === "sent") {
      const ackStatus = await dedup.status("ack");
      log("info", "inquiry_duplicate", { service: d.service, mode: "email" });
      return sendJson(res, 200, { sent: true, saved: false, reference: null, duplicate: true, confirmation: ackStatus === "sent" ? "accepted" : "not_sent" });
    }
    log("info", "inquiry_in_progress", { service: d.service, status: studioStatus });
    return sendError(res, 409, "REQUEST_IN_PROGRESS",
      "Your inquiry is still being sent. Please wait a few seconds before trying again.", {}, { "Retry-After": "5" });
  }

  const inquiry = { ...d, id: null, reference: null };
  const internal = mails.internalNotification({
    inquiry,
    serviceLabel: INQUIRY_SERVICES[d.service] || d.service,
    budgetLabel: d.budget ? BUDGETS[d.budget] : null,
    submittedAt: submittedLabel(nowMs),
    adminUrl: null,
    siteUrl,
  });
  try {
    const sent = await sendEmail({
      apiKey: config.apiKey,
      sender: config.sender,
      to: notificationRecipient(env, config),
      replyTo: { email: d.email, name: d.name },
      subject: internal.subject,
      html: internal.html,
      text: internal.text,
      tags: ["inquiry", "internal_notification"],
    });
    if (claimed) await dedup.complete("studio", true, sent && sent.messageId);
  } catch (error) {
    log("error", "inquiry_send_failed", { service: d.service, status: error && error.status, hint: error && (error.hint || error.code) });
    if (claimed) await dedup.complete("studio", false, null, (error && (error.hint || error.code)) || "send_failed");
    return sendError(res, 503, "SERVICE_UNAVAILABLE", "Your inquiry could not be sent right now. Nothing was sent.");
  }

  // The studio has it: from here on the answer is a success.
  let confirmation = "not_sent";
  const ackClaimed = dedup ? await dedup.claim("ack") : null;
  if (ackClaimed !== false) {
    const receipt = mails.clientConfirmation({
      siteUrl, inquiry, serviceLabel: INQUIRY_SERVICES[d.service] || d.service, budgetLabel: d.budget ? BUDGETS[d.budget] : null,
    });
    try {
      const sent = await sendEmail({
        apiKey: config.apiKey,
        sender: config.sender,
        to: { email: d.email, name: d.name },
        replyTo: config.studio,
        subject: receipt.subject,
        html: receipt.html,
        text: receipt.text,
        tags: ["inquiry", "client_confirmation"],
      });
      confirmation = "accepted";
      if (ackClaimed) await dedup.complete("ack", true, sent && sent.messageId);
    } catch (error) {
      log("warn", "inquiry_receipt_failed", { service: d.service, status: error && error.status, hint: error && (error.hint || error.code) });
      if (ackClaimed) await dedup.complete("ack", false, null, (error && (error.hint || error.code)) || "send_failed");
    }
  } else if ((await dedup.status("ack")) === "sent") {
    confirmation = "accepted";
  }
  log("info", "inquiry_sent", { service: d.service, mode: "email", confirmation });
  return sendJson(res, 200, { sent: true, saved: false, reference: null, duplicate: false, confirmation });
}

const KNOWN_ERRORS = {
  INQUIRY_INVALID: [400, "INVALID_INPUT", "Please check the form."],
  INQUIRY_CONSENT_REQUIRED: [400, "CONSENT_REQUIRED", "Please confirm that you have read the privacy notice."],
  INQUIRY_RATE_LIMITED: [429, "RATE_LIMITED", "Too many inquiries right now. Please try again later."],
};

const NOT_INSTALLED = new Set(["42883", "42P01", "PGRST202", "PGRST205"]);

function createInquiryHandler({
  env = process.env,
  getSite = () => getSiteConfig(env),
  getSalt = () => getIpSalt(env),
  getEmail = () => getEmailConfig(env),
  sendEmail = sendBrevoEmail,
  getRepository = db.getRepository,
  perClient = createRateLimiter({ limit: 5, windowMs: 10 * 60 * 1000 }),
  perInstance = createRateLimiter({ limit: 60, windowMs: 10 * 60 * 1000 }),
  instanceSalt = crypto.randomBytes(32).toString("hex"),
  minFillMs = MIN_FILL_MS,
  now = () => Date.now(),
  dedupTimeoutMs = DEDUP_TIMEOUT_MS,
} = {}) {
  return async function inquiry(req, res) {
    if (!allowMethods(req, res, ["POST"])) return;
    res.setHeader("Cache-Control", "no-store");

    let site;
    try {
      site = getSite();
    } catch (error) {
      log("error", "inquiry_config_error", { message: error && error.message });
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Your inquiry could not be sent right now.");
    }
    if (!security.isAllowedOrigin(req, site.allowedOrigins)) {
      return sendError(res, 403, "ORIGIN_NOT_ALLOWED", "Request not allowed.");
    }

    let body;
    try {
      body = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
    } catch (error) {
      if (error instanceof BodyError) return sendError(res, error.status, error.code, error.message);
      return sendError(res, 400, "INVALID_JSON", "Invalid JSON body.");
    }

    const elapsed = Number(body.elapsedMs);
    if ((typeof body.website === "string" && body.website.trim() !== "") || !Number.isFinite(elapsed) || elapsed < minFillMs) {
      log("info", "inquiry_dropped", { reason: typeof body.website === "string" && body.website.trim() ? "honeypot" : "too_fast" });
      return sendError(res, 400, "REQUEST_NOT_ACCEPTED", "Your inquiry could not be sent.");
    }

    const t = now();
    const result = validateInquiry(body, t);
    if (result.fields) return sendError(res, 400, "INVALID_INPUT", "Please check the form.", { fields: result.fields });
    if (result.consent) return sendError(res, 400, "CONSENT_REQUIRED", KNOWN_ERRORS.INQUIRY_CONSENT_REQUIRED[2], { fields: ["consent"] });

    const ip = security.getClientIp(req);
    const client = perClient.take(security.hashIp(ip, instanceSalt));
    const instance = client.allowed ? perInstance.take("all") : client;
    if (!instance.allowed) {
      return sendError(res, 429, "RATE_LIMITED", "Too many inquiries right now. Please try again later.", {},
        { "Retry-After": String(instance.retryAfterSeconds) });
    }

    if (!crmEnabled(env)) {
      return sendInquiryByEmail({
        res, d: result.data, env, getEmail, sendEmail, getRepository, siteUrl: site.siteUrl, nowMs: t, dedupTimeoutMs,
      });
    }

    let ipHash = null;
    try {
      ipHash = security.hashIp(`inquiry:${ip}`, getSalt());
    } catch (error) {
      log("warn", "inquiry_ip_salt_missing", { message: error && error.message });
    }

    const d = result.data;
    let repository, saved;
    try {
      repository = getRepository();
      saved = await repository.inquiryCreate(d.submissionId, d.name, d.email, d.artist, d.instagram, d.service, d.description,
        d.tracks, d.deadline, d.links, d.budget, d.notes, true, PRIVACY_VERSION, contentHash(d), ipHash, d.page);
    } catch (error) {
      const known = error && error.code === "P0001" ? KNOWN_ERRORS[String(error.message || "").trim()] : null;
      if (known) {
        log("info", "inquiry_refused", { code: error.message });
        return sendError(res, known[0], known[1], known[2], known[1] === "CONSENT_REQUIRED" ? { fields: ["consent"] } : {},
          known[0] === 429 ? { "Retry-After": "3600" } : undefined);
      }
      if (error && NOT_INSTALLED.has(error.code)) {
        log("warn", "inquiries_not_installed", { code: error.code });
        return sendError(res, 503, "INQUIRIES_NOT_INSTALLED", "Your inquiry could not be sent: the form is not available yet. Please e-mail us.");
      }
      log("error", "inquiry_save_failed", { message: error && error.message, code: error && error.code });
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Your inquiry could not be sent right now. Nothing was saved.");
    }

    // Saved: from here on the answer is a success whatever happens to the e-mails.
    const inquiry = { ...d, id: saved.id, reference: saved.reference };
    let emails = {};
    try {
      emails = await deliverInquiryEmails({ repository, inquiry, env, getEmail, sendEmail, siteUrl: site.siteUrl, nowMs: t });
    } catch (error) {
      log("error", "inquiry_email_delivery_crashed", { message: error && error.message });
    }
    const previously = (saved.emails && saved.emails.client_confirmation && saved.emails.client_confirmation.status) || null;
    const confirmation = emails.client_confirmation === "accepted" || (emails.client_confirmation === "skipped" && previously === "accepted")
      ? "accepted" : "not_sent";
    log("info", "inquiry_saved", {
      reference: saved.reference, duplicate: saved.created === false, service: d.service,
      client: emails.client_confirmation || null, internal: emails.internal_notification || null,
    });
    return sendJson(res, 200, { saved: true, reference: saved.reference, duplicate: saved.created === false, confirmation });
  };
}

module.exports = {
  createInquiryHandler, validateInquiry, deliverInquiryEmails, sendInquiryByEmail, contentHash, notificationRecipient,
  INQUIRY_SERVICES, BUDGETS, PRIVACY_VERSION, KINDS,
};
