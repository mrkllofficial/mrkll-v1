"use strict";

// Staff API for project inquiries and clients (migration 14), served by
// /api/admin/agenda (the Hobby plan allows at most 12 Vercel Functions).
// Only with the CRM on (INQUIRY_STORAGE=crm, api/_lib/config.js); otherwise
// every CRM view and action answers 404 CRM_DISABLED (first public version:
// inquiries are e-mailed only). ?view=settings is always served.
// The staff session is checked by the caller before anything here runs;
// every write also needs the site origin (checked by the caller).
//
//   GET  ?view=inquiries[&status=pending|contacted|approved|rejected][&q=text]
//        → { staff, items, counts, emailProblems }
//   GET  ?inquiry=<uuid>  → { staff, inquiry }   (with notes, e-mail delivery, client)
//   GET  ?view=clients[&q=text] → { staff, items }
//   GET  ?client=<uuid>   → { staff, client }    (inquiries, bookings and orders with the same e-mail, notes)
//   GET  ?view=settings   → { staff, settings }  (what is configured: yes/no only, never a value)
//   POST { action: "inquiry_status", id, status: contacted | approved | rejected, note? }
//   POST { action: "note", clientId?, inquiryId?, body }
//   POST { action: "inquiry_email_retry", id, kind: client_confirmation | internal_notification }
//   POST { action: "client_update", id, name?, artist?, instagram? }
//   POST { action: "client_erase", id, confirm: "ERASE" }
//
// Approving an inquiry books nothing: sessions are booked in the agenda or by
// confirming a WhatsApp request, which recheck the calendar on the server.

const { sendJson, sendError, log } = require("./http");
const security = require("./security");
const { getEmailConfig, EMAIL_RE, crmEnabled } = require("./config");
const { onlinePaymentsEnabled } = require("./payments-gate");
const { sendBrevoEmail } = require("./brevo");
const { deliverInquiryEmails, KINDS } = require("./inquiry");

const STATUSES = new Set(["pending", "contacted", "approved", "rejected"]);

const ERRORS = {
  INQUIRY_NOT_FOUND: [404, "This inquiry no longer exists. Reload the list."],
  INQUIRY_ALREADY_DECIDED: [409, "This inquiry has already been approved or rejected."],
  INQUIRY_STATUS_UNCHANGED: [409, "The inquiry already has this status."],
  INQUIRY_STATUS_INVALID: [400, "Unknown status."],
  CLIENT_NOT_FOUND: [404, "This client no longer exists. Reload the list."],
  CLIENT_INVALID: [400, "Please check the client details."],
  NOTE_INVALID: [400, "Write a note of 1 to 2000 characters."],
  ADMIN_ACTOR_REQUIRED: [401, "Please sign in again."],
};

function inquiryError(res, error) {
  if (error && error.code === "P0001") {
    const code = String(error.message || "").trim();
    if (ERRORS[code]) return sendError(res, ERRORS[code][0], code, ERRORS[code][1]);
  }
  if (error && ["42883", "42P01", "PGRST202", "PGRST205"].includes(error.code)) {
    log("warn", "admin_inquiries_not_installed", { code: error.code });
    return sendError(res, 503, "INQUIRIES_NOT_INSTALLED", "Inquiries and clients need database migration 14, which has not been applied yet.");
  }
  log("error", "admin_inquiries_failed", { message: error && error.message, code: error && error.code });
  return sendError(res, 503, "SERVICE_UNAVAILABLE", "Temporarily unavailable. Nothing was changed.");
}

const text = (v, max) => {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string" || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) return null;
  const t = v.trim();
  return t.length > max ? null : t;
};
const search = (q) => (typeof q === "string" ? q.trim().slice(0, 60) : "");

