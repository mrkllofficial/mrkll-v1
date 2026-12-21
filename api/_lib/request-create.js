"use strict";

// POST /api/contact?op=request — a Recording, Studio Rental, Mix & Master or
// project request (the forms with a calendar or a fixed price).
//
// The agreed process for the first public version: the request is e-mailed
// to the MRKLL team with everything the customer sent, the customer gets a
// confirmation e-mail with a summary, and the team follows up personally.
// Nothing is booked, reserved or charged by the website.
//
// Order:
//   1. checks: allowed origin, honeypot, minimum time on the page, field
//      validation (service, date, time, people, name, e-mail, phone, notes),
//      in-memory limit per instance; the e-mail service must be configured
//      (otherwise 503 and nothing is registered or sent);
//   2. the request is registered (migration 9: kind, service, time and price
//      snapshot only — never a name, e-mail, phone or notes) and gets its
//      reference MRK-R-XXXXXXXX. The database limits apply (10 per hour per
//      keyed-hash address, 300 per hour in total). If the register cannot be
//      reached, the request is still e-mailed, without a reference;
//   3. the team e-mail (Brevo, reply-to the customer). If it is not accepted
//      the customer is told the request was NOT sent (503): success is never
//      shown without it, and the same request can be sent again;
//   4. the confirmation e-mail to the customer (best effort; reported as
//      confirmation: "accepted" | "not_sent").
// Duplicates: the same request (clientRef, see js/whatsapp.js) from the same
// e-mail address is e-mailed once (record of migration 3, table
// email_notifications: a hash and a status, no personal data); a repeat is
// answered from the record (duplicate: true), or 409 REQUEST_IN_PROGRESS while
// the first one is being sent.
//
// Body (JSON): { clientRef, kind, serviceId, date?, time?, people?, name,
//                email, phone?, notes?, details?: [[label, value]],
//                website (honeypot), elapsedMs }
//   kind: recording | rental | mix | project
//   people: how many people come to the studio, 1 to catalog.STUDIO_MAX_PEOPLE
//           (4). Required for recording and rental, optional for a project
//           request, ignored for mix (nobody comes to the studio).
//   details: extra lines the page shows the customer (rental use, artist,
//           track title…), e-mailed as sent; the service, date, time,
//           duration, people and price always come from the server.
//   clientRef: idempotency key made by the page (random per browser session
//              + the request content).
// The price comes from the server catalogue (api/_lib/catalog.js); the
// browser never sends an amount. A request never blocks the calendar.
//
// 200 { sent: true, registered, reference, duplicate, confirmation }
// 400 INVALID_INPUT | CAPACITY_EXCEEDED | REQUEST_NOT_ACCEPTED | REQUEST_IN_PAST | REQUEST_TOO_FAR
// 403 ORIGIN_NOT_ALLOWED  405  413  415  409 REQUEST_IN_PROGRESS  429 RATE_LIMITED
// 503 SERVICE_UNAVAILABLE (nothing was sent: the page says so)

const crypto = require("crypto");
const { sendJson, sendError, allowMethods, log } = require("./http");
const { readJsonBody, BodyError } = require("./body");
const { getSiteConfig, getIpSalt, getEmailConfig, EMAIL_RE } = require("./config");
const { createDedup, DEDUP_TIMEOUT_MS } = require("./email-dedup");
const { sendBrevoEmail } = require("./brevo");
const { money } = require("./emails");
const mails = require("./inquiry-emails");
const { createRateLimiter } = require("./rate-limit");
const security = require("./security");
const catalog = require("./catalog");
const db = require("./db");

const MAX_BODY_BYTES = 16 * 1024;
const TIME_ZONE = "Europe/Madrid";
const MAX_NOTES = 2000;
const MAX_DETAILS = 12;
const MIN_FILL_MS = 2500;
const KEY_RE = /^[A-Za-z0-9-]{16,80}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const own = (obj, key) => typeof key === "string" && Object.prototype.hasOwnProperty.call(obj, key);

function validDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

const RENTAL_LABEL = { "2": "Studio rental — 2 hours", "4": "Studio rental — 4 hours", "6": "Studio rental — 6 hours", day: "Studio rental — full day (8 hours)" };

