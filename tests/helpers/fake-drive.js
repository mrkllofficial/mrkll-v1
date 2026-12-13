"use strict";

// In-memory stand-in for the server-side Google Drive client
// (api/_lib/google-drive.js). SIMULATED: tests using it prove our logic,
// never that Google accepts it. receive() plays the part of Google
// receiving bytes on a resumable session (used by the e2e browser route).

const crypto = require("crypto");
const { DriveError } = require("../../api/_lib/google-drive");

function createFakeDrive({ folderId = "ROOTFOLDER_test_000001", quota = { limit: null, usage: 0 } } = {}) {
  const state = { folders: new Map(), sessions: new Map(), files: new Map(), trashed: [], calls: [], bytes: new Map(), quota, texts: new Map() };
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
    state.bytes.set(fileId, s.stored);
    return state.files.get(fileId);
  }

  return {
    state,
    folderId,
    async createFolder(name, appProperties, parentId = folderId) {
      state.calls.push(["createFolder", name]);
      const fid = id("FOLDER");
      state.folders.set(fid, { name, appProperties, parentId });
      return fid;
    },
    async copyFile(fileId, { name, parentId, appProperties }) {
      state.calls.push(["copyFile", fileId, name]);
      const f = state.files.get(fileId);
      if (!f) throw new DriveError("Could not copy the file", 404, "notFound");
      const cid = id("COPY");
      state.files.set(cid, { ...f, id: cid, name, parents: [parentId], appProperties: { ...appProperties }, copyOf: fileId });
      state.bytes.set(cid, state.bytes.get(fileId));
      return { id: cid, name, size: f.size, md5Checksum: f.md5Checksum };
    },
    async updateFile(fileId, { name, addParent, removeParent } = {}) {
      state.calls.push(["updateFile", fileId, name || null, addParent || null]);
      const f = state.files.get(fileId);
      if (!f) throw new DriveError("Could not update the file", 404, "notFound");
      if (f.copyOf === undefined) throw new Error("TEST: an original must never be changed");
      if (name) f.name = name;
      if (addParent) f.parents = f.parents.filter((p) => p !== removeParent).concat(addParent);
      return { id: fileId, name: f.name, parents: f.parents };
    },
    async readRange(fileId, start, end) {
      state.calls.push(["readRange", fileId, start, end]);
      const b = state.bytes.get(fileId);
      if (!b) throw new DriveError("Could not read the file", 404, "notFound");
      return Buffer.from(b.subarray(start, end + 1));
    },
    async storageQuota() {
      state.calls.push(["storageQuota"]);
      if (state.quota instanceof Error) throw state.quota;
      return { ...state.quota };
    },
    async writeTextFile({ fileId = null, name, parentId, text }) {
      state.calls.push(["writeTextFile", fileId ? "update" : "create", name || null]);
      const fid = fileId || id("TEXT");
      const prev = state.texts.get(fid) || {};
      state.texts.set(fid, { name: name || prev.name, parentId: parentId || prev.parentId, text });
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
      if (!s || s.expired) throw new DriveError("Upload session not available", 404, "notFound");
      if (!s.fileId) return { complete: false, offset: s.stored.length };
      const f = state.files.get(s.fileId);
      return { complete: true, offset: size, file: { id: f.id, size: f.size, md5Checksum: f.md5Checksum } };
    },
    // Test helper: Google forgets a session (about a week after it started).
    expire(url) {
      const s = state.sessions.get(url);
      if (s) s.expired = true;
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
      const txt = state.texts.get(fileId);
      if (txt) txt.trashed = true;
      state.trashed.push(fileId);
      return true;
    },
  };
}

module.exports = { createFakeDrive };
