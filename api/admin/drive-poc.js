"use strict";

// /api/admin/drive-poc — Phase 5.2 Google Drive proof of concept.
// Staff session required, and DRIVE_POC_ENABLED=1 (otherwise 404).
//
//   POST { action: "start", name, size, mimeType }
//        → 200 { uploadUrl, chunkBytes }   (resumable session, created here)
//   POST { action: "offset", uploadUrl, size }
//        → 200 { offset, complete }        (fallback if the browser cannot read Range)
//   POST { action: "verify", fileId, size, md5 }
//        → 200 { file: { id, name, size, md5 }, checks: { size, md5, ownedByMe, inFolder, notTrashed } }
//
// The browser never receives an OAuth token, the client secret or the
// refresh token: only the session URL of the one file being uploaded.
// No customer data: this is a staff-only test with test files.

const { sendJson, sendError, allowMethods, log } = require("../_lib/http");
const { readJsonBody, BodyError } = require("../_lib/body");
const { getSiteConfig } = require("../_lib/config");
const auth = require("../_lib/admin-auth");
const drive = require("../_lib/google-drive");

const MAX_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB for the test
const CHUNK_BYTES = 8 * 1024 * 1024;        // multiple of 256 KiB
const MIME_RE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i;

function cleanName(value) {
  const base = String(value || "").normalize("NFC").replace(/[^\p{L}\p{N} ._()-]/gu, "_").replace(/\s+/g, " ").trim().slice(0, 100);
  return base || "file";
}

function createDrivePocHandler({
  env = process.env,
  getSite = () => getSiteConfig(env),
  getConfig = () => auth.getAdminConfig(env),
  getDrive = () => drive.createDriveClient(drive.getDriveConfig(env)),
  now = () => Date.now(),
} = {}) {
  let client = null;
  return async function drivePoc(req, res) {
    if (env.DRIVE_POC_ENABLED !== "1") return sendError(res, 404, "NOT_FOUND", "Not found.");
    if (!allowMethods(req, res, ["POST"])) return;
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
    const denied = auth.checkWrite(req, session, config, site.allowedOrigins);
    if (denied) return sendError(res, denied.status, denied.code, denied.message);

    let body;
    try {
      body = await readJsonBody(req, { maxBytes: 8 * 1024 });
    } catch (error) {
      if (error instanceof BodyError) return sendError(res, error.status, error.code, error.message);
      return sendError(res, 400, "INVALID_JSON", "Invalid JSON body.");
    }

    try {
      client = client || getDrive();
    } catch (error) {
      log("warn", "drive_not_configured", { message: error && error.message });
      return sendError(res, 503, "DRIVE_NOT_CONFIGURED", "Google Drive is not configured on this deployment.",
        { detail: error instanceof drive.DriveConfigError ? error.message : undefined });
    }

    try {
      if (body.action === "start") {
        const size = typeof body.size === "number" ? body.size : NaN;
        if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_BYTES) return sendError(res, 400, "INVALID_INPUT", "File size not accepted (max. 5 GiB).");
        const mimeType = typeof body.mimeType === "string" && MIME_RE.test(body.mimeType) ? body.mimeType : "application/octet-stream";
        const stamp = new Date(now()).toISOString().slice(0, 19).replace(/[:T]/g, "-");
        const name = `POC ${stamp} ${cleanName(body.name)}`;
        const uploadUrl = await client.createUploadSession({
          name, size, mimeType, origin: req.headers.origin, appProperties: { mrkll_poc: "1", staff: session.name.slice(0, 40) },
        });
        log("info", "drive_poc_session", { staff: session.name, size });
        return sendJson(res, 200, { uploadUrl, chunkBytes: CHUNK_BYTES, name });
      }
      if (body.action === "offset") {
        const size = typeof body.size === "number" ? body.size : NaN;
        if (!drive.isSessionUrl(body.uploadUrl) || !Number.isSafeInteger(size) || size <= 0) {
          return sendError(res, 400, "INVALID_INPUT", "Unknown upload.");
        }
        const r = await client.sessionOffset(body.uploadUrl, size);
        return sendJson(res, 200, r);
      }
      if (body.action === "verify") {
        const size = typeof body.size === "number" ? body.size : NaN;
        const md5 = String(body.md5 || "").toLowerCase();
        if (typeof body.fileId !== "string" || !Number.isSafeInteger(size) || !/^[0-9a-f]{32}$/.test(md5)) {
          return sendError(res, 400, "INVALID_INPUT", "Unknown file.");
        }
        const f = await client.getFile(body.fileId);
        const cfgFolder = client.folderId;
        const result = {
          file: { id: f.id, name: f.name, size: Number(f.size), md5: f.md5Checksum },
          checks: {
            size: Number(f.size) === size,
            md5: String(f.md5Checksum || "").toLowerCase() === md5,
            ownedByMe: f.ownedByMe === true,
            inFolder: Array.isArray(f.parents) && f.parents.includes(cfgFolder),
            notTrashed: f.trashed === false,
          },
        };
        log("info", "drive_poc_verify", { staff: session.name, fileId: f.id, ...result.checks });
        return sendJson(res, 200, result);
      }
      return sendError(res, 400, "INVALID_INPUT", "Unknown action.");
    } catch (error) {
      if (error instanceof drive.DriveError) {
        log("warn", "drive_poc_error", { status: error.status, reason: error.reason });
        return sendError(res, 502, "DRIVE_ERROR", "Google Drive refused the request.", { reason: error.reason, googleStatus: error.status });
      }
      log("error", "drive_poc_failed", { message: error && error.message });
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Google Drive could not be reached.");
    }
  };
}

module.exports = createDrivePocHandler();
module.exports.createDrivePocHandler = createDrivePocHandler;
module.exports.cleanName = cleanName;
