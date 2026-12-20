"use strict";

// /api/admin/agenda — technician agenda (staff session required).
//
//   GET  ?from=YYYY-MM-DD&to=YYYY-MM-DD   (max. 62 days)
//        → 200 { staff, timezone, from, to, entries: [...], audit: [...] }
//   POST { action: "create" | "update", id?, kind, startDate, startTime,
//          endDate, endTime, title, note?, email?, phone?, priceCents? }
//        { action: "cancel", entryType: "booking" | "blackout", id }
//        → 200 { saved: { entryType, id, reference, start, end } } | { cancelled: {...} }
//
// kind: rental | recording | internal (the room is booked) | maintenance | closure.
//
// WhatsApp booking requests (migration 9), same session and same rules:
//   GET  ?view=requests[&status=open|prepared|contacted|confirmed|declined|cancelled|expired]
//        [&kind=rental|recording|mix|project][&from=YYYY-MM-DD&to=YYYY-MM-DD][&q=reference]
//        → 200 { staff, items: [...], counts: {...} }
//   GET  ?request=<uuid> → 200 { staff, request }
//   POST { action: "request_status", id, status: "contacted" | "declined" | "cancelled", note? }
//   POST { action: "request_confirm", id, name, email?, phone?, note?, shortNotice,
//          bookingKind? (project requests), startDate?, startTime?, endDate?, endTime?, priceCents? }
//        → 200 { request }   (Mix & Master requests: /api/admin/orders action "confirm_request")
// Confirmation re-checks the real calendar under the agenda's table locks
// (409 AGENDA_CONFLICT: nothing changes, the request stays open). Less than
// 24 hours before the start it needs shortNotice: true (409
// REQUEST_SHORT_NOTICE otherwise); the exception is stored in the audit log.
// Overlaps are refused by the database under table locks, with a message
// that says what is in the way (409 AGENDA_CONFLICT); nothing is ever
// overwritten. Every change is written to the audit log with the staff
// name of the session.
//
// 400 INVALID_INPUT | AGENDA_INVALID_* | AGENDA_IN_PAST | AGENDA_TOO_LONG
// 401 NOT_AUTHENTICATED  403 ORIGIN_NOT_ALLOWED  404 AGENDA_NOT_FOUND
// 409 AGENDA_CONFLICT | AGENDA_NOT_EDITABLE  503 ADMIN_NOT_CONFIGURED | SERVICE_UNAVAILABLE
//
// Project inquiries and clients (migration 14): ?view=inquiries | clients |
// settings, ?inquiry=<uuid>, ?client=<uuid> and the POST actions
// inquiry_status, note, inquiry_email_retry, client_update, client_erase —
// see api/_lib/admin-inquiries.js.
//
// This area is for staff only: the public calendar never receives any of
// this (names, notes, reasons) — only aggregated levels via /api/availability.

const { sendJson, sendError, allowMethods, getQuery, log } = require("../_lib/http");
const { readJsonBody, BodyError } = require("../_lib/body");
const { getSiteConfig } = require("../_lib/config");
const security = require("../_lib/security");
const auth = require("../_lib/admin-auth");
const db = require("../_lib/db");
const inquiries = require("../_lib/admin-inquiries");

