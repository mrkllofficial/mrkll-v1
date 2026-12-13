"use strict";

// Browser test (Chromium) of the Mixing & Mastering purchase journey:
// product page → order review with VAT → (fake) Stripe Checkout → status
// page that waits for the SIGNED webhook → private upload page → uploads
// with a dropped connection, a page reload and a resume → confirmation.
// Real SQL (migration 6) and the real API handlers. SIMULATED: Stripe's
// hosted page and Google Drive (a Playwright route plays Google's resumable
// endpoint; a fake server-side client verifies). It proves our logic, NOT
// that Stripe or Google accept it — see docs/release-candidate-checklist.md.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createPool, createPgRepository } = require("../helpers/pg-repository");
const { startTestServer } = require("../helpers/test-server");
const { createFakeDrive } = require("../helpers/fake-drive");
const auth = require("../../api/_lib/admin-auth");

const DB_URL = process.env.TEST_DATABASE_URL;
let chromium = null;
try {
  ({ chromium } = require("playwright"));
} catch {
  chromium = null;
}

const LINK_SECRET = "e2e-order-link-secret-0123456789abcdef";
const md5 = (b) => crypto.createHash("md5").update(b).digest("hex");

test("Mixing & Mastering orders in a real browser", { skip: (!DB_URL && "TEST_DATABASE_URL not set") || (!chromium && "playwright not installed") }, async (t) => {
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const drive = createFakeDrive();
  const orders = { drive, linkSecret: LINK_SECRET };
  const PASSWORD = "e2e orders staff password";
  const admin = { passwordHash: await auth.hashPassword(PASSWORD, { N: 16384 }), secret: "orders-e2e-".repeat(4) };
  const server = await startTestServer({ repository: repo, orders, admin });
  const browser = await chromium.launch();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrkll-orders-"));
  const created = [];
  t.after(async () => {
    await browser.close();
    await server.close();
    const owner = new (require("pg").Pool)({ connectionString: DB_URL, max: 1 });
    if (created.length) await owner.query("delete from mix_orders where id = any($1::uuid[])", [created]);
    await owner.end();
    await pool.end();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const beat = crypto.randomBytes(3 * 1048576 + 777);
  const vocals = crypto.randomBytes(20 * 1048576 + 4321);      // three chunks, the last one short
  const beatPath = path.join(dir, "Beat.wav");
  const vocalsPath = path.join(dir, "Lead vocal.wav");
  fs.writeFileSync(beatPath, beat);
  fs.writeFileSync(vocalsPath, vocals);

  // Google's resumable endpoint, played by a route on top of the fake Drive.
  const google = { requests: [], blockFrom: null, failOnce: null };
  async function googleRoute(route) {
    const req = route.request();
    const cors = { "access-control-allow-origin": req.headers().origin || "*", "access-control-expose-headers": "Range" };
    if (req.method() === "OPTIONS") {
      return route.fulfill({ status: 204, headers: { ...cors, "access-control-allow-methods": "PUT", "access-control-allow-headers": "content-range, content-type" } });
    }
    const url = req.url();
    const cr = req.headers()["content-range"] || "";
    google.requests.push({ url, range: cr, headers: req.headers() });
    const session = drive.state.sessions.get(url);
    if (!session) return route.fulfill({ status: 404, headers: cors });
    const stored = drive.stored(url);
    const rangeHeader = stored ? { range: `bytes=0-${stored - 1}` } : {};
    const fileJson = (f) => route.fulfill({ status: 200, headers: { ...cors, "content-type": "application/json" },
      body: JSON.stringify({ kind: "drive#file", id: f.id, name: f.name, mimeType: f.mimeType }) });
    if (/^bytes \*\//.test(cr)) {
      if (session.fileId) return fileJson(drive.state.files.get(session.fileId));
      return route.fulfill({ status: 308, headers: { ...cors, ...rangeHeader } });
    }
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr);
    if (!m || Number(m[1]) !== stored) return route.fulfill({ status: 400, headers: cors });
    if (google.blockFrom !== null && Number(m[1]) >= google.blockFrom) return route.fulfill({ status: 503, headers: cors });
    if (google.failOnce !== null && Number(m[1]) === google.failOnce) {
      google.failOnce = null;
      return route.abort("connectionreset");
    }
    const file = drive.receive(url, req.postDataBuffer());
    if (file) return fileJson(file);
    return route.fulfill({ status: 308, headers: { ...cors, range: `bytes=0-${drive.stored(url) - 1}` } });
  }

  let ip = 0;
  async function open(viewport = { width: 1280, height: 900 }) {
    ip += 1;
    const context = await browser.newContext({ viewport, extraHTTPHeaders: { "x-real-ip": `198.19.7.${ip}` } });
    const page = await context.newPage();
    page.errors = [];
    page.on("pageerror", (e) => page.errors.push(e.message));
    page.on("console", (msg) => { if (msg.type() === "error" && !/Failed to load resource/.test(msg.text())) page.errors.push(msg.text()); });
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    await page.route(/^https:\/\/www\.googleapis\.com\/upload\//, googleRoute);
    page.base = server.base.replace("127.0.0.1", "localhost");
    return page;
  }
  const orderRow = async (sessionId) => (await pool.query("select * from mix_orders where stripe_checkout_session_id = $1", [sessionId])).rows[0];

  let uploadUrl = null;
  let sessionId = null;

  await t.test("product page → review with VAT and total → Stripe → status waits for the webhook → upload page", async () => {
    const page = await open();
    await page.goto(`${page.base}/mixing-beat-vocals.html`);
    assert.match(await page.textContent("#buy"), /€89 \+ VAT[\s\S]*VAT 21 %: €18\.69[\s\S]*Total €107\.69/);
    await page.click('a[href="order.html?service=mix-bv"]');
    await page.waitForURL(/order\.html\?service=mix-bv/);
    assert.equal(await page.textContent("#sumNet"), "€89.00");
    assert.equal(await page.textContent("#sumVat"), "€18.69");
    assert.equal(await page.textContent("#sumTotal"), "€107.69");

    await page.fill("#of-name", "Ana García");
    await page.fill("#of-email", "ana@example.com");
    await page.fill("#of-track", "Night Drive");
    await page.click("#orderPay");
    assert.match(await page.textContent("#orderStatus"), /confirm the order conditions/, "terms are required");
    await page.check("#of-terms");
    await page.waitForTimeout(1600);                       // a person takes a moment (anti-bot timer)
    await page.click("#orderPay");
    await page.waitForURL(/__stripe\/cs_test_e2e_/);
    sessionId = new URL(page.url()).pathname.split("/").pop();
    const params = server.sessions.get(sessionId).params;
    assert.deepEqual(params.line_items.map((l) => l.price_data.unit_amount), [8900, 1869], "net + VAT lines charged by the server");
    const row = await orderRow(sessionId);
    created.push(row.id);
    assert.equal(row.status, "pending_payment");

    await page.click("#pay");
    await page.waitForURL(/order-success\.html\?session_id=/);
    await page.waitForFunction(() => document.getElementById("statusLabel").textContent === "Payment received, activating");
    assert.equal(await page.isVisible("#uploadBtn"), false, "no upload link before the webhook");
    assert.equal((await orderRow(sessionId)).status, "pending_payment");
    assert.equal(await page.isVisible("#testBadge"), true, "test mode is stated");

    const hook = await server.payMixOrder(sessionId);
    assert.equal(hook.status, 200, JSON.stringify(hook.json));
    await page.waitForURL(/upload\.html#t=[A-Za-z0-9_-]{43}$/, { timeout: 20000 });
    uploadUrl = page.url();
    await page.waitForSelector('[data-slot="beat"]');
    assert.match(await page.textContent("#portalLead"), /Hi Ana García/);
    assert.equal(await page.textContent("#poRef"), row.reference);
    assert.equal(await page.isDisabled("#portalSubmit"), true);
    assert.match(await page.textContent("#portalMissing"), /Missing: Instrumental \/ beat.*Missing: Lead vocals/);
    const tags = await page.$$eval(".slot-card", (cards) => cards.map((c) => [c.dataset.slot, c.querySelector(".tag").textContent]));
    assert.deepEqual(tags, [["beat", "Required"], ["lead_vocals", "Required"], ["backing_vocals", "Optional"], ["doubles", "Optional"], ["adlibs", "Optional"], ["reference_mix", "Optional"]]);
    const kinds = orders.mailer.kinds();
    assert.ok(kinds.includes("order_paid_customer") && kinds.includes("order_paid_studio"), kinds.join());
    assert.ok(orders.mailer.sent.find((m) => m.tags[1] === "order_paid_customer").text.includes(uploadUrl.replace("localhost", "127.0.0.1")) ||
      orders.mailer.sent.find((m) => m.tags[1] === "order_paid_customer").text.includes("/upload.html#t="), "the e-mail carries the private link");
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  await t.test("upload: a dropped connection is retried, a reload resumes from Google's offset, MD5 verified", async () => {
    const page = await open();
    await page.goto(uploadUrl);
    await page.waitForSelector('[data-slot="beat"]');

    // 1. Small file, with one connection reset in the middle: retried automatically.
    google.failOnce = 0;
    await page.setInputFiles('[data-slot="beat"] > .file-pick input', beatPath);
    await page.waitForFunction(() => /Received/.test(document.querySelector('[data-slot="beat"] .slot-files').textContent), null, { timeout: 30000 });
    const beatSession = [...drive.state.sessions.entries()].find(([, s]) => s.appProperties.slot === "beat");
    assert.ok(Buffer.from(beatSession[1].stored).equals(beat), "Google got exactly the bytes");

    // 2. Big file: Google stops answering after the first chunk, the customer reloads.
    google.blockFrom = 8 * 1048576;
    await page.setInputFiles('[data-slot="lead_vocals"] > .file-pick input', vocalsPath);
    await page.waitForFunction(() => /retrying/.test(document.querySelector('[data-slot="lead_vocals"]').textContent), null, { timeout: 30000 });
    const vocalsUrl = [...drive.state.sessions.entries()].find(([, s]) => s.appProperties.slot === "lead_vocals")[0];
    assert.equal(drive.stored(vocalsUrl), 8 * 1048576);
    await page.reload();
    await page.waitForSelector('[data-slot="lead_vocals"] .slot-file');
    assert.match(await page.textContent('[data-slot="lead_vocals"]'), /Interrupted\. Choose the same file again/);
    assert.equal(await page.isDisabled("#portalSubmit"), true, "cannot confirm with an unfinished upload");

    google.blockFrom = null;
    const before = google.requests.length;
    await page.setInputFiles('[data-slot="lead_vocals"] .slot-file input', vocalsPath);
    await page.waitForFunction(() => /Received/.test(document.querySelector('[data-slot="lead_vocals"] .slot-files').textContent), null, { timeout: 30000 });
    const after = google.requests.slice(before).filter((r) => r.url === vocalsUrl).map((r) => r.range);
    assert.equal(after[0], `bytes */${vocals.length}`, "asked Google where to continue");
    assert.ok(after.includes(`bytes ${8 * 1048576}-${16 * 1048576 - 1}/${vocals.length}`), "continued from the stored offset");
    assert.ok(!after.some((r) => r.startsWith("bytes 0-")), "first chunk never sent again");
    const vocalsFile = drive.state.files.get(drive.state.sessions.get(vocalsUrl).fileId);
    assert.equal(vocalsFile.md5Checksum, md5(vocals));

    for (const r of google.requests) {
      assert.equal(r.headers.authorization, undefined, "no Authorization header towards Google");
      assert.equal(r.headers.cookie, undefined, "no cookies towards Google");
    }

    // 3. Notes + confirmation.
    await page.fill("#portalNotes", "BPM 92, key F minor. Keep the delay on the hook.");
    await page.click("#portalNotesSave");
    await page.waitForFunction(() => document.getElementById("portalNotesState").textContent === "Notes saved.");
    assert.equal(await page.isDisabled("#portalSubmit"), false);
    await page.click("#portalSubmit");
    await page.waitForFunction(() => /your files are confirmed/.test(document.getElementById("portalNotice").textContent));
    assert.equal(await page.textContent("#poStatus"), "Files sent — being checked");
    const row = await orderRow(sessionId);
    assert.equal(row.production_status, "files_submitted");
    assert.equal(row.customer_notes, "BPM 92, key F minor. Keep the delay on the hook.");
    const kinds = orders.mailer.kinds();
    assert.ok(kinds.includes("order_files_studio") && kinds.includes("order_files_customer"), kinds.join());
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  await t.test("staff: the order appears, files are checked, production starts by hand (customer e-mailed)", async () => {
    const page = await open();
    page.on("dialog", (d) => d.accept());
    await page.goto(`${page.base}/studio-admin.html`);
    await page.waitForSelector("#adminLogin:not([hidden])");
    await page.fill("#al-name", "Tech");
    await page.fill("#al-password", PASSWORD);
    await page.click("#adminLoginForm button[type=submit]");
    await page.waitForSelector("#orList tr");
    const row = await orderRow(sessionId);
    const listed = await page.textContent("#orList");
    assert.ok(listed.includes(row.reference) && listed.includes("Files submitted — check them"), listed);
    await page.click(`#orList tr:has-text("${row.reference}") button`);
    await page.waitForSelector("#orDetail:not([hidden])");
    assert.match(await page.textContent("#orFacts"), /Paid · €107\.69 of €107\.69 \(VAT €18\.69\)/);
    assert.match(await page.textContent("#orNotes"), /BPM 92/);
    assert.equal(await page.$$eval("#orFiles .or-file", (f) => f.length), 2);
    // Exact size and the checksum Drive reports, compared with the browser's.
    const md5Lines = await page.$$eval("#orFiles .or-md5", (l) => l.map((x) => x.textContent));
    assert.equal(md5Lines.length, 2);
    for (const line of md5Lines) assert.match(line, /^[\d,]+ bytes · MD5 [0-9a-f]{32} \(Drive = upload ✓\)$/);
    while (await page.$('#orFiles button:has-text("Accept")')) {
      const n = await page.$$eval('#orFiles button:has-text("Accept")', (b) => b.length);
      await page.click('#orFiles button:has-text("Accept")');
      await page.waitForFunction((k) => document.querySelectorAll("#orFiles button").length && [...document.querySelectorAll("#orFiles button")].filter((b) => b.textContent === "Accept").length < k, n);
    }
    await page.click('#orSteps button:has-text("Mark files received")');
    await page.waitForSelector('#orSteps button:has-text("Start production")');
    const before = orders.mailer.sent.length;
    await page.click('#orSteps button:has-text("Start production")');
    await page.waitForFunction(() => /Production started\. The customer was e-mailed\./.test(document.getElementById("orStatus").textContent));
    assert.equal(orders.mailer.sent[before].tags[1], "order_production_customer");
    assert.equal((await orderRow(sessionId)).production_status, "in_production");
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  await t.test("security: tampered or missing link shows nothing of the order; private headers", async () => {
    const page = await open({ width: 390, height: 844 });
    const token = uploadUrl.split("#t=")[1];
    const bad = token.slice(0, 40) + (token[40] === "A" ? "B" : "A") + token.slice(41);
    await page.goto(`${page.base}/upload.html#t=${bad}`);
    await page.waitForFunction(() => document.getElementById("portalLead").textContent === "This upload page is not available.");
    assert.match(await page.textContent("#portalNotice"), /not valid/);
    assert.equal(await page.textContent("#poRef"), "—");
    assert.equal(await page.$$eval(".slot-card", (c) => c.length), 0);
    await page.goto(`${page.base}/upload.html`);
    await page.waitForFunction(() => /full private link/.test(document.getElementById("portalNotice").textContent));

    const h = (await page.request.get(`${server.base}/upload.html`)).headers();
    assert.equal(h["x-robots-tag"], "noindex, nofollow");
    assert.equal(h["cache-control"], "no-store");
    assert.equal(h["referrer-policy"], "no-referrer");
    assert.match(h["content-security-policy"], /connect-src 'self' https:\/\/www\.googleapis\.com;/);
    const other = (await page.request.get(`${server.base}/order.html`)).headers()["content-security-policy"];
    assert.match(other, /connect-src 'self';/, "every other page keeps connect-src 'self'");
    const success = (await page.request.get(`${server.base}/order-success.html`)).headers();
    assert.equal(success["cache-control"], "no-store");
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  await t.test("order page: unknown service and cancelled payment", async () => {
    const page = await open({ width: 390, height: 844 });
    await page.goto(`${page.base}/order.html?service=nope`);
    assert.match(await page.textContent("#orderNotice"), /Choose a service first/);
    assert.equal(await page.isDisabled("#orderPay"), true);
    await page.goto(`${page.base}/order.html?service=master&cancelled=1`);
    assert.match(await page.textContent("#orderNotice"), /Payment cancelled — nothing was charged/);
    assert.equal(await page.textContent("#sumTotal"), "€59.29");
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `no horizontal overflow (${overflow}px)`);
    await page.goto(`${page.base}/booking.html?service=mixing&offer=stems`);
    await page.waitForURL(/mixing-full-stems\.html$/);
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });
});