// People coming to the studio, as sent by the page ("3" or 3): returns the
// whole number, null when absent and NaN when it is not a whole number.
// The range (1 to the capacity) is checked by validateRequest.
function readPeople(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "number" ? value : /^\s*\d{1,3}\s*$/.test(String(value)) ? Number(value) : NaN;
  return Number.isInteger(n) ? n : NaN;
}

// Returns { data } or { fields: [invalid field names], capacity?: true }
// (capacity: more people than the studio holds).
// data: { clientRef, kind, serviceId, serviceLabel, date, time, duration, price }
function validateRequest(body, projectServices) {
  const str = (v) => (typeof v === "string" ? v.trim() : "");
  const kind = str(body.kind);
  const serviceId = str(body.serviceId).toLowerCase();
  const clientRef = str(body.clientRef);
  const date = str(body.date);
  const time = str(body.time).slice(0, 5);
  const fields = [];
  if (!KEY_RE.test(clientRef)) fields.push("clientRef");

  let serviceLabel = null;
  let price = null;
  let duration = null;
  if (kind === "recording" && own(catalog.RECORDING, serviceId)) {
    serviceLabel = catalog.RECORDING[serviceId].name;
    duration = catalog.RECORDING[serviceId].minutes;
    price = catalog.recordingPrice(serviceId);
  } else if (kind === "rental" && own(catalog.RENTAL, serviceId)) {
    serviceLabel = RENTAL_LABEL[serviceId] || `Studio rental — ${catalog.RENTAL[serviceId].label}`;
    duration = catalog.RENTAL[serviceId].minutes;
    price = catalog.rentalPrice(serviceId);
  } else if (kind === "mix" && own(catalog.MIX, serviceId)) {
    serviceLabel = catalog.MIX[serviceId].name;
    price = catalog.mixPrice(serviceId);
  } else if (kind === "project" && own(projectServices, serviceId)) {
    serviceLabel = projectServices[serviceId];
  } else {
    fields.push(["recording", "rental", "mix", "project"].includes(kind) ? "serviceId" : "kind");
  }

  // Studio capacity: never more than catalog.STUDIO_MAX_PEOPLE people.
  let capacity = false;
  if (kind !== "mix") {
    const people = readPeople(body.people);
    const required = kind === "recording" || kind === "rental";
    if (people === null ? required : !(people >= 1)) fields.push("people");
    else if (people !== null && people > catalog.STUDIO_MAX_PEOPLE) { fields.push("people"); capacity = true; }
  }

  if (kind === "recording" || kind === "rental") {
    if (!validDate(date)) fields.push("date");
    if (!TIME_RE.test(time)) fields.push("time");
  } else if (kind === "project") {
    if (date && !validDate(date)) fields.push("date");
    if (time && (!date || !TIME_RE.test(time))) fields.push("time");
  }
  if (fields.length) return capacity ? { fields, capacity } : { fields };
  const withDate = kind !== "mix";
  return {
    data: {
      clientRef, kind, serviceId, serviceLabel, duration,
      date: withDate && date ? date : null,
      time: withDate && date && time ? time : null,
      price,
    },
  };
}

const hasControl = (v) => /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v);
const singleLine = (v) => !/[\r\n]/.test(v) && !hasControl(v);

// Lines the server writes itself: a line with one of these labels sent by
// the page is left out (the e-mail never shows a price or a date the
// server did not check).
const RESERVED = new Set(["service", "package", "date", "time", "date and time", "duration", "people", "price", "total",
  "net amount", "vat", "of which vat", "reference", "status", "name", "email", "e-mail", "phone", "notes",
  "preferred date", "preferred time", "your contact"]);

