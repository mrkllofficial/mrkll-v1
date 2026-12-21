"use strict";

// /api/admin/orders — Mixing & Mastering orders for staff (session required).
//
//   GET                      -> { orders: [...] }   newest first (?archived=1 includes archived)
//   GET  ?id=<uuid>          -> { order, extras, events, driveFolderUrl }
//   POST { action: "check_file", fileId, accept, note? }
//            accepting a Beat + Vocals / Mastering / reference file makes
//            its organised copy (INSTRUMENTAL_01, FINAL_MIX_01, …)
//        { action: "set_status", id, status, deliveryUrl? }
//            files_received | in_production | completed (needs an https
//            delivery link; the customer is e-mailed) | awaiting_files
//        { action: "link", id, mode: "renew" | "revoke", days? }
//            renew returns a NEW upload link (older links stop working) and
//            e-mails it to the customer
//        { action: "classify", classificationId, decision: "approve" | "correct", category? }
//            Full Stems: approve or correct a suggestion (manual override,
//            audited); the copy goes to (or moves to) its folder
//        { action: "rename_copy", copyId, name }
//        { action: "reprocess", id, inline? }      analysis again
//        { action: "role", id, fileId, slot }      change a file's type (audited)
//        { action: "organize", id, fileId }        retry a copy that failed
//        { action: "archive", id }                 finished orders only; deletes nothing
//        { action: "confirm_request", requestId, totalCents, name, email, phone?, track?, artist?,
//          serviceId? (project requests), linkDays?, sendEmail? }
//            WhatsApp Mix & Master request -> order confirmed by staff (migration 10):
//            status "confirmed", payment_method "manual", NO payment recorded;
//            returns the private upload link (and e-mails it when sendEmail)
//            — only with the upload portal on (MIX_UPLOAD_PORTAL=enabled). Off
//            (the first public version): no link is made or e-mailed
//            (uploadUrl: null, filesBy: "whatsapp"); staff send the customer
//            a link for the files personally on WhatsApp. "link" renew then
//            answers 409 UPLOADS_OFF.
//        { action: "cancel_manual", id }           manual order with no files yet (no-show)
//        -> { order, extras, ... }
//
//   Studio analysis worker (worker/audio-worker.js), Authorization: Bearer
//   AUDIO_WORKER_TOKEN (disabled when unset):
//   POST { action: "worker_claim", worker }  -> { job } | { job: null }
//   POST { action: "worker_finish", worker, jobId, orderId, ok, error?, files: [...] }
//
// Production never starts by itself: the technician checks the files,
// then moves the order on. Every action is recorded with the staff name.

const { sendJson, sendError, allowMethods, getQuery, log } = require("../_lib/http");
const { readJsonBody, BodyError } = require("../_lib/body");
const { getSiteConfig, getEmailConfig, uploadPortalEnabled } = require("../_lib/config");
const security = require("../_lib/security");
const auth = require("../_lib/admin-auth");
const db = require("../_lib/db");
const orders = require("../_lib/orders");
const { templates, longDate } = require("../_lib/emails");
const { deliverOnce } = require("../_lib/notify");
const { sendBrevoEmail } = require("../_lib/brevo");
const { slotLines } = require("../_lib/order-webhook");
const drive = require("../_lib/google-drive");
const portal = require("../_lib/order-portal");
const audio = require("../../js/audio-analysis.js");
const crypto = require("crypto");

