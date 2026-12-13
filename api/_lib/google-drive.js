"use strict";

// Google Drive access for the Phase 5.2 proof of concept (server side only).
//
// * OAuth 2.0 with the MRKLL Google account, scope drive.file only (the app
//   sees only the files and folder it created itself). The refresh token is
//   minted once, locally, with scripts/google-auth.js and stored by Carlo in
//   Vercel (Sensitive). Access tokens live in memory, never leave the server.
// * The browser receives only a resumable *session URL*: it allows sending
//   the bytes of that one file to that one place, nothing else (no listing,
//   no reading, no deleting), and expires after about a week.
// * Nothing here logs a token, a client secret or a session URL.
//
// Env: GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET,
//      GOOGLE_DRIVE_REFRESH_TOKEN, GOOGLE_DRIVE_FOLDER_ID

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files";
const FILES_URL = "https://www.googleapis.com/drive/v3/files";
const FOLDER_ID_RE = /^[A-Za-z0-9_-]{10,100}$/;
const FILE_ID_RE = /^[A-Za-z0-9_-]{10,100}$/;

class DriveError extends Error {
  constructor(message, status, reason) {
    super(message);
    this.name = "DriveError";
    this.status = status;
    this.reason = reason;
  }
}

class DriveConfigError extends Error {}

function getDriveConfig(env = process.env) {
  const cfg = {
    clientId: String(env.GOOGLE_OAUTH_CLIENT_ID || "").trim(),
    clientSecret: String(env.GOOGLE_OAUTH_CLIENT_SECRET || "").trim(),
    refreshToken: String(env.GOOGLE_DRIVE_REFRESH_TOKEN || "").trim(),
    folderId: String(env.GOOGLE_DRIVE_FOLDER_ID || "").trim(),
  };
  const missing = Object.entries({
    GOOGLE_OAUTH_CLIENT_ID: cfg.clientId, GOOGLE_OAUTH_CLIENT_SECRET: cfg.clientSecret,
    GOOGLE_DRIVE_REFRESH_TOKEN: cfg.refreshToken, GOOGLE_DRIVE_FOLDER_ID: cfg.folderId,
  }).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw new DriveConfigError(`Missing: ${missing.join(", ")}`);
  if (!/\.apps\.googleusercontent\.com$/.test(cfg.clientId)) throw new DriveConfigError("GOOGLE_OAUTH_CLIENT_ID has an unexpected format");
  if (!FOLDER_ID_RE.test(cfg.folderId)) throw new DriveConfigError("GOOGLE_DRIVE_FOLDER_ID has an unexpected format");
  return cfg;
}

// Google error body → short, secret-free reason ("invalid_grant", "storageQuotaExceeded", …)
async function reasonOf(res) {
  try {
    const j = await res.json();
    if (j && typeof j.error === "string") return j.error;
    const e = j && j.error && Array.isArray(j.error.errors) && j.error.errors[0];
    return (e && e.reason) || (j && j.error && j.error.status) || `http_${res.status}`;
  } catch {
    return `http_${res.status}`;
  }
}

