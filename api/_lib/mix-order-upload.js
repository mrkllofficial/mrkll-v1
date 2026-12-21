"use strict";

// POST /api/mix-orders?op=upload — the customer's private upload portal (upload.html).
// Every request carries the private link token (from the page's #fragment):
//   { token, action, ... }
//
//   get                                  -> { order, chunkBytes, maxFileBytes }
//   start    { slot, name, size, mimeType, md5, analysis? }
//                                        -> { fileId, uploadUrl, chunkBytes, warnings }
//            The server checks the Drive has room, then creates a Google
//            Drive resumable session in the order's 01_ORIGINALS folder; the
//            browser sends the bytes DIRECTLY to Google (no file data through
//            Vercel). The browser never gets a Google token: only this one
//            session URL. `analysis` = header and measurements computed in
//            the browser (js/audio-analysis.js): informative only.
//   offset   { uploadUrl, size }         -> { complete, offset }   (resume)
//   complete { fileId, uploadUrl, md5 } -> { order }  the session URL must be
//            the one the server created for THIS file (hash in the database);
//            the Drive file id comes from Google's answer for that session,
//            never from the browser. Then, on Drive: right folder, this order,
//            not trashed, same size, same MD5 as the browser computed.
//            Otherwise that file (and only that file) is trashed and the
//            customer is asked to upload it again. Then the server reads the
//            first 256 KB back from Drive and checks the audio header itself.
//   remove   { fileId }                  -> { order }   (wrong file)
//   role     { fileId, slot }            -> { order }   (wrong file type)
//   details  { artistName, trackTitle }  -> { order }
//   notes    { notes }                   -> { order }
//            After the first submission, details and notes are also
//            written to 09_NOTES/PROJECT_NOTES.txt (from the database).
//   submit                               -> { order, changed }  when every
//            required file is received; writes 09_NOTES/PROJECT_NOTES.txt,
//            queues the analysis, e-mails the studio and the customer.
//
// 400 INVALID_INPUT  403 LINK_INVALID/LINK_REVOKED/ORDER_NOT_PAID/…  409 …
// 410 LINK_EXPIRED  429  503 UPLOADS_NOT_CONFIGURED / SERVICE_UNAVAILABLE
// 404 UPLOADS_OFF  the portal is off (default, MIX_UPLOAD_PORTAL unset): MRKLL
//                  sends the customer a link for the files on WhatsApp
// 507 STORAGE_FULL (the studio is alerted; nothing is bought automatically)

const crypto = require("crypto");
const { sendJson, sendError, allowMethods, log } = require("./http");
const { readJsonBody, BodyError } = require("./body");
const { getSiteConfig, getEmailConfig, uploadPortalEnabled } = require("./config");
const security = require("./security");
const db = require("./db");
const drive = require("./google-drive");
const orders = require("./orders");
const { createRateLimiter } = require("./rate-limit");
const { previewDetail } = require("./diagnostics");
const { templates } = require("./emails");
const { deliverOnce } = require("./notify");
const { sendBrevoEmail } = require("./brevo");
const portal = require("./order-portal");

const CHUNK_BYTES = 8 * 1024 * 1024;     // multiple of 256 KiB
const MAX_FILE_BYTES = 5 * 1024 ** 3;    // 5 GiB (also enforced in SQL)

const LINK_ERRORS = {
  LINK_INVALID: [403, "This upload link is not valid. Please use the link from your order e-mail."],
  LINK_REVOKED: [403, "This upload link has been replaced. Please use the latest link we sent you, or contact us."],
  LINK_EXPIRED: [410, "This upload link has expired. Contact us and we will send you a new one."],
  ORDER_NOT_PAID: [403, "This order is not open for uploads. Please contact us."],
  ORDER_UNDER_REVIEW: [403, "We are checking the payment of this order. We will contact you by e-mail."],
  ORDER_REFUNDED: [403, "This order has been refunded."],
};