const ERRORS = {
  ORDER_NOT_FOUND: [404, "Order not found."],
  ORDER_FILE_NOT_FOUND: [404, "File not found or not checkable."],
  ORDER_NOT_PAID: [409, "This order is not active (neither paid online nor confirmed by staff)."],
  ORDER_PRICE_MISMATCH: [409, "The amount does not match the catalogue price. Nothing was created."],
  ORDER_SERVICE_NOT_FOUND: [400, "Unknown service."],
  ORDER_NOT_MANUAL: [409, "Only orders confirmed by staff (not paid online) can be cancelled here."],
  ORDER_HAS_FILES: [409, "Files have already been uploaded to this order, so it cannot be cancelled here."],
  REQUEST_NOT_FOUND: [404, "This request no longer exists. Reload the list."],
  REQUEST_NOT_OPEN: [409, "This request has already been handled."],
  REQUEST_WRONG_KIND: [409, "Studio time is confirmed as a booking, not as an order."],
  REQUEST_INVALID: [400, "Please check the form."],
  ORDER_FILES_LOCKED: [409, "Files can no longer be checked: production has started or the order is closed. Move it back to \"awaiting files\" first."],
  ORDER_BAD_TRANSITION: [409, "This step is not possible from the current status."],
  ORDER_FILES_NOT_CHECKED: [409, "Accept every required file before marking the files as received."],
  ORDER_DELIVERY_URL_REQUIRED: [400, "Enter the https delivery link before completing the order."],
  INVALID_ACTION: [400, "Unknown action."],
  CLASSIFICATION_NOT_FOUND: [404, "This suggestion was replaced or does not exist. Reload the order."],
  INVALID_CATEGORY: [400, "Unknown category."],
  ORDER_INVALID_SLOT: [400, "This file type does not belong to the order."],
  ORDER_NOT_FINISHED: [409, "Only completed, refunded or cancelled orders can be archived."],
  ORDER_FILES_NOT_SUBMITTED: [409, "The customer has not submitted the files yet."],
  COPY_NOT_FOUND: [404, "Copy not found."],
  COPY_EXISTS: [409, "This file already has a copy in that folder."],
  INVALID_NAME: [400, "Use letters, numbers, spaces, dots, dashes, underscores or brackets (max 150)."],
  JOB_NOT_LEASED: [409, "This analysis job is not held by this worker any more."],
  JOB_NOT_FOUND: [404, "Analysis job not found."],
};
const STATUSES = new Set(["files_received", "in_production", "completed", "awaiting_files"]);

function orderError(res, error) {
  const known = ERRORS[error && error.message];
  if (known) {
    return sendError(res, known[0], error.message, known[1], error.detail ? { detail: String(error.detail) } : {});
  }
  // Migrations 6/7 (or 9/10 for manual orders) not applied yet: say so instead of a generic failure.
  if (error && (error.code === "42883" || error.code === "42P01" || error.code === "42703" || error.code === "PGRST202")) {
    log("warn", "admin_orders_not_installed", { code: error.code });
    return sendError(res, 503, "ORDERS_NOT_INSTALLED", "Mixing & Mastering orders need database migrations 6 and 7 (and 9 and 10 for orders confirmed by staff), which have not all been applied yet.");
  }
  log("error", "admin_orders_failed", { message: error && error.message, code: error && error.code });
  return sendError(res, 503, "SERVICE_UNAVAILABLE", "Orders are temporarily unavailable. Nothing was changed.");
}

const TAXONOMY_LIST = Object.entries(audio.TAXONOMY).map(([code, [family, label]]) => ({ code, family, label }));
const folderUrl = (id) => `https://drive.google.com/drive/folders/${encodeURIComponent(id)}`;
const fileUrl = (id) => `https://drive.google.com/file/d/${encodeURIComponent(id)}/view`;