function createDriveClient(cfg, { fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  let cached = null; // { token, expiresAt }

  async function accessToken() {
    if (cached && cached.expiresAt - 60000 > now()) return cached.token;
    const res = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: cfg.clientId, client_secret: cfg.clientSecret,
        refresh_token: cfg.refreshToken, grant_type: "refresh_token",
      }).toString(),
    });
    if (!res.ok) throw new DriveError("Google token refresh failed", res.status, await reasonOf(res));
    const j = await res.json();
    if (!j || typeof j.access_token !== "string") throw new DriveError("Google token refresh failed", 502, "no_access_token");
    cached = { token: j.access_token, expiresAt: now() + Math.max(60, Number(j.expires_in) || 3600) * 1000 };
    return cached.token;
  }

  // Starts a resumable upload. `origin` is the site origin of the browser
  // that will send the bytes (Google uses it for CORS on the session URL).
  // parentId: a folder created by this app (drive.file); default: the root folder.
  async function createUploadSession({ name, size, mimeType, origin, appProperties = {}, parentId = cfg.folderId }) {
    if (!FOLDER_ID_RE.test(String(parentId))) throw new DriveError("Unknown folder", 400, "bad_folder_id");
    const token = await accessToken();
    const url = `${UPLOAD_URL}?uploadType=resumable&fields=id,name,size,md5Checksum,mimeType`;
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": mimeType,
        "X-Upload-Content-Length": String(size),
        ...(origin ? { Origin: origin } : {}),
      },
      body: JSON.stringify({ name, parents: [parentId], appProperties }),
    });
    if (!res.ok) throw new DriveError("Could not start the upload", res.status, await reasonOf(res));
    const location = res.headers.get("location");
    if (!isSessionUrl(location)) throw new DriveError("Unexpected upload session", 502, "bad_location");
    return location;
  }

  // Bytes stored so far in a session (status query, no token needed).
  // When the upload is complete Google answers 200/201 with the file it
  // created FOR THIS SESSION (fields chosen in createUploadSession): that id
  // is the only Drive id the API trusts when completing an upload.
  async function sessionOffset(sessionUrl, size) {
    if (!isSessionUrl(sessionUrl)) throw new DriveError("Not an upload session", 400, "bad_session");
    const res = await fetchImpl(sessionUrl, { method: "PUT", headers: { "Content-Range": `bytes */${size}`, "Content-Length": "0" } });
    if (res.status === 200 || res.status === 201) {
      let file = null;
      try {
        const j = await res.json();
        if (j && FILE_ID_RE.test(String(j.id))) file = { id: String(j.id), size: j.size, md5Checksum: j.md5Checksum };
      } catch (error) {
        file = null;
      }
      return { complete: true, offset: size, file };
    }
    if (res.status === 308) {
      const m = /^bytes=0-(\d+)$/.exec(String(res.headers.get("range") || ""));
      return { complete: false, offset: m ? Number(m[1]) + 1 : 0 };
    }
    throw new DriveError("Upload session not available", res.status, await reasonOf(res));
  }

  async function getFile(fileId) {
    if (!FILE_ID_RE.test(String(fileId))) throw new DriveError("Unknown file", 400, "bad_file_id");
    const token = await accessToken();
    const res = await fetchImpl(`${FILES_URL}/${encodeURIComponent(fileId)}?fields=id,name,size,md5Checksum,ownedByMe,trashed,parents,mimeType,appProperties`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new DriveError("Could not read the file", res.status, await reasonOf(res));
    return res.json();
  }

  // A sub-folder inside the root folder (one per order) or inside a folder
  // this app created (01_ORIGINALS, 02_DRUMS, …).
  async function createFolder(name, appProperties = {}, parentId = cfg.folderId) {
    if (!FOLDER_ID_RE.test(String(parentId))) throw new DriveError("Unknown folder", 400, "bad_folder_id");
    const token = await accessToken();
    const res = await fetchImpl(`${FILES_URL}?fields=id`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder", parents: [parentId], appProperties }),
    });
    if (!res.ok) throw new DriveError("Could not create the folder", res.status, await reasonOf(res));
    const j = await res.json();
    if (!j || !FOLDER_ID_RE.test(String(j.id))) throw new DriveError("Could not create the folder", 502, "bad_folder");
    return j.id;
  }

  // Moves a file to the Drive trash (recoverable for 30 days), never deletes.
  async function trashFile(fileId) {
    if (!FILE_ID_RE.test(String(fileId))) throw new DriveError("Unknown file", 400, "bad_file_id");
    const token = await accessToken();
    const res = await fetchImpl(`${FILES_URL}/${encodeURIComponent(fileId)}?fields=id,trashed`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify({ trashed: true }),
    });
    if (!res.ok) throw new DriveError("Could not remove the file", res.status, await reasonOf(res));
    return true;
  }

  // Server-side copy (no bytes through Vercel). The original is untouched.
  async function copyFile(fileId, { name, parentId, appProperties = {} }) {
    if (!FILE_ID_RE.test(String(fileId)) || !FOLDER_ID_RE.test(String(parentId))) throw new DriveError("Unknown file", 400, "bad_file_id");
    const token = await accessToken();
    const res = await fetchImpl(`${FILES_URL}/${encodeURIComponent(fileId)}/copy?fields=id,name,size,md5Checksum`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify({ name, parents: [parentId], appProperties }),
    });
    if (!res.ok) throw new DriveError("Could not copy the file", res.status, await reasonOf(res));
    const j = await res.json();
    if (!j || !FILE_ID_RE.test(String(j.id))) throw new DriveError("Could not copy the file", 502, "bad_copy");
    return j;
  }

  // Rename and/or move a file (copies only: originals are never changed).
  async function updateFile(fileId, { name, addParent, removeParent } = {}) {
    if (!FILE_ID_RE.test(String(fileId))) throw new DriveError("Unknown file", 400, "bad_file_id");
    const q = new URLSearchParams({ fields: "id,name,parents" });
    if (addParent) q.set("addParents", addParent);
    if (removeParent) q.set("removeParents", removeParent);
    const token = await accessToken();
    const res = await fetchImpl(`${FILES_URL}/${encodeURIComponent(fileId)}?${q}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify(name ? { name } : {}),
    });
    if (!res.ok) throw new DriveError("Could not update the file", res.status, await reasonOf(res));
    return res.json();
  }

  // First bytes of a file (header check). Returns a Buffer.
  async function readRange(fileId, start, end) {
    if (!FILE_ID_RE.test(String(fileId))) throw new DriveError("Unknown file", 400, "bad_file_id");
    const token = await accessToken();
    const res = await fetchImpl(`${FILES_URL}/${encodeURIComponent(fileId)}?alt=media`, {
      headers: { Authorization: `Bearer ${token}`, Range: `bytes=${start}-${end}` },
    });
    if (res.status !== 206 && res.status !== 200) throw new DriveError("Could not read the file", res.status, await reasonOf(res));
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.subarray(0, end - start + 1);
  }

  // { limit, usage } in bytes; limit null = no limit reported.
  async function storageQuota() {
    const token = await accessToken();
    const res = await fetchImpl("https://www.googleapis.com/drive/v3/about?fields=storageQuota", { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new DriveError("Could not read the storage quota", res.status, await reasonOf(res));
    const q = ((await res.json()) || {}).storageQuota || {};
    return { limit: q.limit == null ? null : Number(q.limit), usage: Number(q.usage || 0) };
  }

  // Small text file (customer notes). Creates it, or replaces its content.
  async function writeTextFile({ fileId = null, name, parentId, text, appProperties = {} }) {
    const token = await accessToken();
    const boundary = `mrkll${Date.now().toString(36)}`;
    const meta = fileId ? {} : { name, parents: [parentId], appProperties, mimeType: "text/plain" };
    const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`
      + `--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${text}\r\n--${boundary}--`;
    if (fileId && !FILE_ID_RE.test(String(fileId))) throw new DriveError("Unknown file", 400, "bad_file_id");
    if (!fileId && !FOLDER_ID_RE.test(String(parentId))) throw new DriveError("Unknown folder", 400, "bad_folder_id");
    const url = fileId ? `${UPLOAD_URL}/${encodeURIComponent(fileId)}?uploadType=multipart&fields=id` : `${UPLOAD_URL}?uploadType=multipart&fields=id`;
    const res = await fetchImpl(url, {
      method: fileId ? "PATCH" : "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
    });
    if (!res.ok) throw new DriveError("Could not write the file", res.status, await reasonOf(res));
    const j = await res.json();
    return j.id;
  }

  return {
    folderId: cfg.folderId, accessToken, createUploadSession, sessionOffset, getFile, createFolder, trashFile,
    copyFile, updateFile, readRange, storageQuota, writeTextFile,
  };
}

// Only Google Drive resumable session URLs (prevents the server from being
// used to call arbitrary addresses).
function isSessionUrl(value) {
  if (typeof value !== "string" || value.length > 4096) return false;
  let u;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  return u.protocol === "https:" && u.hostname === "www.googleapis.com" && u.port === ""
    && u.pathname === "/upload/drive/v3/files" && u.searchParams.get("uploadType") === "resumable"
    && /^[A-Za-z0-9_-]{10,}$/.test(u.searchParams.get("upload_id") || "");
}

// Root-folder settings only (for code that needs no Google call yet).
let cachedClient = null;
function getDrive() {
  if (!cachedClient) cachedClient = createDriveClient(getDriveConfig());
  return cachedClient;
}

module.exports = { getDrive, getDriveConfig, createDriveClient, isSessionUrl, DriveError, DriveConfigError, TOKEN_URL, UPLOAD_URL, FILES_URL };
