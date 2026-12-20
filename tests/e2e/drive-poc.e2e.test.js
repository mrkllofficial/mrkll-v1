"use strict";

// Browser test (Chromium) of the Drive upload proof-of-concept page against
// a SIMULATED Google resumable endpoint (Playwright route, with CORS) and a
// fake server-side Drive client. It proves the page logic — direct upload,
// deliberate interruption, resume from the stored offset, MD5, server
// verification, no credentials towards Google — NOT that Google accepts it.
// The real test is docs/drive-poc-checklist.md.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const auth = require("../../api/_lib/admin-auth");
const { startTestServer } = require("../helpers/test-server");

let chromium = null;
try {
  ({ chromium } = require("playwright"));
} catch {
  chromium = null;
}

const PASSWORD = "e2e drive password";
const SESSION = "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=E2E_session_1234567890";
const FOLDER = "FOLDER_e2e_1234567890";

test("Drive upload PoC page in a real browser (simulated Google)", { skip: !chromium && "playwright not installed" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrkll-poc-"));
  const size = 20 * 1048576 + 12345;                      // last chunk not a 256 KiB multiple
  const data = crypto.randomBytes(size);
  const md5 = crypto.createHash("md5").update(data).digest("hex");
  const filePath = path.join(dir, "poc-test.bin");
  fs.writeFileSync(filePath, data);

  // Simulated Google session state, shared by the browser route and the fake server-side client.
  const google = { stored: Buffer.alloc(0), exposeRange: true, requests: [] };
  const reset = (exposeRange) => Object.assign(google, { stored: Buffer.alloc(0), exposeRange, requests: [] });
  const fileInfo = () => ({ id: "fileE2E_1234567890", name: "POC poc-test.bin", size: String(google.stored.length),
    md5Checksum: crypto.createHash("md5").update(google.stored).digest("hex") });

  const fakeDrive = {
    folderId: FOLDER,
    calls: [],
    async createUploadSession(o) { this.calls.push(["start", o]); return SESSION; },
    async sessionOffset(url, n) {
      this.calls.push(["offset", url, n]);
      return google.stored.length === n ? { complete: true, offset: n } : { complete: false, offset: google.stored.length };
    },
    async getFile(id) { this.calls.push(["get", id]); return { ...fileInfo(), ownedByMe: true, trashed: false, parents: [FOLDER] }; },
  };

  const admin = { passwordHash: await auth.hashPassword(PASSWORD, { N: 16384 }), secret: "drive-e2e-".repeat(4) };
  const server = await startTestServer({ repository: null, admin, drive: fakeDrive });
  const off = await startTestServer({ repository: null, admin });
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await server.close();
    await off.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function googleRoute(route) {
    const req = route.request();
    const origin = req.headers().origin;
    const cors = { "access-control-allow-origin": origin || "*" };
    if (google.exposeRange) cors["access-control-expose-headers"] = "Range";
    if (req.method() === "OPTIONS") {
      return route.fulfill({ status: 204, headers: { ...cors, "access-control-allow-methods": "PUT", "access-control-allow-headers": "content-range, content-type" } });
    }
    google.requests.push({ headers: req.headers(), method: req.method(), url: req.url() });
    const cr = req.headers()["content-range"];
    const range = google.stored.length ? { range: `bytes=0-${google.stored.length - 1}` } : {};
    const done = () => route.fulfill({ status: 200, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify(fileInfo()) });
    if (/^bytes \*\//.test(cr)) {
      if (google.stored.length === size) return done();
      return route.fulfill({ status: 308, headers: { ...cors, ...range } });
    }
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr);
    if (!m || +m[1] !== google.stored.length) return route.fulfill({ status: 400, headers: cors });
    google.stored = Buffer.concat([google.stored, req.postDataBuffer()]);
    if (google.stored.length === size) return done();
    return route.fulfill({ status: 308, headers: { ...cors, range: `bytes=0-${google.stored.length - 1}` } });
  }

  let ip = 0;
  async function open(base = server.base) {
    ip += 1;
    const url = base.replace("127.0.0.1", "localhost");
    const context = await browser.newContext({ extraHTTPHeaders: { "x-real-ip": `198.19.2.${ip}` } });
    const page = await context.newPage();
    page.errors = [];
    page.on("pageerror", (e) => page.errors.push(e.message));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) page.errors.push(m.text()); });
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    await page.route(/^https:\/\/www\.googleapis\.com\/upload\//, googleRoute);
    page.base = url;
    return page;
  }
  async function signedIn(base) {
    const page = await open(base);
    await page.goto(`${page.base}/studio-admin.html`);
    await page.waitForSelector("#adminLogin:not([hidden])");
    await page.fill("#al-username", "admin");
    await page.fill("#al-password", PASSWORD);
    await page.click("#adminLoginForm button[type=submit]");
    await page.waitForSelector("#adminApp:not([hidden])");
    await page.goto(`${page.base}/studio-upload-test.html`);
    return page;
  }

  await t.test("private page: noindex, no-store, CSP allows only Google's upload host in addition", async () => {
    const page = await open();
    const res = await page.request.get(`${server.base}/studio-upload-test.html`);
    const h = res.headers();
    assert.equal(h["x-robots-tag"], "noindex, nofollow");
    assert.equal(h["cache-control"], "no-store");
    assert.match(h["content-security-policy"], /connect-src 'self' https:\/\/www\.googleapis\.com;/);
    const other = (await page.request.get(`${server.base}/studio-admin.html`)).headers()["content-security-policy"];
    assert.match(other, /connect-src 'self';/, "other pages keep connect-src 'self'");
    await page.goto(`${page.base}/studio-upload-test.html`);
    await page.waitForSelector("#pocSignIn:not([hidden])");
    assert.equal(await page.isVisible("#pocApp"), false);
    const api = await page.request.post(`${server.base}/api/admin/drive-poc`, { data: { action: "start", size: 1 } });
    assert.equal(api.status(), 401);
    const disabled = await page.request.post(`${off.base}/api/admin/drive-poc`, { data: { action: "start", size: 1 } });
    assert.equal(disabled.status(), 404, "endpoint hidden unless DRIVE_POC_ENABLED=1");
    await page.context().close();
  });

  for (const exposeRange of [true, false]) {
    await t.test(`upload, deliberate interruption, resume and verify (Range header ${exposeRange ? "readable" : "hidden by CORS"})`, async () => {
      reset(exposeRange);
      fakeDrive.calls.length = 0;
      const page = await signedIn();
      await page.waitForSelector("#pocApp:not([hidden])");
      await page.setInputFiles("#pocFile", filePath);
      await page.click("#pocStart");
      await page.waitForFunction(() => /Paused\. Google has \d+ bytes/.test(document.getElementById("pocLog").textContent));
      const pausedAt = google.stored.length;
      assert.ok(pausedAt > 0 && pausedAt < size, "interrupted mid-way");
      assert.equal(pausedAt % (256 * 1024), 0);
      await page.waitForFunction(() => /All checks passed|failed/.test(document.getElementById("pocStatus").textContent), null, { timeout: 30000 });
      assert.equal(await page.textContent("#pocStatus"), "All checks passed.");

      assert.ok(google.stored.equals(data), "Google received exactly the file bytes");
      const log = await page.textContent("#pocLog");
      assert.match(log, new RegExp(`Resumed: Google confirms ${pausedAt} bytes stored; continuing from byte ${pausedAt}`));
      const ranges = google.requests.map((r) => r.headers["content-range"]);
      assert.ok(ranges.includes(`bytes */${size}`), "asked Google for the offset before resuming");
      assert.ok(ranges.some((r) => r.startsWith(`bytes ${pausedAt}-`)), "continued from the stored offset, not from zero");
      assert.ok(!ranges.includes(`bytes 0-${8 * 1048576 - 1}/${size}`) || ranges.filter((r) => r.startsWith("bytes 0-")).length === 1, "first chunk never re-sent");
      if (exposeRange) {
        assert.match(log, /Browser can read Google's Range header/);
      } else {
        assert.match(log, /cannot read Google's Range header/);
        assert.ok(fakeDrive.calls.some((c) => c[0] === "offset"), "server fallback used for the offset");
      }

      const checks = await page.textContent("#pocChecks");
      assert.match(checks, new RegExp(`MD5OK ${md5}`));
      assert.match(checks, new RegExp(`SizeOK ${size} bytes`));
      assert.match(checks, /Interrupted and resumedyes/);

      for (const r of google.requests) {
        assert.equal(r.headers.authorization, undefined, "no Authorization header towards Google");
        assert.equal(r.headers.cookie, undefined, "no cookies towards Google");
        assert.equal(r.url, SESSION, "only the session URL created by the server");
      }
      const start = fakeDrive.calls.find((c) => c[0] === "start")[1];
      assert.equal(start.size, size);
      assert.equal(start.origin, page.base, "server passes the site Origin to Google");
      const html = await page.content();
      assert.doesNotMatch(html, /ya29|refresh_token|client_secret/);
      assert.deepEqual(page.errors, []);
      await page.context().close();
    });
  }
});