// The customer's contact details and notes. Returns { contact } or { fields }.
function validateContact(body) {
  const str = (v) => (typeof v === "string" ? v.trim() : "");
  const fields = [];
  const name = str(body.name).replace(/\s+/g, " ");
  const email = str(body.email).toLowerCase();
  const phone = str(body.phone);
  const notes = str(body.notes).replace(/\r\n?/g, "\n");
  if (name.length < 2 || name.length > 100 || !singleLine(name)) fields.push("name");
  if (!EMAIL_RE.test(email) || email.length > 254) fields.push("email");
  if (phone && (!/^[0-9+().\s/-]{6,40}$/.test(phone) || (phone.match(/\d/g) || []).length < 6)) fields.push("phone");
  if (notes.length > MAX_NOTES || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(notes)) fields.push("notes");
  const details = [];
  if (body.details !== undefined && body.details !== null) {
    if (!Array.isArray(body.details) || body.details.length > MAX_DETAILS * 2) fields.push("details");
    else {
      for (const row of body.details) {
        if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string" || typeof row[1] !== "string") { fields.push("details"); break; }
        const label = row[0].replace(/\s+/g, " ").trim().slice(0, 40);
        const value = row[1].replace(/\s+/g, " ").trim().slice(0, 300);
        if (!label || !value || hasControl(label) || hasControl(value)) continue;
        if (RESERVED.has(label.toLowerCase())) continue;
        if (details.length < MAX_DETAILS) details.push([label, value]);
      }
    }
  }
  if (fields.length) return { fields };
  return { contact: { name, email, phone: phone || null, notes: notes || null, details } };
}

const pad2 = (n) => String(n).padStart(2, "0");
function addMinutes(time, minutes) {
  const [h, m] = time.split(":").map(Number);
  const total = (h * 60 + m + minutes) % (24 * 60);
  return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
}
function hoursText(minutes) {
  const h = minutes / 60;
  return `${Number.isInteger(h) ? h : h.toFixed(1)} hour${h === 1 ? "" : "s"}`;
}
function shortDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}
function submittedLabel(nowMs) {
  return `${new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE, weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(nowMs))} (Barcelona time)`;
}
const priceText = (p) => `${money(p.grossCents)} (VAT included, of which VAT ${money(p.taxCents)})`;

// What the e-mails say about the request: the server's own lines first.
function describeRequest(d, people) {
  const rows = [];
  let title = d.serviceLabel;
  let group = "other";
  let when = null;
  if (d.kind === "recording" || d.kind === "rental") {
    group = "studio";
    const pkg = d.kind === "recording" ? catalog.RECORDING[d.serviceId] : catalog.RENTAL[d.serviceId];
    title = d.kind === "recording" ? `Recording session — ${pkg.name.replace(/^Recording /, "")}` : `Studio rental — ${pkg.label}`;
    rows.push(["Service", d.kind === "recording" ? "Recording session with engineer" : "Studio rental (self-operated, no engineer)"]);
    rows.push(["Package", d.kind === "recording" ? pkg.name.replace(/^Recording /, "") : pkg.label]);
    rows.push(["Date", mails.longDate(d.date)]);
    rows.push(["Time", `${d.time} – ${addMinutes(d.time, d.duration)} (Barcelona time)`]);
    rows.push(["Duration", hoursText(d.duration)]);
    rows.push(["People", people ? String(people) : ""]);
    when = `${shortDate(d.date)}, ${d.time}`;
  } else if (d.kind === "mix") {
    group = "mix";
    title = d.serviceLabel;
    rows.push(["Service", d.serviceLabel]);
  } else {
    group = mails.groupOf(d.serviceId);
    title = `Project request — ${d.serviceLabel}`;
    rows.push(["Service", d.serviceLabel]);
    rows.push(["Preferred date", d.date ? mails.longDate(d.date) : "Flexible"]);
    rows.push(["Preferred time", d.time ? `${d.time} (Barcelona time)` : ""]);
    rows.push(["People", people ? String(people) : ""]);
    if (d.date) when = `${shortDate(d.date)}${d.time ? `, ${d.time}` : ""}`;
  }
  if (d.price) rows.push(["Price", priceText(d.price)]);
  else if (d.kind === "project") rows.push(["Price", "Quoted by MRKLL"]);
  return { group, title, rows, when };
}

const KNOWN_ERRORS = {
  REQUEST_INVALID: [400, "INVALID_INPUT", "This request is not complete. Please check your choices."],
  REQUEST_IN_PAST: [400, "REQUEST_IN_PAST", "This date or time has already passed. Please choose another one."],
  REQUEST_TOO_FAR: [400, "REQUEST_TOO_FAR", "This date is too far ahead. Please choose an earlier date or write to us."],
  REQUEST_RATE_LIMITED: [429, "RATE_LIMITED", "Too many requests right now. Please try again later."],
};

