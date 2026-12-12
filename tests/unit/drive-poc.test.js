"use strict";

// Phase 5.2 proof-of-concept code, WITHOUT Google: MD5, the resumable
// protocol against a simulated session, the Drive client against a fake
// fetch, and the staff endpoint. Passing these tests says nothing about
// Google itself — that needs the real test described in
// docs/drive-poc-checklist.md.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const core = require("../../js/drive-upload-core");
const drive = require("../../api/_lib/google-drive");
const auth = require("../../api/_lib/admin-auth");
const { createDrivePocHandler, cleanName } = require("../../api/admin/drive-poc");
const { invoke, SITE } = require("../helpers/http");

const SESSION = "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=ABCdef1234567890_-";

// ---------------- MD5 ----------------

test("MD5 matches Node's crypto for any size and any slicing", () => {
  for (const n of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 262144, 1048583]) {
    const data = crypto.randomBytes(n);
    const m = new core.Md5();
    for (let p = 0; p < n;) {
      const k = Math.min(n - p, 1 + ((p * 7919) % 70000));
      m.update(data.subarray(p, p + k));
      p += k;
    }
    assert.equal(m.hex(), crypto.createHash("md5").update(data).digest("hex"), `size ${n}`);
  }
  assert.equal(new core.Md5().update(Buffer.from("The quick brown fox jumps over the lazy dog")).hex(), "9e107d9d372bb6826bd81d3542a419d6");
});

// ---------------- resumable protocol (simulated Google session) ----------------

function fakeSession(size, { maxStorePerChunk = Infinity, failAt = new Set(), hideRange = false } = {}) {
  const s = { stored: Buffer.alloc(0), size, calls: [], md5: null };
  s.send = async (method, url, headers, body, signal) => {
    s.calls.push(headers["Content-Range"]);
    if (signal && signal.aborted) return { status: 0 };
    const cr = headers["Content-Range"];
    const range = () => (hideRange ? null : s.stored.length ? `bytes=0-${s.stored.length - 1}` : undefined);
    if (/^bytes \*\//.test(cr)) {
      if (s.stored.length === size) return { status: 200, json: { id: "file123", size: String(size), md5Checksum: s.md5 } };
      return { status: 308, range: range() };
    }
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr);
    const start = +m[1], end = +m[2] + 1;
    if (failAt.has(s.calls.length)) return { status: 0 };       // network drop, nothing stored
    assert.equal(start, s.stored.length, "client continues exactly where the session is");
    const buf = Buffer.from(body);
    const keep = buf.subarray(0, Math.min(buf.length, maxStorePerChunk));
    s.stored = Buffer.concat([s.stored, keep]);
    if (s.stored.length === size) {
      s.md5 = crypto.createHash("md5").update(s.stored).digest("hex");
      return { status: 200, json: { id: "file123", size: String(size), md5Checksum: s.md5 } };
    }
    void end;
    return { status: 308, range: range() };
  };
  return s;
}

function readerOf(data) {
  return (a, b) => Promise.resolve(data.subarray(a, b));
}

test("upload in 256 KiB multiples completes with identical bytes", async () => {
  const data = crypto.randomBytes(3 * 1048576 + 12345);
  const s = fakeSession(data.length);
  const r = await core.uploadResumable({ url: SESSION, size: data.length, read: readerOf(data), send: s.send, chunkBytes: 4 * core.QUANTUM });
  assert.equal(r.status, "done");
  assert.equal(r.file.md5Checksum, crypto.createHash("md5").update(data).digest("hex"));
  assert.ok(s.calls.every((c) => { const m = /^bytes (\d+)-/.exec(c); return !m || +m[1] % core.QUANTUM === 0; }), "chunks start on 256 KiB boundaries");
  await assert.rejects(core.uploadResumable({ url: SESSION, size: 10, read: readerOf(data), send: s.send, chunkBytes: 1000 }), /256 KiB/);
  await assert.rejects(core.uploadResumable({ url: SESSION, size: 0, read: readerOf(data), send: s.send }), /Empty/);
});

test("when Google stores less than sent, the next chunk starts at Google's offset", async () => {
  const data = crypto.randomBytes(2 * 1048576);
  const s = fakeSession(data.length, { maxStorePerChunk: 3 * core.QUANTUM });
  const events = [];
  const r = await core.uploadResumable({ url: SESSION, size: data.length, read: readerOf(data), send: s.send,
    chunkBytes: 4 * core.QUANTUM, onProgress: (p) => events.push(p.event) });
  assert.equal(r.status, "done");
  assert.ok(events.includes("partial"));
  assert.equal(r.file.md5Checksum, crypto.createHash("md5").update(data).digest("hex"));
});

