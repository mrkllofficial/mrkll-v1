"use strict";

// In-memory stand-in for the server-side Google Drive client
// (api/_lib/google-drive.js). SIMULATED: tests using it prove our logic,
// never that Google accepts it. receive() plays the part of Google
// receiving bytes on a resumable session (used by the e2e browser route).

const crypto = require("crypto");
const { DriveError } = require("../../api/_lib/google-drive");

function createFakeDrive({ folderId = "ROOTFOLDER_test_000001" } = {}) {
  const state = { folders: new Map(), sessions: new Map(), files: new Map(), trashed: [], calls: [] };
  let n = 0;
  const id = (prefix) => `${prefix}${++n}_${crypto.randomBytes(6).toString("hex")}`;

  function fileOf(s) {
    const fileId = id("FILE");
    const md5 = crypto.createHash("md5").update(s.stored).digest("hex");
    state.files.set(fileId, {
      id: fileId, name: s.name, size: String(s.stored.length), md5Checksum: md5, ownedByMe: true, trashed: false,
      parents: [s.parentId], mimeType: s.mimeType, appProperties: s.appProperties,
    });
    s.fileId = fileId;
    return state.files.get(fileId);
  }

  return {
    state,
    folderId,
    async createFolder(name, appProperties) {
      state.calls.push(["createFolder", name]);
      const fid = id("FOLDER");
      state.folders.set(fid, { name, appProperties });
      return fid;
    },
    async createUploadSession({ name, size, mimeType, origin, parentId, appProperties }) {
      state.calls.push(["createUploadSession", name, size, origin]);
      const url = `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=${id("UPLOAD")}`;
      state.sessions.set(url, { name, size, mimeType, origin, parentId, appProperties, stored: Buffer.alloc(0), fileId: null });
      return url;
    },
    // Test helper: Google receives bytes at the end of what it has. Returns
    // the Drive file when complete, else null.
    receive(url, bytes) {
      const s = state.sessions.get(url);
      if (!s) throw new Error("unknown session");
      s.stored = Buffer.concat([s.stored, Buffer.from(bytes)]);
      if (s.stored.length >= s.size && !s.fileId) return fileOf(s);
      return s.fileId ? state.files.get(s.fileId) : null;
    },
    stored(url) {
      const s = state.sessions.get(url);
      return s ? s.stored.length : 0;
    },
    async sessionOffset(url, size) {
      state.calls.push(["sessionOffset", url]);
      const s = state.sessions.get(url);
      if (!s) throw new DriveError("Upload session not available", 404, "notFound");
      return s.fileId ? { complete: true, offset: size } : { complete: false, offset: s.stored.length };
    },
    async getFile(fileId) {
      state.calls.push(["getFile", fileId]);
      const f = state.files.get(fileId);
      if (!f) throw new DriveError("Could not read the file", 404, "notFound");
      return { ...f };
    },
    async trashFile(fileId) {
      state.calls.push(["trashFile", fileId]);
      const f = state.files.get(fileId);
      if (f) f.trashed = true;
      state.trashed.push(fileId);
      return true;
    },
  };
}

module.exports = { createFakeDrive };
