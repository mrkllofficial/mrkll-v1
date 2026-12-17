"use strict";

// POST /api/contact?op=request — registers a WhatsApp booking request
// (migration 9) BEFORE WhatsApp opens, and answers with the server
// reference that the page writes into the WhatsApp message.
//
// Body (JSON): { clientRef, kind, serviceId, date?, time?, people?, website (honeypot), elapsedMs }
//   kind: recording | rental | mix | project
//   people: how many people come to the studio, 1 to catalog.STUDIO_MAX_PEOPLE
//           (4). Required for recording and rental, optional for a project
//           request, ignored for mix (nobody comes to the studio). Checked
//           only; it is not stored (it is written in the WhatsApp message).
//   clientRef: idempotency key made by the page (random per browser session
//              + the request content): the same request sent again (double
//              click, retry after a lost answer) returns the same reference.
//
// Nothing personal is sent or stored: no name, e-mail, phone or notes —
// those go only into the customer's own WhatsApp message. The price
// snapshot comes from the server catalogue (api/_lib/catalog.js); the
// browser never sends an amount. A request reserves nothing and never
// blocks the calendar; only staff confirm it (staff area).
//
// Anti-abuse, reused from /api/contact: allowed origin, honeypot field,
// minimum time on the page, in-memory limit per instance; then the
// database limits (10 per hour per keyed-hash address, 300 per hour in
// total), shared by every server instance.
//
// 200 { registered: true, reference, duplicate }
// 400 INVALID_INPUT | CAPACITY_EXCEEDED | REQUEST_NOT_ACCEPTED | REQUEST_IN_PAST | REQUEST_TOO_FAR
// 403 ORIGIN_NOT_ALLOWED  405  413  415  429 RATE_LIMITED
// 503 REQUESTS_NOT_INSTALLED (migration 9 not applied) | SERVICE_UNAVAILABLE
// On any error the page says honestly that the request was NOT registered
// and still lets the customer send it on WhatsApp (identified manually).

const crypto = require("crypto");
const { sendJson, sendError, allowMethods, log } = require("./http");
const { readJsonBody, BodyError } = require("./body");
const { getSiteConfig, getIpSalt } = require("./config");
const { createRateLimiter } = require("./rate-limit");
const security = require("./security");
const catalog = require("./catalog");
const db = require("./db");

const MAX_BODY_BYTES = 4 * 1024;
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

const KNOWN_ERRORS = {
  REQUEST_INVALID: [400, "INVALID_INPUT", "This request is not complete. Please check your choices."],
  REQUEST_IN_PAST: [400, "REQUEST_IN_PAST", "This date or time has already passed. Please choose another one."],
  REQUEST_TOO_FAR: [400, "REQUEST_TOO_FAR", "This date is too far ahead. Please choose an earlier date or ask us on WhatsApp."],
  REQUEST_RATE_LIMITED: [429, "RATE_LIMITED", "Too many requests right now. Please try again later."],
};

function createRequestHandler({
  projectServices = {},
  env = process.env,
  getSite = () => getSiteConfig(env),
  getSalt = () => getIpSalt(env),
  getRepository = db.getRepository,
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
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Requests cannot be registered right now.");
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
    if (result.capacity) {
      log("info", "request_over_capacity", { kind: String(body.kind || "").slice(0, 20) });
      return sendError(res, 400, "CAPACITY_EXCEEDED",
        `The studio holds up to ${catalog.STUDIO_MAX_PEOPLE} people at the same time.`, { fields: result.fields, maxPeople: catalog.STUDIO_MAX_PEOPLE });
    }
    if (result.fields) {
      return sendError(res, 400, "INVALID_INPUT", "This request is not complete. Please check your choices.", { fields: result.fields });
    }

    const ip = security.getClientIp(req);
    const client = perClient.take(security.hashIp(ip, instanceSalt));
    const instance = client.allowed ? perInstance.take("all") : client;
    if (!instance.allowed) {
      log("info", "request_rate_limited", { where: "memory" });
      return sendError(res, 429, "RATE_LIMITED", "Too many requests right now. Please try again later.", {},
        { "Retry-After": String(instance.retryAfterSeconds) });
    }

    // Keyed hash of the address for the database limit (never the address).
    let ipHash = null;
    try {
      ipHash = security.hashIp(`booking-request:${ip}`, getSalt());
    } catch (error) {
      log("warn", "request_ip_salt_missing", { message: error && error.message });
    }

    const d = result.data;
    try {
      const repository = getRepository();
      const r = await repository.requestCreate(
        d.clientRef, d.kind, d.serviceId, d.serviceLabel, d.date, d.time, d.duration,
        d.price ? d.price.grossCents : null, d.price ? d.price.netCents : null, d.price ? d.price.taxCents : null,
        d.price ? d.price.taxBps : null, ipHash);
      log("info", "request_registered", { kind: d.kind, service: d.serviceId, duplicate: r.created === false });
      return sendJson(res, 200, { registered: true, reference: r.reference, duplicate: r.created === false });
    } catch (error) {
      const known = error && error.code === "P0001" ? KNOWN_ERRORS[String(error.message || "").trim()] : null;
      if (known) {
        log("info", "request_refused", { code: error.message, kind: d.kind });
        return sendError(res, known[0], known[1], known[2], {}, known[0] === 429 ? { "Retry-After": "600" } : undefined);
      }
      if (error && (error.code === "42883" || error.code === "42P01" || error.code === "PGRST202")) {
        log("warn", "requests_not_installed", { code: error.code });
        return sendError(res, 503, "REQUESTS_NOT_INSTALLED", "Requests cannot be registered on this deployment yet.");
      }
      log("error", "request_register_failed", { message: error && error.message, code: error && error.code });
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Requests cannot be registered right now.");
    }
  };
}

module.exports = { createRequestHandler, validateRequest, RENTAL_LABEL };