test("deliberate interruption, then resume from the offset the session reports", async () => {
  const data = crypto.randomBytes(5 * 1048576);
  const s = fakeSession(data.length);
  const signal = { aborted: false };
  const first = await core.uploadResumable({ url: SESSION, size: data.length, read: readerOf(data), send: s.send,
    chunkBytes: 4 * core.QUANTUM, signal, onProgress: (p) => { if (p.offset >= 2 * 1048576) signal.aborted = true; } });
  assert.equal(first.status, "paused");
  assert.equal(first.offset, s.stored.length);
  const before = s.stored.length;
  const second = await core.uploadResumable({ url: SESSION, size: data.length, read: readerOf(data), send: s.send,
    chunkBytes: 4 * core.QUANTUM, resume: true });
  assert.equal(second.status, "done");
  assert.ok(s.calls.includes(`bytes */${data.length}`), "status query before resuming");
  assert.ok(s.calls.some((c) => c.startsWith(`bytes ${before}-`)), "resumed at the stored offset, not from zero");
  assert.equal(second.file.md5Checksum, crypto.createHash("md5").update(data).digest("hex"));
});

test("network drops are retried after asking the session where it is", async () => {
  const data = crypto.randomBytes(2 * 1048576);
  const s = fakeSession(data.length, { failAt: new Set([3]) });
  const r = await core.uploadResumable({ url: SESSION, size: data.length, read: readerOf(data), send: s.send, chunkBytes: 2 * core.QUANTUM });
  assert.equal(r.status, "done");
  assert.equal(r.file.md5Checksum, crypto.createHash("md5").update(data).digest("hex"));
});

test("if the browser cannot read the Range header, the server fallback gives the offset", async () => {
  const data = crypto.randomBytes(1048576 + 7);
  const s = fakeSession(data.length, { hideRange: true });
  let asked = 0;
  const r = await core.uploadResumable({ url: SESSION, size: data.length, read: readerOf(data), send: s.send, chunkBytes: core.QUANTUM,
    offset: async () => { asked += 1; return s.stored.length; } });
  assert.equal(r.status, "done");
  assert.ok(asked > 0);
});

test("an expired session stops with a clear error", async () => {
  const send = async () => ({ status: 404 });
  await assert.rejects(core.uploadResumable({ url: SESSION, size: 10, read: async () => Buffer.alloc(10), send }), /expired/);
});

test("storedBytes reads Google's Range header", () => {
  assert.equal(core.storedBytes("bytes=0-262143"), 262144);
  assert.equal(core.storedBytes(undefined), 0);
  assert.equal(core.storedBytes("bytes=5-10"), 0);
});

// ---------------- Drive client (fake fetch, no network) ----------------

const CFG = { clientId: "123-abc.apps.googleusercontent.com", clientSecret: "client-secret-value", refreshToken: "1//refresh-token-value", folderId: "FOLDER_id_1234567890" };

function fakeFetch(routes) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url, init });
    for (const [re, fn] of routes) if (re.test(url)) return fn(url, init);
    throw new Error(`unexpected ${url}`);
  };
  f.calls = calls;
  return f;
}
const json = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300, status, json: async () => body, headers: { get: (k) => headers[k.toLowerCase()] ?? null },
});

test("config: all four variables required; only names are reported", () => {
  assert.throws(() => drive.getDriveConfig({}), /Missing: GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, GOOGLE_DRIVE_REFRESH_TOKEN, GOOGLE_DRIVE_FOLDER_ID/);
  assert.throws(() => drive.getDriveConfig({ GOOGLE_OAUTH_CLIENT_ID: "x", GOOGLE_OAUTH_CLIENT_SECRET: "s", GOOGLE_DRIVE_REFRESH_TOKEN: "r", GOOGLE_DRIVE_FOLDER_ID: "FOLDER_id_1234567890" }), /CLIENT_ID has an unexpected format/);
  try {
    drive.getDriveConfig({ GOOGLE_OAUTH_CLIENT_SECRET: "super-secret" });
  } catch (e) {
    assert.doesNotMatch(e.message, /super-secret/);
  }
});

test("token refresh: drive.file refresh token exchanged server side, cached until expiry", async () => {
  let t = 1_000_000;
  const f = fakeFetch([[/oauth2\.googleapis\.com\/token/, () => json(200, { access_token: "ya29.access", expires_in: 3599 })]]);
  const c = drive.createDriveClient(CFG, { fetchImpl: f, now: () => t });
  assert.equal(await c.accessToken(), "ya29.access");
  assert.equal(await c.accessToken(), "ya29.access");
  assert.equal(f.calls.length, 1, "cached");
  const body = new URLSearchParams(f.calls[0].init.body);
  assert.equal(body.get("grant_type"), "refresh_token");
  assert.equal(body.get("refresh_token"), CFG.refreshToken);
  t += 3600 * 1000;
  await c.accessToken();
  assert.equal(f.calls.length, 2, "refreshed after expiry");
});