const DB_ERRORS = {
  ORDER_NOT_PAID: [403, "This order is not open for uploads. Please contact us."],
  ORDER_LINK_REVOKED: [403, "This upload link has been replaced. Please use the latest link we sent you, or contact us."],
  ORDER_LINK_EXPIRED: [410, "This upload link has expired. Contact us and we will send you a new one."],
  ORDER_FILES_LOCKED: [409, "Your files have been checked and production has started: uploads are closed. Contact us if you need to change something."],
  ORDER_INVALID_SLOT: [400, "This file type does not belong to your order."],
  ORDER_TOO_MANY_FILES: [409, "This order already has the maximum number of files (100). Contact us if you need more."],
  ORDER_TOO_LARGE: [409, "This order already has the maximum total size (20 GB). Contact us if you need more."],
  ORDER_FILE_NOT_FOUND: [404, "File not found in this order."],
  ORDER_FILE_NOT_UPLOADING: [409, "This file is not being uploaded."],
  ORDER_FILES_MISSING: [409, "Some required files are still missing."],
  ORDER_UPLOADS_RUNNING: [409, "Wait until every upload has finished, then confirm."],
};
const STORAGE_FULL = "Our file storage is full right now, so this file cannot be uploaded. The studio has been told — please try again later, or reply to your order e-mail.";

const str = (v) => (typeof v === "string" ? v.trim() : "");
const sha256 = (v) => crypto.createHash("sha256").update(String(v)).digest("hex");

function cleanName(value) {
  const base = String(value || "").normalize("NFC").replace(/[^\p{L}\p{N} ._()-]/gu, "_").replace(/\s+/g, " ").trim().slice(0, 150);
  return base || "file";
}