const KINDS = new Set(["rental", "recording", "internal", "maintenance", "closure"]);
const REQUEST_STATUSES = new Set(["open", "prepared", "contacted", "confirmed", "declined", "cancelled", "expired"]);
const REQUEST_KINDS = new Set(["rental", "recording", "mix", "project"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const AGENDA_ERRORS = {
  AGENDA_CONFLICT: [409, "This time overlaps something already in the agenda. Nothing was changed."],
  AGENDA_NOT_EDITABLE: [409, "This entry cannot be changed here."],
  AGENDA_NOT_FOUND: [404, "This entry no longer exists. Reload the agenda."],
  AGENDA_INVALID_INPUT: [400, "Please check the form."],
  AGENDA_INVALID_TIME: [400, "Please check the start and end."],
  AGENDA_IN_PAST: [400, "This time is in the past."],
  AGENDA_TOO_LONG: [400, "This entry is too long."],
  INVALID_RANGE: [400, "Invalid date range."],
  REQUEST_NOT_FOUND: [404, "This request no longer exists. Reload the list."],
  REQUEST_NOT_OPEN: [409, "This request has already been handled."],
  REQUEST_WRONG_KIND: [409, "This request cannot be confirmed this way."],
  REQUEST_SHORT_NOTICE: [409, "This starts in less than 24 hours. Tick the short-notice exception to confirm it."],
  REQUEST_INVALID: [400, "Please check the form."],
};

function validDate(value) {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5);
const text = (v, max) => (v === undefined || v === null ? "" : typeof v === "string" && v.length <= max ? v.trim() : null);

// Returns { data } or { problem }.
function validateEntry(body) {
  const kind = body.kind;
  if (!KINDS.has(kind)) return { problem: "Choose what you are adding." };
  for (const f of ["startDate", "endDate"]) if (!validDate(body[f])) return { problem: "Enter valid dates." };
  for (const f of ["startTime", "endTime"]) if (typeof body[f] !== "string" || !TIME_RE.test(body[f])) return { problem: "Enter valid times (HH:MM)." };
  const title = text(body.title, 120);
  const note = text(body.note, 1000);
  const email = text(body.email, 254);
  const phone = text(body.phone, 40);
  if (title === null || note === null || email === null || phone === null) return { problem: "A field is too long." };
  let priceCents = null;
  if (body.priceCents !== undefined && body.priceCents !== null && body.priceCents !== "") {
    priceCents = Number(body.priceCents);
    if (!Number.isInteger(priceCents) || priceCents < 0 || priceCents > 10000000) return { problem: "The amount is not valid." };
  }
  if (body.id !== undefined && body.id !== null && !security.isUuid(body.id)) return { problem: "Unknown entry." };
  return {
    data: {
      id: body.id || null, kind, startDate: body.startDate, startTime: body.startTime, endDate: body.endDate, endTime: body.endTime,
      title, note: note || null, email: email || null, phone: phone || null, priceCents,
    },
  };
}

// Returns { data } or { problem } for a request confirmation.
function validateConfirm(body) {
  if (!security.isUuid(body.id)) return { problem: "Unknown request." };
  const name = text(body.name, 120);
  const email = text(body.email, 254);
  const phone = text(body.phone, 40);
  const note = text(body.note, 900);
  if (name === null || email === null || phone === null || note === null) return { problem: "A field is too long." };
  if (!name) return { problem: "Enter the name of the client or artist." };
  if (body.bookingKind !== undefined && body.bookingKind !== null && !["recording", "rental"].includes(body.bookingKind)) {
    return { problem: "Choose Recording session or Studio rental." };
  }
  const times = ["startDate", "startTime", "endDate", "endTime"].map((f) => body[f]);
  const given = times.filter((v) => v !== undefined && v !== null && v !== "").length;
  if (given !== 0 && given !== 4) return { problem: "Enter the start and the end, or leave all four empty to keep the requested time." };
  if (given === 4) {
    if (!validDate(body.startDate) || !validDate(body.endDate)) return { problem: "Enter valid dates." };
    if (!TIME_RE.test(body.startTime) || !TIME_RE.test(body.endTime)) return { problem: "Enter valid times (HH:MM)." };
  }
  let priceCents = null;
  if (body.priceCents !== undefined && body.priceCents !== null && body.priceCents !== "") {
    priceCents = Number(body.priceCents);
    if (!Number.isInteger(priceCents) || priceCents < 0 || priceCents > 10000000) return { problem: "The amount is not valid." };
  }
  if (typeof body.shortNotice !== "boolean") return { problem: "Missing short-notice choice." };
  return {
    data: {
      id: body.id, bookingKind: body.bookingKind || null,
      startDate: given ? body.startDate : null, startTime: given ? body.startTime : null,
      endDate: given ? body.endDate : null, endTime: given ? body.endTime : null,
      name, email: email || null, phone: phone || null, note: note || null, priceCents, shortNotice: body.shortNotice,
    },
  };
}

function agendaError(res, error) {
  if (error && error.code === "P0001") {
    const code = String(error.message || "").trim();
    const known = AGENDA_ERRORS[code];
    if (known) {
      const detail = typeof error.detail === "string" && error.detail ? error.detail : undefined;
      return sendError(res, known[0], code, known[1], detail ? { detail } : {});
    }
  }
  if (error && (error.code === "42883" || error.code === "42P01" || error.code === "PGRST202")) {
    log("warn", "admin_requests_not_installed", { code: error.code });
    return sendError(res, 503, "REQUESTS_NOT_INSTALLED", "WhatsApp requests need database migration 9, which has not been applied yet.");
  }
  log("error", "admin_agenda_failed", { message: error && error.message, code: error && error.code });
  return sendError(res, 503, "SERVICE_UNAVAILABLE", "The agenda is temporarily unavailable. Nothing was changed.");
}

function createAgendaHandler({
  env = process.env,
  getSite = () => getSiteConfig(env),
  getConfig = () => auth.getAdminConfig(env),
  getRepository = db.getRepository,
  getEmail = inquiries.defaults.getEmail(env),
  sendEmail = inquiries.defaults.sendEmail,
  now = () => Date.now(),
} = {}) {
  return async function adminAgenda(req, res) {
    if (!allowMethods(req, res, ["GET", "POST"])) return;
    res.setHeader("X-Robots-Tag", "noindex, nofollow");

    let config, site;
    try {
      config = getConfig();
      site = getSite();
    } catch (error) {
      log("warn", "admin_not_configured", { message: error && error.message });
      return sendError(res, 503, "ADMIN_NOT_CONFIGURED", "The staff area is not enabled on this deployment.");
    }

    const session = auth.readSession(req, config, now());
    if (!session) return sendError(res, 401, "NOT_AUTHENTICATED", "Please sign in again.");

    let repository;
    try {
      repository = getRepository();
    } catch (error) {
      log("error", "admin_agenda_config_error", { message: error && error.message });
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "The agenda is temporarily unavailable.");
    }

    const ctx = { res, repository, session, env, site, getEmail, sendEmail, now };
    if (req.method === "GET") {
      const q = getQuery(req);
      if (await inquiries.handleGet(q, ctx)) return;
      if (q.request !== undefined) {
        if (!security.isUuid(q.request)) return sendError(res, 400, "INVALID_INPUT", "Unknown request.");
        try {
          const request = await repository.requestGet(q.request);
          if (!request) return sendError(res, 404, "REQUEST_NOT_FOUND", AGENDA_ERRORS.REQUEST_NOT_FOUND[1]);
          return sendJson(res, 200, { staff: session.name, request });
        } catch (error) {
          return agendaError(res, error);
        }
      }
      if (q.view === "requests") {
        const status = q.status || null;
        const kind = q.kind || null;
        const from = q.from || null;
        const to = q.to || null;
        const search = typeof q.q === "string" ? q.q.trim().slice(0, 20) : "";
        if ((status && !REQUEST_STATUSES.has(status)) || (kind && !REQUEST_KINDS.has(kind))
            || (from && !validDate(from)) || (to && !validDate(to)) || (from && to && to < from)) {
          return sendError(res, 400, "INVALID_INPUT", "Unknown filter.");
        }
        try {
          const list = await repository.requestAdminList(status, kind, from, to, search || null, 200);
          return sendJson(res, 200, { staff: session.name, items: list.items || [], counts: list.counts || {} });
        } catch (error) {
          return agendaError(res, error);
        }
      }
      if (!validDate(q.from) || !validDate(q.to) || q.to < q.from || daysBetween(q.from, q.to) > 62) {
        return sendError(res, 400, "INVALID_INPUT", "Choose a period of at most 62 days.");
      }
      try {
        const [entries, audit, settings] = await Promise.all([
          repository.adminListAgenda(q.from, q.to),
          repository.adminRecentAudit(20),
          repository.getSettings(),
        ]);
        return sendJson(res, 200, {
          staff: session.name,
          timezone: settings && settings.timezone,
          from: q.from,
          to: q.to,
          entries: entries.map((e) => ({
            entryType: e.entry_type, id: e.id, kind: e.kind, editable: e.editable === true, status: e.status,
            reference: e.reference || null, start: e.start_local, end: e.end_local, blockedUntil: e.blocked_until_local,
            title: e.title || "", email: e.customer_email || null, phone: e.customer_phone || null, note: e.note || null,
            priceCents: e.price_cents === null || e.price_cents === undefined ? null : Number(e.price_cents),
          })),
          audit: audit.map((a) => ({ at: a.at_local, actor: a.actor, action: a.action, entity: a.entity, summary: a.summary || {} })),
        });
      } catch (error) {
        return agendaError(res, error);
      }
    }

    // POST
    const denied = auth.checkWrite(req, session, config, site.allowedOrigins);
    if (denied) return sendError(res, denied.status, denied.code, denied.message);
    let body;
    try {
      body = await readJsonBody(req, { maxBytes: 8 * 1024 });
    } catch (error) {
      if (error instanceof BodyError) return sendError(res, error.status, error.code, error.message);
      return sendError(res, 400, "INVALID_JSON", "Invalid JSON body.");
    }

    if (await inquiries.handlePost(body, ctx)) return;
    try {
      if (body.action === "cancel") {
        if (!["booking", "blackout"].includes(body.entryType) || !security.isUuid(body.id)) {
          return sendError(res, 400, "INVALID_INPUT", "Unknown entry.");
        }
        const r = await repository.adminCancelEntry(body.entryType, body.id, session.name);
        log("info", "admin_agenda_cancel", { staff: session.name, entryType: body.entryType, id: body.id });
        return sendJson(res, 200, { cancelled: { entryType: r.entry_type, id: r.id, reference: r.reference || null } });
      }
      if (body.action === "request_status") {
        if (!security.isUuid(body.id) || !["contacted", "declined", "cancelled"].includes(body.status)) {
          return sendError(res, 400, "INVALID_INPUT", "Unknown request or status.");
        }
        const note = text(body.note, 500);
        if (note === null) return sendError(res, 400, "INVALID_INPUT", "The note is too long.");
        const request = await repository.requestSetStatus(body.id, body.status, note || null, session.name);
        log("info", "admin_request_status", { staff: session.name, id: body.id, status: body.status });
        return sendJson(res, 200, { request });
      }
      if (body.action === "request_confirm") {
        const { data, problem } = validateConfirm(body);
        if (problem) return sendError(res, 400, "INVALID_INPUT", problem);
        const request = await repository.requestConfirmBooking(data.id, data.bookingKind, data.startDate, data.startTime,
          data.endDate, data.endTime, data.name, data.email, data.phone, data.priceCents, data.note, data.shortNotice, session.name);
        log("info", "admin_request_confirmed", { staff: session.name, id: data.id, shortNotice: request && request.shortNotice === true });
        return sendJson(res, 200, { request });
      }
      if (body.action === "create" || body.action === "update") {
        const { data, problem } = validateEntry(body);
        if (problem) return sendError(res, 400, "INVALID_INPUT", problem);
        if (body.action === "create" && data.id) return sendError(res, 400, "INVALID_INPUT", "A new entry has no id.");
        if (body.action === "update" && !data.id) return sendError(res, 400, "INVALID_INPUT", "Unknown entry.");
        const r = await repository.adminSaveEntry({ ...data, actor: session.name });
        log("info", `admin_agenda_${body.action}`, { staff: session.name, kind: data.kind, id: r.id });
        return sendJson(res, 200, {
          saved: { entryType: r.entry_type, id: r.id, reference: r.reference || null, start: r.start_local, end: r.end_local },
        });
      }
      return sendError(res, 400, "INVALID_INPUT", "Unknown action.");
    } catch (error) {
      return agendaError(res, error);
    }
  };
}

module.exports = createAgendaHandler();
module.exports.createAgendaHandler = createAgendaHandler;
module.exports.validateEntry = validateEntry;
module.exports.validateConfirm = validateConfirm;