// What the deployment has configured, as yes/no (never a value).
function settingsView(env, session) {
  let email = false;
  try { getEmailConfig(env); email = true; } catch { email = false; }
  const notify = String(env.INQUIRY_NOTIFICATION_EMAIL || "").trim();
  return {
    signIn: "Username and password checked on the server (ADMIN_USERNAME, ADMIN_PASSWORD_HASH)",
    emailProvider: email ? "Brevo API key set" : "Not configured (BREVO_API_KEY missing)",
    senderAddress: env.BREVO_SENDER_EMAIL ? "Set (BREVO_SENDER_EMAIL)" : "Default sender (studios@mrkll.com)",
    inquiries: crmEnabled(env) ? "Saved in the CRM (migration 14), then e-mailed" : "E-mailed to the studio inbox only (CRM off, nothing stored)",
    inquiryNotifications: notify && EMAIL_RE.test(notify) ? "Set (INQUIRY_NOTIFICATION_EMAIL)"
      : env.STUDIO_NOTIFICATION_EMAIL ? "Studio inbox (STUDIO_NOTIFICATION_EMAIL)" : "Default studio inbox",
    onlinePayments: onlinePaymentsEnabled(env) ? "Enabled" : "Off (WhatsApp and manual confirmation only)",
    timezone: "Europe/Madrid",
    environment: env.VERCEL_ENV || "local",
  };
}

// Returns true when the GET was handled.
const CRM_ACTIONS = new Set(["inquiry_status", "note", "inquiry_email_retry", "client_update", "client_erase"]);
const crmDisabled = (res) => sendError(res, 404, "CRM_DISABLED", "Inquiries and clients are not part of this version: inquiries arrive by e-mail.");

async function handleGet(q, { res, repository, session, env }) {
  try {
    if (q.view === "settings") {
      return sendJson(res, 200, { staff: session.name, settings: settingsView(env, session) }), true;
    }
    const crmRequest = q.view === "inquiries" || q.view === "clients" || q.inquiry !== undefined || q.client !== undefined;
    if (crmRequest && !crmEnabled(env)) return crmDisabled(res), true;
    if (q.view === "inquiries") {
      const status = q.status || null;
      if (status && !STATUSES.has(status)) return sendError(res, 400, "INVALID_INPUT", "Unknown filter."), true;
      const list = await repository.inquiryAdminList(status, search(q.q) || null, 300);
      return sendJson(res, 200, { staff: session.name, items: list.items || [], counts: list.counts || {}, emailProblems: Number(list.emailProblems || 0) }), true;
    }
    if (q.inquiry !== undefined) {
      if (!security.isUuid(q.inquiry)) return sendError(res, 400, "INVALID_INPUT", "Unknown inquiry."), true;
      const inquiry = await repository.inquiryGet(q.inquiry);
      if (!inquiry) return sendError(res, 404, "INQUIRY_NOT_FOUND", ERRORS.INQUIRY_NOT_FOUND[1]), true;
      return sendJson(res, 200, { staff: session.name, inquiry }), true;
    }
    if (q.view === "clients") {
      const items = await repository.clientAdminList(search(q.q) || null, 300);
      return sendJson(res, 200, { staff: session.name, items: items || [] }), true;
    }
    if (q.client !== undefined) {
      if (!security.isUuid(q.client)) return sendError(res, 400, "INVALID_INPUT", "Unknown client."), true;
      const client = await repository.clientGet(q.client);
      if (!client) return sendError(res, 404, "CLIENT_NOT_FOUND", ERRORS.CLIENT_NOT_FOUND[1]), true;
      return sendJson(res, 200, { staff: session.name, client }), true;
    }
  } catch (error) {
    return inquiryError(res, error), true;
  }
  return false;
}