function createRequestHandler({
  projectServices = {},
  env = process.env,
  getSite = () => getSiteConfig(env),
  getSalt = () => getIpSalt(env),
  getRepository = db.getRepository,
  getEmail = () => getEmailConfig(env),
  sendEmail = sendBrevoEmail,
  now = () => Date.now(),
  dedupTimeoutMs = DEDUP_TIMEOUT_MS,
  perClient = createRateLimiter({ limit: 10, windowMs: 10 * 60 * 1000 }),
  perInstance = createRateLimiter({ limit: 120, windowMs: 10 * 60 * 1000 }),
  instanceSalt = crypto.randomBytes(32).toString("hex"),
  minFillMs = MIN_FILL_MS,
} = {}) {
  return async function registerRequest(req, res) {
    if (!allowMethods(req, res, ["POST"])) return;
    res.setHeader("Cache-Control", "no-store");

    let site;
    try {
      site = getSite();
    } catch (error) {
      log("error", "request_config_error", { message: error && error.message });
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Your request could not be sent right now. Nothing was sent.");
    }
    if (!security.isAllowedOrigin(req, site.allowedOrigins)) {
      log("info", "request_origin_refused", {});
      return sendError(res, 403, "ORIGIN_NOT_ALLOWED", "Request not allowed.");
    }

    let body;
    try {
      body = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
    } catch (error) {
      if (error instanceof BodyError) return sendError(res, error.status, error.code, error.message);
      return sendError(res, 400, "INVALID_JSON", "Invalid JSON body.");
    }

    // Bots: refused without saying why (a person is told the request was
    // not registered and can still send it on WhatsApp).
    const elapsed = Number(body.elapsedMs);
    if ((typeof body.website === "string" && body.website.trim() !== "") || !Number.isFinite(elapsed) || elapsed < minFillMs) {
      log("info", "request_dropped", { reason: typeof body.website === "string" && body.website.trim() ? "honeypot" : "too_fast" });
      return sendError(res, 400, "REQUEST_NOT_ACCEPTED", "This request could not be registered.");
    }

    const result = validateRequest(body, projectServices);
    const who = validateContact(body);
    if (result.capacity) {
      log("info", "request_over_capacity", { kind: String(body.kind || "").slice(0, 20) });
      return sendError(res, 400, "CAPACITY_EXCEEDED",
        `The studio holds up to ${catalog.STUDIO_MAX_PEOPLE} people at the same time.`, { fields: result.fields, maxPeople: catalog.STUDIO_MAX_PEOPLE });
    }
    if (result.fields || who.fields) {
      return sendError(res, 400, "INVALID_INPUT", "This request is not complete. Please check your choices.",
        { fields: [...(result.fields || []), ...(who.fields || [])] });
    }

    const ip = security.getClientIp(req);
    const client = perClient.take(security.hashIp(ip, instanceSalt));
    const instance = client.allowed ? perInstance.take("all") : client;
    if (!instance.allowed) {
      log("info", "request_rate_limited", { where: "memory" });
      return sendError(res, 429, "RATE_LIMITED", "Too many requests right now. Please try again later.", {},
        { "Retry-After": String(instance.retryAfterSeconds) });
    }

    // Without the e-mail service nothing is registered or sent.
    let mailConfig;
    try {
      mailConfig = getEmail();
    } catch (error) {
      log("error", "request_email_config_error", { message: error && error.message });
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Your request could not be sent right now. Nothing was sent.");
    }

    // Keyed hash of the address for the database limit (never the address).
    let ipHash = null;
    try {
      ipHash = security.hashIp(`booking-request:${ip}`, getSalt());
    } catch (error) {
      log("warn", "request_ip_salt_missing", { message: error && error.message });
    }

    const d = result.data;
    const c = who.contact;
    const people = d.kind === "mix" ? null : readPeople(body.people);

    // 2. The register (reference). A refusal the customer can act on stops
    // here; a register that cannot be reached does not stop the e-mail.
    let reference = null;
    try {
      const repository = getRepository();
      const r = await repository.requestCreate(
        d.clientRef, d.kind, d.serviceId, d.serviceLabel, d.date, d.time, d.duration,
        d.price ? d.price.grossCents : null, d.price ? d.price.netCents : null, d.price ? d.price.taxCents : null,
        d.price ? d.price.taxBps : null, ipHash);
      reference = r && r.reference ? r.reference : null;
      log("info", "request_registered", { kind: d.kind, service: d.serviceId, duplicate: r.created === false });
    } catch (error) {
      const known = error && error.code === "P0001" ? KNOWN_ERRORS[String(error.message || "").trim()] : null;
      if (known) {
        log("info", "request_refused", { code: error.message, kind: d.kind });
        return sendError(res, known[0], known[1], known[2], {}, known[0] === 429 ? { "Retry-After": "600" } : undefined);
      }
      log("warn", "request_register_unavailable", { message: error && error.message, code: error && error.code });
    }

    // 3. Duplicates: the same request from the same address is e-mailed once.
    const dedup = createDedup(getRepository, d.clientRef, `${d.kind}:${c.email}`, dedupTimeoutMs, "request");
    const claimed = dedup ? await dedup.claim("studio") : null;
    if (claimed === false) {
      const studioStatus = await dedup.status("studio");
      if (studioStatus === "sent") {
        const ackStatus = await dedup.status("ack");
        log("info", "request_duplicate", { kind: d.kind });
        return sendJson(res, 200, { sent: true, registered: Boolean(reference), reference, duplicate: true, confirmation: ackStatus === "sent" ? "accepted" : "not_sent" });
      }
      log("info", "request_in_progress", { kind: d.kind, status: studioStatus });
      return sendError(res, 409, "REQUEST_IN_PROGRESS", "Your request is still being sent. Please wait a few seconds before trying again.", {}, { "Retry-After": "5" });
    }

    const what = describeRequest(d, people);
    const { team, customer } = mails.requestEmails({
      group: what.group, title: what.title, reference, name: c.name, email: c.email, phone: c.phone,
      rows: what.rows, details: c.details, notes: c.notes, submittedAt: submittedLabel(now()), whenText: what.when,
    }, site.siteUrl);

    try {
      const sent = await sendEmail({
        apiKey: mailConfig.apiKey, sender: mailConfig.sender, to: mailConfig.studio,
        replyTo: { email: c.email, name: c.name },
        subject: team.subject, html: team.html, text: team.text, tags: ["request", "team_notification"],
      });
      if (claimed) await dedup.complete("studio", true, sent && sent.messageId);
    } catch (error) {
      log("error", "request_send_failed", { kind: d.kind, status: error && error.status, hint: error && (error.hint || error.code) });
      if (claimed) await dedup.complete("studio", false, null, (error && (error.hint || error.code)) || "send_failed");
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Your request could not be sent right now. Nothing was sent.");
    }

    // 4. The team has it: from here on the answer is a success.
    let confirmation = "not_sent";
    const ackClaimed = dedup ? await dedup.claim("ack") : null;
    if (ackClaimed !== false) {
      try {
        const sent = await sendEmail({
          apiKey: mailConfig.apiKey, sender: mailConfig.sender, to: { email: c.email, name: c.name },
          replyTo: mailConfig.studio,
          subject: customer.subject, html: customer.html, text: customer.text, tags: ["request", "customer_confirmation"],
        });
        confirmation = "accepted";
        if (ackClaimed) await dedup.complete("ack", true, sent && sent.messageId);
      } catch (error) {
        log("warn", "request_confirmation_failed", { kind: d.kind, status: error && error.status, hint: error && (error.hint || error.code) });
        if (ackClaimed) await dedup.complete("ack", false, null, (error && (error.hint || error.code)) || "send_failed");
      }
    } else if ((await dedup.status("ack")) === "sent") {
      confirmation = "accepted";
    }
    log("info", "request_sent", { kind: d.kind, registered: Boolean(reference), confirmation });
    return sendJson(res, 200, { sent: true, registered: Boolean(reference), reference, duplicate: false, confirmation });
  };
}

module.exports = { createRequestHandler, validateRequest, validateContact, describeRequest, RENTAL_LABEL };
