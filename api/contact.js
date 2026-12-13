"use strict";

// POST /api/contact — project requests from the website forms (booking.html)
// and studio rental requests (studio-rental.html).
// Body (JSON): { name, email, phone?, service, projectType?, preferredDate?,
//                preferredTime?, message, page?, website (honeypot), elapsedMs }
//
// The request is e-mailed to the studio (Brevo), with reply-to set to the
// sender. Nothing is stored. The sender then gets a fixed-text
// acknowledgement that repeats nothing they typed except the chosen service
// and date, so the form cannot relay arbitrary content to a third party
// (honeypot, timing and rate limits apply before anything is sent).
//
// 200 { sent: true, confirmation }   confirmation: the acknowledgement left
//     (bots get { sent: true } and nothing is sent)
// 400 INVALID_INPUT { fields: [...] } | INVALID_JSON   403 ORIGIN_NOT_ALLOWED
// 405  413  415  429 RATE_LIMITED (Retry-After)  500 CONFIG_ERROR
// 503 SERVICE_UNAVAILABLE

const crypto = require("crypto");
const { sendJson, sendError, allowMethods, log } = require("./_lib/http");
const { readJsonBody, BodyError } = require("./_lib/body");
const { getSiteConfig, getEmailConfig, EMAIL_RE } = require("./_lib/config");
const { createRateLimiter } = require("./_lib/rate-limit");
const security = require("./_lib/security");
const { templates } = require("./_lib/emails");
const { sendBrevoEmail } = require("./_lib/brevo");
const { previewDetail } = require("./_lib/diagnostics");

const MAX_BODY_BYTES = 16 * 1024; // 3000 characters of non-Latin text fit
const MIN_FILL_MS = 2500; // faster than this is a script

const SERVICES = {
  recording: "Recording",
  content: "Content Creation",
  mixing: "Mixing",
  mastering: "Mastering",
  mixmaster: "Mixing + Mastering",
  rental: "Studio Rental", // studio-rental.html: self-operated, no engineer
  records: "Records — Artist Submission", // records.html: project submission
  other: "Other",
};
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
    const message = templates.contact_request({ ...d, serviceLabel: SERVICES[d.service] });
    try {
      await sendEmail({
        apiKey: email.apiKey,
        sender: email.sender,
        to: email.studio,
        replyTo: { email: d.email, name: d.name },
        subject: message.subject,
        html: message.html,
        text: message.text,
        tags: ["mrkll-website", `contact-${d.service}`],
      });
    } catch (error) {
      log("error", "contact_send_failed", {
        service: d.service, message: error && error.message, status: error && error.status, hint: error && error.hint,
      });
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Your request could not be sent. Please try again or e-mail us.",
        previewDetail({ reason: (error && error.hint) || "email_failed", providerStatus: error && error.status }, env));
    }

    // The request is accepted once the studio has it. The acknowledgement to
    // the sender is best effort: its failure is reported, not hidden.
    let confirmation = false;
    try {
      const ack = templates.contact_ack({
        serviceLabel: SERVICES[d.service], preferredDate: d.preferredDate, preferredTime: d.preferredTime,
        isRental: d.service === "rental",
      });
      await sendEmail({
        apiKey: email.apiKey, sender: email.sender, to: { email: d.email }, replyTo: email.studio,
        subject: ack.subject, html: ack.html, text: ack.text, tags: ["mrkll-website", `contact-ack-${d.service}`],
      });
      confirmation = true;
    } catch (error) {
      log("error", "contact_ack_failed", { service: d.service, status: error && error.status, hint: error && error.hint });
    }

    log("info", "contact_sent", { service: d.service, confirmation });
    return sendJson(res, 200, { sent: true, confirmation });
  };
}

module.exports = createContactHandler();
module.exports.createContactHandler = createContactHandler;
module.exports.validateContact = validateContact;
module.exports.SERVICES = SERVICES;
module.exports.PROJECT_TYPES = PROJECT_TYPES;