test("upload session: Origin and size sent to Google, file goes to the test folder, only the session URL comes back", async () => {
  const f = fakeFetch([
    [/oauth2/, () => json(200, { access_token: "ya29.access", expires_in: 3599 })],
    [/upload\/drive\/v3\/files\?uploadType=resumable/, () => json(200, {}, { location: SESSION })],
  ]);
  const c = drive.createDriveClient(CFG, { fetchImpl: f });
  const url = await c.createUploadSession({ name: "POC test.bin", size: 2147483648, mimeType: "application/octet-stream", origin: SITE, appProperties: { mrkll_poc: "1" } });
  assert.equal(url, SESSION);
  const call = f.calls[1];
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.headers.Authorization, "Bearer ya29.access");
  assert.equal(call.init.headers.Origin, SITE);
  assert.equal(call.init.headers["X-Upload-Content-Length"], "2147483648");
  assert.deepEqual(JSON.parse(call.init.body), { name: "POC test.bin", parents: [CFG.folderId], appProperties: { mrkll_poc: "1" } });
  assert.match(call.url, /fields=id,name,size,md5Checksum/);
});

test("Google errors become short reasons, never secrets", async () => {
  const f = fakeFetch([[/oauth2/, () => json(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." })]]);
  const c = drive.createDriveClient(CFG, { fetchImpl: f });
  await assert.rejects(c.accessToken(), (e) => e instanceof drive.DriveError && e.reason === "invalid_grant" && !/refresh-token-value|client-secret-value/.test(e.message));
  const g = fakeFetch([
    [/oauth2/, () => json(200, { access_token: "a", expires_in: 3599 })],
    [/upload/, () => json(403, { error: { errors: [{ reason: "storageQuotaExceeded" }] } })],
  ]);
  await assert.rejects(drive.createDriveClient(CFG, { fetchImpl: g }).createUploadSession({ name: "x", size: 1, mimeType: "a/b" }),
    (e) => e.reason === "storageQuotaExceeded" && e.status === 403);
  const h = fakeFetch([
    [/oauth2/, () => json(200, { access_token: "a", expires_in: 3599 })],
    [/upload/, () => json(200, {}, { location: "https://evil.example/upload" })],
  ]);
  await assert.rejects(drive.createDriveClient(CFG, { fetchImpl: h }).createUploadSession({ name: "x", size: 1, mimeType: "a/b" }), /Unexpected upload session/);
});

test("only Google Drive session URLs are accepted (no server-side requests elsewhere)", () => {
  assert.equal(drive.isSessionUrl(SESSION), true);
  for (const bad of [
    "http://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=ABCdef1234567890",
    "https://www.googleapis.com.evil.example/upload/drive/v3/files?uploadType=resumable&upload_id=ABCdef1234567890",
    "https://www.googleapis.com:8443/upload/drive/v3/files?uploadType=resumable&upload_id=ABCdef1234567890",
    "https://www.googleapis.com/drive/v3/files?uploadType=resumable&upload_id=ABCdef1234567890",
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=media&upload_id=ABCdef1234567890",
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable",
    "https://user@www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=ABC/../x",
    "http://169.254.169.254/latest/meta-data", 42, null, "x".repeat(5000),
  ]) assert.equal(drive.isSessionUrl(bad), false, String(bad).slice(0, 80));
});

test("session offset query reads Google's Range header", async () => {
  const f = fakeFetch([[/upload_id/, (u, init) => {
    assert.equal(init.headers["Content-Range"], "bytes */100");
    assert.equal(init.headers.Authorization, undefined, "the session URL needs no token");
    return json(308, null, { range: "bytes=0-41" });
  }]]);
  assert.deepEqual(await drive.createDriveClient(CFG, { fetchImpl: f }).sessionOffset(SESSION, 100), { complete: false, offset: 42 });
});

// ---------------- /api/admin/drive-poc ----------------

const PASSWORD = "poc staff password";
let ENV;
test.before(async () => {
  ENV = { ADMIN_PASSWORD_HASH: await auth.hashPassword(PASSWORD, { N: 16384 }), ADMIN_SESSION_SECRET: "p".repeat(40), DRIVE_POC_ENABLED: "1" };
});
const cookieFor = () => {
  const cfg = auth.getAdminConfig(ENV);
  return `__Host-mrkll_admin=${auth.createSessionToken("Carlo", cfg)}`;
};
function fakeDrive() {
  const calls = [];
  return {
    calls,
    folderId: CFG.folderId,
    async createUploadSession(o) { calls.push(["start", o]); return SESSION; },
    async sessionOffset(url, size) { calls.push(["offset", url, size]); return { complete: false, offset: 524288 }; },
    async getFile(id) {
      calls.push(["get", id]);
      return { id, name: "POC x", size: "2147483648", md5Checksum: "0123456789abcdef0123456789abcdef", ownedByMe: true, trashed: false, parents: [CFG.folderId] };
    },
  };
}
const site = () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) });
const handler = (d, env = ENV) => createDrivePocHandler({ env, getSite: site, getDrive: () => d });
const post = (h, body, { cookie = cookieFor(), origin = SITE } = {}) =>
  invoke(h, { method: "POST", headers: { "content-type": "application/json", origin, cookie }, body });

test("PoC endpoint: hidden unless enabled, staff session and site origin required", async () => {
  const d = fakeDrive();
  assert.equal((await post(handler(d, { ...ENV, DRIVE_POC_ENABLED: "" }), { action: "start", size: 1 })).status, 404);
  assert.equal((await post(handler(d), { action: "start", size: 1 }, { cookie: "" })).status, 401);
  assert.equal((await post(handler(d), { action: "start", size: 1 }, { origin: "https://evil.example" })).status, 403);
  assert.equal(d.calls.length, 0);
});

test("PoC endpoint: start returns only the session URL; the browser never gets a token", async () => {
  const d = fakeDrive();
  const r = await post(handler(d), { action: "start", name: "../../etc/passwd <b>.bin", size: 2147483648, mimeType: "application/octet-stream" });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.json).sort(), ["chunkBytes", "name", "uploadUrl"]);
  assert.equal(r.json.uploadUrl, SESSION);
  assert.equal(r.json.chunkBytes % (256 * 1024), 0);
  assert.doesNotMatch(r.body, /ya29|refresh|secret|Bearer/i);
  const o = d.calls[0][1];
  assert.equal(o.origin, SITE, "Origin forwarded for CORS");
  assert.match(o.name, /^POC \d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2} \.\._\.\._etc_passwd _b_\.bin$/);
  for (const size of [0, -1, 1.5, 6 * 1024 ** 3, "2"]) {
    assert.equal((await post(handler(d), { action: "start", size })).status, 400, String(size));
  }
  assert.equal(cleanName(""), "file");
});