// Staff view of the portal data: Drive links (staff only, the files stay
// private in the studio's Drive) instead of raw ids where useful.
function staffExtras(extras) {
  if (!extras) return null;
  const sub = extras.driveSubfolders || {};
  return {
    ...extras,
    originalsFolderUrl: extras.originalsFolderId ? folderUrl(extras.originalsFolderId) : null,
    folders: Object.entries(sub).filter(([k]) => /^\d{2}_/.test(k)).map(([key, id]) => ({ key, url: folderUrl(id) })).sort((a, b) => a.key.localeCompare(b.key)),
    notesFileUrl: sub.notes_file ? fileUrl(sub.notes_file) : null,
    copies: (extras.copies || []).map((c) => ({ ...c, url: fileUrl(c.driveFileId) })),
  };
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

async function workerRequest(req, res, { env, getRepository }) {
  const expected = String(env.AUDIO_WORKER_TOKEN || "");
  const given = String(req.headers.authorization || "").slice(7).trim();
  if (expected.length < 32 || !safeEqual(given, expected)) {
    log("warn", "worker_auth_refused", {});
    return sendError(res, 401, "NOT_AUTHENTICATED", "Not allowed.");
  }
  let body, repository;
  try {
    body = await readJsonBody(req, { maxBytes: 256 * 1024 });
    repository = getRepository();
  } catch (error) {
    if (error instanceof BodyError) return sendError(res, error.status, error.code, error.message);
    return sendError(res, 400, "INVALID_JSON", "Invalid JSON body.");
  }
  const worker = typeof body.worker === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(body.worker) ? `worker:${body.worker}` : null;
  if (!worker) return sendError(res, 400, "INVALID_INPUT", "Worker name required.");
  try {
    if (body.action === "worker_claim") {
      return sendJson(res, 200, { job: await repository.mixClaimJob(worker, 900, null) });
    }
    if (body.action === "worker_finish") {
      const jobId = Number(body.jobId);
      if (!Number.isSafeInteger(jobId) || !security.isUuid(body.orderId)) return sendError(res, 400, "INVALID_INPUT", "Unknown job.");
      if (body.ok !== true) {
        return sendJson(res, 200, { job: await repository.mixFinishJob(jobId, worker, false, null, String(body.error || "worker error").slice(0, 300)) });
      }
      const order = await repository.mixGetOrder(body.orderId);
      const extras = order && (await repository.mixOrderExtras(order.id));
      const known = extras && (extras.jobs || []).find((j) => Number(j.id) === jobId && j.status === "running");
      if (!known) return sendError(res, 409, "JOB_NOT_LEASED", ERRORS.JOB_NOT_LEASED[1]);
      const files = (order.files || []).filter((f) => f.status === "received" || f.status === "accepted");
      const overrides = {};
      for (const item of Array.isArray(body.files) ? body.files.slice(0, 200) : []) {
        const f = files.find((x) => x.id === item.fileId);
        if (!f) continue;
        const clean = audio.sanitizeMeasurement(item);
        if (!clean) continue;
        const header = clean.header.sampleRate ? clean.header : null;
        const warnings = portal.warningsFor(order, f.slot, f.fileName, header || clean.header, header ? clean.features : null);
        await repository.mixSaveFileAnalysis(order.id, f.id, "worker", String(item.analyzer || "worker").replace(/[^\w.-]/g, "").slice(0, 60) || "worker",
          { header: clean.header, features: clean.features }, warnings);
        overrides[f.id] = {
          header, features: header ? clean.features : null,
          candidates: Array.isArray(item.candidates) ? item.candidates.slice(0, 10).map((c) => ({ category: String(c.category), score: Number(c.score) })) : null,
          model: typeof item.model === "string" ? item.model.replace(/[^\w.:-]/g, "").slice(0, 60) : undefined,
          calibrated: item.calibrated === true,
        };
      }
      const job = { id: jobId, fileProfile: order.fileProfile, files: files.map((f) => ({ id: f.id, slot: f.slot, fileName: f.fileName, analysis: {} })) };
      // Files the worker did not measure keep the stored measurements.
      for (const f of job.files) {
        for (const a of (extras.analysis || []).filter((x) => x.fileId === f.id)) f.analysis[a.source] = { metadata: a.metadata, warnings: a.warnings };
      }
      return sendJson(res, 200, { job: await portal.completeJob(repository, job, worker, overrides) });
    }
    return sendError(res, 400, "INVALID_INPUT", "Unknown action.");
  } catch (error) {
    return orderError(res, error);
  }
}

// Staff confirmation of a WhatsApp Mix & Master request. Returns { data } or { problem }.
const EMAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
function validateManualOrder(body) {
  const str = (v, max) => (v === undefined || v === null ? "" : typeof v === "string" && v.length <= max ? v.trim() : null);
  if (!security.isUuid(body.requestId)) return { problem: "Unknown request." };
  const name = str(body.name, 100);
  const email = str(body.email, 254);
  const phone = str(body.phone, 30);
  const track = str(body.track, 120);
  const artist = str(body.artist, 100);
  if ([name, email, phone, track, artist].includes(null)) return { problem: "A field is too long." };
  if (name.length < 2) return { problem: "Enter the customer's name." };
  if (!EMAIL_RE.test(email)) return { problem: "Enter a valid e-mail address (the upload link and updates are sent there)." };
  if (phone && !/^[+()0-9 .-]{6,30}$/.test(phone)) return { problem: "The phone number is not valid." };
  const serviceId = body.serviceId === undefined || body.serviceId === null || body.serviceId === "" ? null : body.serviceId;
  if (serviceId !== null && !Object.prototype.hasOwnProperty.call(orders.SERVICES, serviceId)) return { problem: "Unknown service." };
  const totalCents = Number(body.totalCents);
  if (!Number.isInteger(totalCents) || totalCents <= 0) return { problem: "Confirm the total." };
  const linkDays = body.linkDays === undefined || body.linkDays === null ? 60 : Number(body.linkDays);
  if (!Number.isInteger(linkDays) || linkDays < 1 || linkDays > 365) return { problem: "The link must stay open 1 to 365 days." };
  return {
    data: {
      requestId: body.requestId, serviceId, totalCents, name, email: email.toLowerCase(), phone: phone || null,
      track: track || null, artist: artist || null, linkDays, sendEmail: body.sendEmail === true,
    },
  };
}

function createAdminOrdersHandler({
  env = process.env,
  getSite = () => getSiteConfig(env),
  getConfig = () => auth.getAdminConfig(env),
  getRepository = db.getRepository,
  getSecret = () => orders.getLinkSecret(env),
  getEmail = () => getEmailConfig(env),
  sendEmail = sendBrevoEmail,
  getDrive = drive.getDrive,
  now = () => Date.now(),
} = {}) {
  return async function adminOrders(req, res) {
    if (!allowMethods(req, res, ["GET", "POST"])) return;
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.setHeader("Cache-Control", "no-store");

    // The studio's analysis worker: its own bearer token, two actions only.
    if (req.method === "POST" && /^Bearer /.test(String(req.headers.authorization || ""))) {
      return workerRequest(req, res, { env, getRepository });
    }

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
      log("error", "admin_orders_config_error", { message: error && error.message });
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Orders are temporarily unavailable.");
    }

    const full = async (order) => {
      const extras = await repository.mixOrderExtras(order.id);
      return { order: { ...order, missingRequired: orders.missingRequired(order) }, extras: staffExtras(extras) };
    };

    if (req.method === "GET") {
      const q = getQuery(req);
      const id = q.id;
      try {
        if (id === undefined) return sendJson(res, 200, { staff: session.name, orders: await repository.mixAdminList2(200, q.archived === "1") });
        if (!security.isUuid(id)) return sendError(res, 400, "INVALID_INPUT", "Unknown order.");
        const order = await repository.mixGetOrder(id);
        if (!order) return sendError(res, 404, "ORDER_NOT_FOUND", ERRORS.ORDER_NOT_FOUND[1]);
        const events = await repository.mixAdminEvents(id);
        return sendJson(res, 200, {
          staff: session.name,
          ...(await full(order)),
          events,
          workerEnabled: portal.workerEnabled(env),
          taxonomy: TAXONOMY_LIST,
          driveFolderUrl: order.driveFolderId ? folderUrl(order.driveFolderId) : null,
        });
      } catch (error) {
        return orderError(res, error);
      }
    }

    const denied = auth.checkWrite(req, session, config, site.allowedOrigins);
    if (denied) return sendError(res, denied.status, denied.code, denied.message);
    let body;
    try {
      body = await readJsonBody(req, { maxBytes: 8 * 1024 });
    } catch (error) {
      if (error instanceof BodyError) return sendError(res, error.status, error.code, error.message);
      return sendError(res, 400, "INVALID_JSON", "Invalid JSON body.");
    }

    const emailCustomer = async (key, kind, message, order) => {
      try {
        const email = getEmail();
        const send = (m) => sendEmail({ apiKey: email.apiKey, sender: email.sender, ...m });
        return await deliverOnce({ repository, send, key, kind, message, to: { email: order.customerEmail, name: order.customerName }, replyTo: email.studio });
      } catch (error) {
        log("error", "admin_order_email_failed", { orderId: order.id, kind, message: error && error.message });
        return "failed";
      }
    };

    // Organised copies never block a decision: a Drive failure is reported
    // ("failed") and can be retried with action "organize".
    const safeOrganize = async (order, fn) => {
      try {
        const extras = await repository.mixOrderExtras(order.id);
        const r = await fn(extras);
        return r ? "done" : null;
      } catch (error) {
        log("error", "admin_organize_failed", { orderId: order.id, status: error && error.status, reason: error && error.reason, message: error && error.message });
        return "failed";
      }
    };
    // Beat + Vocals, Mastering and references: the type decides the copy.
    // Full Stems instrument/vocal files are organised by classification.
    const organizeAccepted = async (order, fileId) => {
      const file = (order.files || []).find((f) => f.id === fileId);
      if (!file || file.status !== "accepted") return null;
      const target = portal.targetOf(file, null);
      if (!target) return null;
      return safeOrganize(order, (extras) => portal.organizeCopy(repository, getDrive(), order, extras, file, target, session.name));
    };

    try {
      switch (body.action) {
        case "check_file": {
          if (!security.isUuid(body.fileId) || typeof body.accept !== "boolean") return sendError(res, 400, "INVALID_INPUT", "Unknown file.");
          const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) : "";
          if (!body.accept && note.length < 3) return sendError(res, 400, "INVALID_INPUT", "Say what is wrong with the file (the customer sees this note).");
          const order = await repository.mixAdminCheckFile(body.fileId, body.accept, note, session.name);
          let emailed = null;
          let organized = null;
          if (body.accept) organized = await organizeAccepted(order, body.fileId);
          if (!body.accept) {
            const f = (order.files || []).find((x) => x.id === body.fileId) || {};
            let link = null;
            try {
              if (!orders.linkProblem(order, order.linkVersion, Date.now())) {
                link = await orders.issueUploadUrl(repository, site.siteUrl, order.id, getSecret());
              }
            } catch (error) {
              log("error", "order_link_unavailable", { orderId: order.id, message: error && error.message });
            }
            emailed = await emailCustomer(`order:${order.id}:rejected:${body.fileId}`, "order_file_rejected_customer",
              templates.order_file_rejected_customer(order, { fileName: f.fileName || "file", slotLabel: orders.SLOT_LABELS[f.slot] || f.slot || "File", note, link }), order);
          }
          return sendJson(res, 200, { ...(await full(order)), emailed, organized });
        }
        case "set_status": {
          if (!security.isUuid(body.id) || !STATUSES.has(body.status)) return sendError(res, 400, "INVALID_INPUT", "Unknown order or status.");
          const url = typeof body.deliveryUrl === "string" ? body.deliveryUrl.trim() : null;
          const order = await repository.mixAdminSetStatus(body.id, body.status, url || null, session.name);
          // Customer edits are closed from here on: make sure the notes file on
          // Drive holds the final text (a failed earlier write is repaired).
          if (["files_received", "in_production"].includes(body.status)) {
            try {
              await portal.syncNotesFile(repository, getDrive(), order.id, "always");
            } catch (error) {
              log("error", "admin_notes_file_failed", { orderId: order.id, status: error && error.status, message: error && error.message });
            }
          }
          let emailed = null;
          if (body.status === "completed") {
            emailed = await emailCustomer(`order:${order.id}:completed`, "order_completed_customer", templates.order_completed_customer(order), order);
          } else if (body.status === "in_production") {
            emailed = await emailCustomer(`order:${order.id}:production`, "order_production_customer", templates.order_production_customer(order), order);
          }
          return sendJson(res, 200, { ...(await full(order)), emailed });
        }
        case "link": {
          if (!security.isUuid(body.id) || !["renew", "revoke"].includes(body.mode)) return sendError(res, 400, "INVALID_INPUT", "Unknown order or action.");
          const days = Number.isInteger(body.days) ? body.days : 30;
          const order = await repository.mixAdminLink(body.id, body.mode, days, session.name);
          if (body.mode === "revoke") return sendJson(res, 200, { order });
          if (!uploadPortalEnabled(env)) {
            return sendError(res, 409, "UPLOADS_OFF", "The website upload portal is off: send the customer a link for the files on WhatsApp.");
          }
          const link = await orders.issueUploadUrl(repository, site.siteUrl, order.id, getSecret());
          const manual = order.paymentMethod === "manual";
          const details = { link, slotLines: slotLines(order), expires: longDate(order.linkExpiresAt, "Europe/Madrid") };
          const emailed = await emailCustomer(`order:${order.id}:link:v${order.linkVersion}`, manual ? "order_confirmed_customer" : "order_paid_customer",
            manual ? templates.order_confirmed_customer(order, details) : templates.order_paid_customer(order, details), order);
          return sendJson(res, 200, { order, uploadUrl: link, emailed });
        }
        case "classify": {
          const cid = Number(body.classificationId);
          const category = typeof body.category === "string" ? body.category : null;
          if (!Number.isSafeInteger(cid) || cid < 1 || !["approve", "correct"].includes(body.decision)
            || (body.decision === "correct" && !audio.TAXONOMY[category])) {
            return sendError(res, 400, "INVALID_INPUT", "Unknown suggestion or category.");
          }
          const family = body.decision === "correct" ? audio.TAXONOMY[category][0] : null;
          const r = await repository.mixDecideClassification(cid, body.decision, category, family, session.name);
          const order = await repository.mixGetOrder(r.orderId);
          let organized = null;
          const file = (order.files || []).find((f) => f.id === r.fileId);
          if (file && ["received", "accepted"].includes(file.status)) {
            organized = await safeOrganize(order, async (extras) =>
              portal.placeClassifiedCopy(repository, getDrive(), order, extras, file, r.category, session.name));
          }
          return sendJson(res, 200, { ...(await full(order)), organized });
        }
        case "rename_copy": {
          const copyId = Number(body.copyId);
          const name = typeof body.name === "string" ? body.name.trim() : "";
          if (!Number.isSafeInteger(copyId) || copyId < 1) return sendError(res, 400, "INVALID_INPUT", "Unknown copy.");
          const r = await repository.mixRenameCopy(copyId, name, session.name);
          let renamedOnDrive = true;
          try {
            await getDrive().updateFile(r.driveFileId, { name });
          } catch (error) {
            renamedOnDrive = false;
            log("error", "admin_copy_rename_failed", { orderId: r.orderId, status: error && error.status, reason: error && error.reason });
          }
          return sendJson(res, 200, { ...(await full(await repository.mixGetOrder(r.orderId))), renamedOnDrive });
        }
        case "reprocess": {
          if (!security.isUuid(body.id)) return sendError(res, 400, "INVALID_INPUT", "Unknown order.");
          const job = await repository.mixEnqueueAnalysis(body.id, session.name);
          let ran = false;
          if (!portal.workerEnabled(env) || body.inline === true) ran = await portal.runInline(repository, job.id);
          return sendJson(res, 200, { ...(await full(await repository.mixGetOrder(body.id))), job, ran });
        }
        case "role": {
          if (!security.isUuid(body.id) || !security.isUuid(body.fileId) || typeof body.slot !== "string") {
            return sendError(res, 400, "INVALID_INPUT", "Unknown file or type.");
          }
          const order = await repository.mixSetFileRole(body.id, body.fileId, body.slot, session.name, true);
          return sendJson(res, 200, await full(order));
        }
        case "organize": {
          if (!security.isUuid(body.id) || !security.isUuid(body.fileId)) return sendError(res, 400, "INVALID_INPUT", "Unknown file.");
          const order = await repository.mixGetOrder(body.id);
          if (!order) return sendError(res, 404, "ORDER_NOT_FOUND", ERRORS.ORDER_NOT_FOUND[1]);
          const extras = await repository.mixOrderExtras(order.id);
          const c = (extras.classifications || []).find((x) => x.fileId === body.fileId && x.status !== "pending");
          const file = (order.files || []).find((f) => f.id === body.fileId);
          if (!file || !["received", "accepted"].includes(file.status)) return sendError(res, 404, "ORDER_FILE_NOT_FOUND", ERRORS.ORDER_FILE_NOT_FOUND[1]);
          const organized = c
            ? await safeOrganize(order, async (ex) => portal.placeClassifiedCopy(repository, getDrive(), order, ex, file, c.finalCategory, session.name))
            : file.status === "accepted" ? await organizeAccepted(order, file.id) : null;
          return sendJson(res, 200, { ...(await full(order)), organized });
        }
        case "confirm_request": {
          const { data, problem } = validateManualOrder(body);
          if (problem) return sendError(res, 400, "INVALID_INPUT", problem);
          const r = await repository.mixConfirmRequest(data.requestId, data.serviceId, data.totalCents, data.name, data.email,
            data.phone, data.track, data.artist, data.linkDays, session.name);
          const order = r.order;
          log("info", "admin_order_confirmed_manually", { staff: session.name, orderId: order.id, created: r.created === true });
          // The private link: same HMAC token mechanism as a paid order (only
          // its SHA-256 is stored). Shown to staff to share; e-mailed on request.
          const portal = uploadPortalEnabled(env);
          let uploadUrl = null;
          try {
            if (portal && !orders.linkProblem(order, order.linkVersion, now())) uploadUrl = await orders.issueUploadUrl(repository, site.siteUrl, order.id, getSecret());
          } catch (error) {
            log("error", "order_link_unavailable", { orderId: order.id, message: error && error.message });
          }
          let emailed = null;
          if (uploadUrl && data.sendEmail) {
            emailed = await emailCustomer(`order:${order.id}:link:v${order.linkVersion}`, "order_confirmed_customer",
              templates.order_confirmed_customer(order, { link: uploadUrl, slotLines: slotLines(order), expires: longDate(order.linkExpiresAt, "Europe/Madrid") }), order);
          }
          return sendJson(res, 200, {
            ...(await full(order)), request: r.request, created: r.created === true, uploadUrl, emailed, filesBy: portal ? "portal" : "whatsapp",
          });
        }
        case "cancel_manual": {
          if (!security.isUuid(body.id)) return sendError(res, 400, "INVALID_INPUT", "Unknown order.");
          return sendJson(res, 200, await full(await repository.mixAdminCancelManual(body.id, session.name)));
        }
        case "archive": {
          if (!security.isUuid(body.id)) return sendError(res, 400, "INVALID_INPUT", "Unknown order.");
          return sendJson(res, 200, await full(await repository.mixAdminArchive(body.id, session.name)));
        }
        default:
          return sendError(res, 400, "INVALID_INPUT", "Unknown action.");
      }
    } catch (error) {
      return orderError(res, error);
    }
  };
}

module.exports = createAdminOrdersHandler();
module.exports.createAdminOrdersHandler = createAdminOrdersHandler;
module.exports.validateManualOrder = validateManualOrder;