function createOrderUploadHandler({
  getRepository = db.getRepository,
  getDrive = drive.getDrive,
  getSite = getSiteConfig,
  getSecret = orders.getLinkSecret,
  getEmail = getEmailConfig,
  sendEmail = sendBrevoEmail,
  now = () => Date.now(),
  limiter = createRateLimiter({ limit: 300, windowMs: 60 * 1000 }),
  salt = crypto.randomBytes(32).toString("hex"),
  env = process.env,
} = {}) {
  return async function orderUpload(req, res) {
    if (!allowMethods(req, res, ["POST"])) return;
    // First public version: files are not uploaded through the website.
    if (!uploadPortalEnabled(env)) {
      return sendError(res, 404, "UPLOADS_OFF", "Files are not uploaded through this website: MRKLL sends you a private link for your files on WhatsApp.");
    }

    let site, secret, repository;
    try {
      site = getSite();
      secret = getSecret();
      repository = getRepository();
    } catch (error) {
      log("error", "upload_config_error", { message: error && error.message });
      return sendError(res, 503, "UPLOADS_NOT_CONFIGURED", "Uploads are temporarily unavailable. Please try again later or e-mail us.",
        previewDetail({ reason: "configuration", detail: error && error.name === "ConfigError" ? error.message : undefined }, env));
    }
    if (!security.isAllowedOrigin(req, site.allowedOrigins)) {
      return sendError(res, 403, "ORIGIN_NOT_ALLOWED", "Request not allowed.");
    }
    if (!limiter.take(security.hashIp(security.getClientIp(req), salt)).allowed) {
      return sendError(res, 429, "RATE_LIMITED", "Too many requests. Please wait a minute.");
    }

    let body;
    try {
      body = await readJsonBody(req, { maxBytes: 16 * 1024 });
    } catch (error) {
      if (error instanceof BodyError) return sendError(res, error.status, error.code, error.message);
      return sendError(res, 400, "INVALID_JSON", "Invalid JSON body.");
    }

    // 1. The link: known token hash of the current version, not revoked, not
    //    expired, order paid. (`secret` is only checked to be configured.)
    let order = null;
    try {
      order = await orders.orderByToken(repository, body.token);
    } catch (error) {
      log("error", "upload_order_read_failed", { message: error && error.message, code: error && error.code });
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Uploads are temporarily unavailable. Please try again.");
    }
    const problem = orders.linkProblem(order, order && order.linkVersion, now());
    if (problem) {
      if (problem === "LINK_INVALID") log("info", "upload_link_refused", {});
      const [status, message] = LINK_ERRORS[problem];
      return sendError(res, status, problem, message);
    }

    const extrasOf = async (o) => {
      try {
        return await repository.mixOrderExtras(o.id);
      } catch (error) {
        log("error", "upload_extras_failed", { orderId: o.id, message: error && error.message });
        return null;
      }
    };
    const reply = async (o, extra = {}) =>
      sendJson(res, 200, { order: orders.publicOrder(o, await extrasOf(o)), ...extra }, { "Cache-Control": "no-store" });
    const studioMail = async (key, kind, message) => {
      try {
        const email = getEmail();
        const send = (m) => sendEmail({ apiKey: email.apiKey, sender: email.sender, ...m });
        await deliverOnce({ repository, send, key, kind, message, to: email.studio });
      } catch (error) {
        log("error", "upload_studio_email_failed", { orderId: order.id, kind, message: error && error.message });
      }
    };
    const storageFull = async (freeBytes, size) => {
      log("error", "upload_storage_full", { orderId: order.id, size });
      await studioMail(`drive_quota:${new Date(now()).toISOString().slice(0, 10)}`, "drive_quota_studio",
        templates.drive_quota_studio({ reference: order.reference, freeBytes, neededBytes: size }));
      return sendError(res, 507, "STORAGE_FULL", STORAGE_FULL);
    };
    const dbFail = (error, what) => {
      const known = DB_ERRORS[error && error.message];
      if (known) {
        return sendError(res, known[0], error.message, known[1],
          error.message === "ORDER_FILES_MISSING" && error.detail ? { missing: String(error.detail).split(",") } : {});
      }
      log("error", `upload_${what}_failed`, { orderId: order.id, message: error && error.message, code: error && error.code });
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Something went wrong on our side. Please try again.");
    };
    const driveFail = (error, what) => {
      log("error", `upload_drive_${what}_failed`, { orderId: order.id, status: error && error.status, reason: error && error.reason, message: error && error.message });
      if (error instanceof drive.DriveConfigError) {
        return sendError(res, 503, "UPLOADS_NOT_CONFIGURED", "Uploads are temporarily unavailable. Please try again later or e-mail us.",
          previewDetail({ reason: "drive_not_configured", detail: error.message }, env));
      }
      return sendError(res, 502, "STORAGE_ERROR", "The file storage did not answer. Please try again in a moment.",
        previewDetail({ reason: error && error.reason ? `drive_${error.reason}` : "drive_error", providerStatus: error && error.status }, env));
    };

    // The database holds the customer's text; Drive's PROJECT_NOTES.txt is
    // a mirror for the technicians. A failed write never loses the text: the
    // next change, the submission or the staff status change writes it again.
    const syncNotes = async (mode) => {
      try {
        await portal.syncNotesFile(repository, getDrive(), order.id, mode);
      } catch (error) {
        log("error", "upload_notes_file_failed", { orderId: order.id, status: error && error.status, message: error && error.message });
      }
    };

    const action = str(body.action);
    switch (action) {
      case "get":
        return reply(order, { chunkBytes: CHUNK_BYTES, maxFileBytes: MAX_FILE_BYTES });

      case "start": {
        const slot = str(body.slot);
        const size = typeof body.size === "number" ? body.size : NaN;
        const md5 = str(body.md5).toLowerCase();
        const mimeType = str(body.mimeType).slice(0, 100) || "application/octet-stream";
        if (!(order.slots || []).some((s) => s.slot === slot) || !Number.isSafeInteger(size) || size <= 0 || size > MAX_FILE_BYTES
          || !/^[0-9a-f]{32}$/.test(md5) || !/^[\w.+-]+\/[\w.+-]+$/.test(mimeType)) {
          return sendError(res, 400, "INVALID_INPUT", "This file cannot be uploaded (type, size or name).");
        }
        if (!["awaiting_files", "files_submitted"].includes(order.productionStatus)) {
          return sendError(res, 409, "ORDER_FILES_LOCKED", DB_ERRORS.ORDER_FILES_LOCKED[1]);
        }
        let client, folderId, uploadUrl;
        const name = cleanName(body.name);
        try {
          client = getDrive();
          await portal.assertStorage(client, size);
          folderId = await portal.ensureOriginalsFolder(repository, client, order, await repository.mixOrderExtras(order.id));
          // The original keeps the customer's file name; the type is in its properties.
          uploadUrl = await client.createUploadSession({
            name, size, mimeType, origin: req.headers.origin,
            parentId: folderId, appProperties: { mrkll_order: order.id, slot },
          });
        } catch (error) {
          if (error instanceof portal.StorageFullError) return storageFull(error.freeBytes, size);
          if (portal.isQuotaError(error)) return storageFull(null, size);
          if (error instanceof drive.DriveError || error instanceof drive.DriveConfigError) return driveFail(error, "start");
          return dbFail(error, "folder");
        }
        let fileId;
        try {
          fileId = await repository.mixStartFile(order.id, slot, name, size, mimeType, md5, sha256(uploadUrl));
        } catch (error) {
          return dbFail(error, "start");
        }
        let warnings = [];
        if (body.analysis) {
          try {
            warnings = await portal.saveBrowserAnalysis(repository, order, fileId, slot, name, body.analysis);
          } catch (error) {
            log("warn", "upload_browser_analysis_not_saved", { orderId: order.id, message: error && error.message });
          }
        }
        log("info", "upload_started", { orderId: order.id, slot, size });
        return sendJson(res, 200, { fileId, uploadUrl, chunkBytes: CHUNK_BYTES, warnings }, { "Cache-Control": "no-store" });
      }

      case "offset": {
        const size = typeof body.size === "number" ? body.size : NaN;
        if (!drive.isSessionUrl(body.uploadUrl) || !Number.isSafeInteger(size) || size <= 0) {
          return sendError(res, 400, "INVALID_INPUT", "Invalid upload.");
        }
        let file;
        try {
          file = await repository.mixFileBySession(order.id, sha256(body.uploadUrl));
        } catch (error) {
          return dbFail(error, "offset");
        }
        if (!file || Number(file.sizeBytes) !== size) return sendError(res, 404, "UPLOAD_NOT_FOUND", "This upload does not belong to your order.");
        try {
          const o = await getDrive().sessionOffset(body.uploadUrl, size);
          return sendJson(res, 200, { complete: o.complete, offset: o.offset }, { "Cache-Control": "no-store" });
        } catch (error) {
          if (error && (error.status === 404 || error.status === 410)) {
            return sendError(res, 410, "UPLOAD_EXPIRED", "This upload can no longer be resumed. Please start the file again.");
          }
          return driveFail(error, "offset");
        }
      }

      case "complete": {
        // The Drive file is NEVER taken from the browser. The browser proves
        // which upload it means with the session URL the server created for
        // this file of this order (stored only as a SHA-256 hash); Google then
        // tells the server which file that session produced. So a customer
        // cannot complete, trash or overwrite another file of their order,
        // a file of another order, or anything else on the Drive.
        const fileId = str(body.fileId);
        const uploadUrl = typeof body.uploadUrl === "string" ? body.uploadUrl : "";
        const md5 = str(body.md5).toLowerCase();
        const row = (order.files || []).find((f) => f.id === fileId);
        if (!orders.UUID_RE.test(fileId) || !row || !/^[0-9a-f]{32}$/.test(md5)) {
          return sendError(res, 400, "INVALID_INPUT", "Invalid upload.");
        }
        // Replayed / repeated request for a file already received: no Drive call.
        if (row.status === "received" || row.status === "accepted") return reply(order);
        if (row.status !== "uploading") return sendError(res, 409, "ORDER_FILE_NOT_UPLOADING", DB_ERRORS.ORDER_FILE_NOT_UPLOADING[1]);
        if (!["awaiting_files", "files_submitted"].includes(order.productionStatus)) {
          return sendError(res, 409, "ORDER_FILES_LOCKED", DB_ERRORS.ORDER_FILES_LOCKED[1]);
        }
        if (!drive.isSessionUrl(uploadUrl)) return sendError(res, 400, "INVALID_INPUT", "Invalid upload.");
        let bySession;
        try {
          bySession = await repository.mixFileBySession(order.id, sha256(uploadUrl));
        } catch (error) {
          return dbFail(error, "complete");
        }
        if (!bySession || bySession.id !== fileId || bySession.status !== "uploading") {
          // A concurrent duplicate request may have completed this same file
          // between the order read above and this lookup (completion clears
          // the session hash): same answer as a replay, nothing changes.
          try {
            const again = await orders.orderByToken(repository, body.token);
            const r2 = again && (again.files || []).find((x) => x.id === fileId);
            if (r2 && (r2.status === "received" || r2.status === "accepted")) return reply(again);
          } catch (error) {
            return dbFail(error, "complete");
          }
          log("warn", "upload_session_mismatch", { orderId: order.id, slot: row.slot });
          return sendError(res, 404, "UPLOAD_NOT_FOUND", "This upload does not belong to your order.");
        }
        let session;
        try {
          session = await getDrive().sessionOffset(uploadUrl, Number(row.sizeBytes));
        } catch (error) {
          if (error && (error.status === 404 || error.status === 410)) {
            return sendError(res, 410, "UPLOAD_EXPIRED", "This upload can no longer be resumed. Please start the file again.");
          }
          return driveFail(error, "verify");
        }
        if (!session.complete) {
          return sendError(res, 409, "UPLOAD_INCOMPLETE", "This file has not finished uploading yet.", { offset: session.offset });
        }
        const driveFileId = session.file && session.file.id;
        if (!driveFileId) {
          log("error", "upload_session_no_file", { orderId: order.id, slot: row.slot });
          return sendError(res, 502, "STORAGE_ERROR", "The file storage did not answer. Please try again in a moment.");
        }
        if (body.driveFileId !== undefined && body.driveFileId !== driveFileId) {
          // Only informative: the browser value is never used.
          log("warn", "upload_browser_drive_id_ignored", { orderId: order.id, slot: row.slot });
        }
        if ((order.files || []).some((x) => x.id !== fileId && x.driveFileId === driveFileId)) {
          log("error", "upload_drive_file_reused", { orderId: order.id, slot: row.slot });
          return sendError(res, 409, "UPLOAD_VERIFY_FAILED", "This upload does not match your file. Please upload it again.");
        }
        const extras = await extrasOf(order);
        const originals = extras && extras.originalsFolderId;
        let f;
        try {
          f = await getDrive().getFile(driveFileId);
        } catch (error) {
          return driveFail(error, "verify");
        }
        const checks = {
          // 01_ORIGINALS (or the order folder, for uploads started before it existed)
          inFolder: Array.isArray(f.parents) && f.parents.some((p) => p && (p === originals || p === order.driveFolderId)),
          sameOrder: Boolean(f.appProperties && f.appProperties.mrkll_order === order.id),
          sameSlot: Boolean(f.appProperties && f.appProperties.slot === row.slot),
          notTrashed: f.trashed !== true,
          size: Number(f.size) === Number(row.sizeBytes),
          md5: String(f.md5Checksum || "").toLowerCase() === md5 && md5 === String(row.clientMd5 || "").toLowerCase(),
        };
        if (!Object.values(checks).every(Boolean)) {
          log("error", "upload_verify_mismatch", { orderId: order.id, slot: row.slot, checks });
          try {
            // The file came from THIS file's own session: trash it only if it
            // is also in this order's folder, tagged with this order, and not
            // referenced by any stored file.
            if (checks.inFolder && checks.sameOrder) await getDrive().trashFile(driveFileId);
            await repository.mixRemoveFile(order.id, fileId);
          } catch (error) {
            log("error", "upload_mismatch_cleanup_failed", { orderId: order.id, message: error && error.message });
          }
          return sendError(res, 409, "UPLOAD_VERIFY_FAILED",
            "The file that arrived does not match your file (size or checksum). Please upload it again.", { checks });
        }
        let updated;
        try {
          // drive_file_id is UNIQUE in the database: a Drive file can belong
          // to one stored file of one order only.
          updated = await repository.mixCompleteFile(order.id, fileId, driveFileId, md5);
          log("info", "upload_received", { orderId: order.id, slot: row.slot, size: Number(row.sizeBytes) });
        } catch (error) {
          if (error && error.code === "23505") {
            log("error", "upload_drive_file_taken", { orderId: order.id, slot: row.slot });
            return sendError(res, 409, "UPLOAD_VERIFY_FAILED", "This upload does not match your file. Please upload it again.");
          }
          // A concurrent duplicate request already completed it: same answer as a replay.
          if (error && error.message === "ORDER_FILE_NOT_UPLOADING") {
            try {
              const again = await orders.orderByToken(repository, body.token);
              const r2 = again && (again.files || []).find((x) => x.id === fileId);
              if (r2 && (r2.status === "received" || r2.status === "accepted") && r2.driveFileId === driveFileId) return reply(again);
            } catch (e) {
              log("error", "upload_order_read_failed", { orderId: order.id, message: e && e.message });
            }
          }
          return dbFail(error, "complete");
        }
        try {
          await portal.checkHeaderOnDrive(repository, getDrive(), order, row, driveFileId, extras);
          // A file added after submission: analyse the order again.
          if (updated.productionStatus === "files_submitted") await portal.enqueueAnalysis(repository, order.id, "customer", env);
        } catch (error) {
          log("error", "upload_check_failed", { orderId: order.id, message: error && error.message });
        }
        return reply(updated);
      }

      case "role": {
        const fileId = str(body.fileId);
        const slot = str(body.slot);
        if (!orders.UUID_RE.test(fileId) || !(order.slots || []).some((s) => s.slot === slot)) {
          return sendError(res, 400, "INVALID_INPUT", "This file type does not belong to your order.");
        }
        try {
          return reply(await repository.mixSetFileRole(order.id, fileId, slot, "customer", false));
        } catch (error) {
          return dbFail(error, "role");
        }
      }

      case "details": {
        const artist = typeof body.artistName === "string" ? body.artistName.replace(/\s+/g, " ").trim() : "";
        const track = typeof body.trackTitle === "string" ? body.trackTitle.replace(/\s+/g, " ").trim() : "";
        if (artist.length > 100 || track.length > 120 || /[\u0000-\u001f\u007f<>]/.test(artist + track)) {
          return sendError(res, 400, "INVALID_INPUT", "Artist name up to 100 characters, track title up to 120.");
        }
        let saved;
        try {
          saved = await repository.mixSetDetails(order.id, artist, track);
        } catch (error) {
          return dbFail(error, "details");
        }
        await syncNotes("if_exists_or_submitted");
        return reply(saved);
      }

      case "remove": {
        const fileId = str(body.fileId);
        if (!orders.UUID_RE.test(fileId)) return sendError(res, 400, "INVALID_INPUT", "Invalid file.");
        let r;
        try {
          r = await repository.mixRemoveFile(order.id, fileId);
        } catch (error) {
          return dbFail(error, "remove");
        }
        if (r.driveFileId) {
          try {
            await getDrive().trashFile(r.driveFileId);
          } catch (error) {
            log("error", "upload_trash_failed", { orderId: order.id, status: error && error.status, reason: error && error.reason });
          }
        }
        return reply(r.order);
      }

      case "notes": {
        const notes = typeof body.notes === "string" ? body.notes.replace(/\r\n?/g, "\n").trim() : "";
        if (notes.length > 5000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(notes)) {
          return sendError(res, 400, "INVALID_INPUT", "Notes are limited to 5000 characters.");
        }
        let saved;
        try {
          saved = await repository.mixSaveNotes(order.id, notes);
        } catch (error) {
          return dbFail(error, "notes");
        }
        await syncNotes("if_exists_or_submitted");
        return reply(saved);
      }

      case "submit": {
        let r;
        try {
          r = await repository.mixSubmitFiles(order.id);
        } catch (error) {
          return dbFail(error, "submit");
        }
        if (r.changed) {
          await syncNotes("always");
          try {
            await portal.enqueueAnalysis(repository, order.id, "customer", env);
          } catch (error) {
            // The submission stands; staff can queue the analysis again.
            log("error", "upload_analysis_queue_failed", { orderId: order.id, message: error && error.message });
          }
          try {
            const email = getEmail();
            const send = (m) => sendEmail({ apiKey: email.apiKey, sender: email.sender, ...m });
            const o = r.order;
            const files = (o.files || []).filter((f) => f.status === "received" || f.status === "accepted")
              .map((f) => `${orders.SLOT_LABELS[f.slot] || f.slot}: ${f.fileName} (${(Number(f.sizeBytes) / 1048576).toFixed(1)} MB)`);
            const stamp = String(o.filesSubmittedAt || now());
            await deliverOnce({ repository, send, key: `order:${o.id}:files_studio:${stamp}`, kind: "order_files_studio",
              message: templates.order_files_studio(o, files), to: email.studio, replyTo: { email: o.customerEmail, name: o.customerName } });
            await deliverOnce({ repository, send, key: `order:${o.id}:files_customer:${stamp}`, kind: "order_files_customer",
              message: templates.order_files_customer(o), to: { email: o.customerEmail, name: o.customerName }, replyTo: email.studio });
          } catch (error) {
            // The submission is recorded; the staff list shows it even if an e-mail failed.
            log("error", "upload_submit_email_failed", { orderId: order.id, message: error && error.message });
          }
        }
        return reply(r.order, { changed: Boolean(r.changed) });
      }

      default:
        return sendError(res, 400, "INVALID_INPUT", "Unknown action.");
    }
  };
}

module.exports = createOrderUploadHandler();
module.exports.createOrderUploadHandler = createOrderUploadHandler;
module.exports.cleanName = cleanName;
module.exports.CHUNK_BYTES = CHUNK_BYTES;