test("PoC endpoint: offset only for Google session URLs; verify compares size, MD5, owner and folder", async () => {
  const d = fakeDrive();
  assert.equal((await post(handler(d), { action: "offset", uploadUrl: "http://169.254.169.254/", size: 10 })).status, 400);
  const o = await post(handler(d), { action: "offset", uploadUrl: SESSION, size: 2147483648 });
  assert.deepEqual(o.json, { complete: false, offset: 524288 });
  const v = await post(handler(d), { action: "verify", fileId: "fileId_1234567890", size: 2147483648, md5: "0123456789ABCDEF0123456789ABCDEF" });
  assert.equal(v.status, 200);
  assert.deepEqual(v.json.checks, { size: true, md5: true, ownedByMe: true, inFolder: true, notTrashed: true });
  const w = await post(handler(d), { action: "verify", fileId: "fileId_1234567890", size: 2147483647, md5: "ffffffffffffffffffffffffffffffff" });
  assert.deepEqual([w.json.checks.size, w.json.checks.md5], [false, false]);
});

test("PoC endpoint: Google refusals are reported with a reason, never with secrets", async () => {
  const lines = [];
  const orig = console.log;
  console.log = (l) => lines.push(String(l));
  try {
    const d = fakeDrive();
    d.createUploadSession = async () => { throw new drive.DriveError("Could not start the upload", 403, "storageQuotaExceeded"); };
    const r = await post(handler(d), { action: "start", name: "a", size: 10 });
    assert.equal(r.status, 502);
    assert.deepEqual([r.json.error.code, r.json.error.reason, r.json.error.googleStatus], ["DRIVE_ERROR", "storageQuotaExceeded", 403]);
    const unconfigured = createDrivePocHandler({ env: ENV, getSite: site, getDrive: () => drive.createDriveClient(drive.getDriveConfig({})) });
    const u = await post(unconfigured, { action: "start", name: "a", size: 10 });
    assert.equal(u.status, 503);
    assert.equal(u.json.error.code, "DRIVE_NOT_CONFIGURED");
    assert.ok(!lines.join("\n").includes(SESSION), "session URL never logged");
  } finally {
    console.log = orig;
  }
});