// Returns true when the POST was handled.
async function handlePost(body, { res, repository, session, env, site, getEmail, sendEmail, now }) {
  const actor = session.name;
  if (CRM_ACTIONS.has(body.action) && !crmEnabled(env)) return crmDisabled(res), true;
  try {
    if (body.action === "inquiry_status") {
      if (!security.isUuid(body.id) || !["contacted", "approved", "rejected"].includes(body.status)) {
        return sendError(res, 400, "INVALID_INPUT", "Unknown inquiry or status."), true;
      }
      const note = text(body.note, 2000);
      if (note === null) return sendError(res, 400, "INVALID_INPUT", "The note is too long."), true;
      const inquiry = await repository.inquirySetStatus(body.id, body.status, note || null, actor);
      log("info", "admin_inquiry_status", { staff: actor, id: body.id, status: body.status });
      return sendJson(res, 200, { inquiry }), true;
    }
    if (body.action === "note") {
      const clientId = body.clientId || null;
      const inquiryId = body.inquiryId || null;
      if ((!clientId && !inquiryId) || (clientId && !security.isUuid(clientId)) || (inquiryId && !security.isUuid(inquiryId))) {
        return sendError(res, 400, "INVALID_INPUT", "Unknown client or inquiry."), true;
      }
      const note = text(body.body, 2000);
      if (!note) return sendError(res, 400, "NOTE_INVALID", ERRORS.NOTE_INVALID[1]), true;
      const saved = await repository.clientAddNote(clientId, inquiryId, note, actor);
      log("info", "admin_note_added", { staff: actor });
      return sendJson(res, 200, { note: saved }), true;
    }
    if (body.action === "inquiry_email_retry") {
      if (!security.isUuid(body.id) || !KINDS.includes(body.kind)) return sendError(res, 400, "INVALID_INPUT", "Unknown inquiry or e-mail."), true;
      const inquiry = await repository.inquiryGet(body.id);
      if (!inquiry || inquiry.erased) return sendError(res, 404, "INQUIRY_NOT_FOUND", ERRORS.INQUIRY_NOT_FOUND[1]), true;
      const current = inquiry.emails && inquiry.emails[body.kind] && inquiry.emails[body.kind].status;
      if (current === "accepted") return sendError(res, 409, "EMAIL_ALREADY_ACCEPTED", "The provider already accepted this e-mail. It is not sent twice."), true;
      const outcome = await deliverInquiryEmails({
        repository, inquiry, env, getEmail, sendEmail, siteUrl: site.siteUrl, nowMs: now(), force: true, kinds: [body.kind],
      });
      log("info", "admin_inquiry_email_retry", { staff: actor, id: body.id, kind: body.kind, outcome: outcome[body.kind] });
      return sendJson(res, 200, { outcome: outcome[body.kind], inquiry: await repository.inquiryGet(body.id) }), true;
    }
    if (body.action === "client_update") {
      if (!security.isUuid(body.id)) return sendError(res, 400, "INVALID_INPUT", "Unknown client."), true;
      const name = text(body.name, 100);
      const artist = text(body.artist, 100);
      const instagram = text(body.instagram, 60);
      if (name === null || artist === null || instagram === null || /[\r\n]/.test(`${name}${artist}${instagram}`)) {
        return sendError(res, 400, "CLIENT_INVALID", ERRORS.CLIENT_INVALID[1]), true;
      }
      const client = await repository.clientUpdate(body.id, name || null, artist || null, instagram || null, actor);
      return sendJson(res, 200, { client }), true;
    }
    if (body.action === "client_erase") {
      if (!security.isUuid(body.id) || body.confirm !== "ERASE") {
        return sendError(res, 400, "INVALID_INPUT", "Type ERASE to confirm."), true;
      }
      const result = await repository.clientErase(body.id, actor);
      log("info", "admin_client_erased", { staff: actor, id: body.id });
      return sendJson(res, 200, { erased: result }), true;
    }
  } catch (error) {
    return inquiryError(res, error), true;
  }
  return false;
}

module.exports = {
  handleGet, handlePost, settingsView,
  defaults: { getEmail: (env) => () => getEmailConfig(env), sendEmail: sendBrevoEmail },
};
