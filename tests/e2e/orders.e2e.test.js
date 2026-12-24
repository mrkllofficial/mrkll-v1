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
const ordersLib = require("../../api/_lib/orders");
const { wav, signals } = require("../helpers/synth-audio");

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
  const server = await startTestServer({ repository: repo, orders, admin, requests: { minFillMs: 0 } });
  const browser = await chromium.launch();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mrkll-orders-"));
  const created = [];
  const startedAt = new Date();
  t.after(async () => {
    await browser.close();
    await server.close();
    const owner = new (require("pg").Pool)({ connectionString: DB_URL, max: 1 });
    if (created.length) await owner.query("update mix_orders set request_id = null where id = any($1::uuid[])", [created]);
    await owner.query("delete from booking_requests where created_at >= $1", [startedAt]);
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

  let mixRequestRef = null;
  await t.test("product page → review with net, VAT and total → details → Continue on WhatsApp with the whole order; no server request, no e-mail, no order, no payment", async () => {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const page = await open(viewport);
      await page.context().addInitScript(() => {
        window.__opened = [];
        window.open = function (url, target, features) { window.__opened.push({ url: String(url), target, features }); return null; };
      });
      const apiCalls = [];
      page.on("request", (r) => { if (new URL(r.url()).pathname.startsWith("/api/")) apiCalls.push(`${r.method()} ${new URL(r.url()).pathname}${new URL(r.url()).search}`); });
      const before = (await pool.query("select count(*)::int as n from mix_orders")).rows[0].n;
      const mailsBefore = server.log.requestMail.length;
      const iterationStart = new Date();
      await page.goto(`${page.base}/mixing-beat-vocals.html`);
      assert.match(await page.textContent("#buy"), /€89\.89 VAT included[\s\S]*Net €74\.29 · VAT 21 % €15\.60 \(included\)[\s\S]*Order mix · €89\.89/);
      await page.click('a[href="order.html?service=mix-bv"]');
      await page.waitForURL(/order\.html\?service=mix-bv/);
      assert.equal(await page.textContent("#sumNet"), "€74.29");
      assert.equal(await page.textContent("#sumVat"), "€15.60");
      assert.equal(await page.textContent("#sumTotal"), "€89.89");
      assert.equal((await page.textContent("#orderPay")).trim(), "Continue on WhatsApp");

      await page.fill("#of-name", "Ana García");
      await page.fill("#of-email", "ana@example.com");
      await page.fill("#of-track", "Night Drive — «Remix» & más #2");
      await page.fill("#of-artist", "Lil Test");
      await page.fill("#of-notes", "Stems: 24 tracks.\nReference: 100% analog vibe + punchy kick?");
      await page.click("#orderPay");
      assert.match(await page.textContent("#orderStatus"), /confirm the order conditions/, "terms are required");
      assert.equal((await page.evaluate(() => window.__opened)).length, 0, "WhatsApp not opened before the form is complete");
      assert.equal(await page.locator("a[href*='wa.me'], [data-wa-open], .wa-preview, .whatsapp-float").count(), 0, "no WhatsApp link before the customer asks");
      await page.check("#of-terms");
      await page.click("#orderPay");
      await page.click("#orderPay", { force: true, timeout: 500 }).catch(() => {});
      await page.waitForSelector("#orderStatus [data-request-final=whatsapp]");
      const opened = await page.evaluate(() => window.__opened.map((o) => o.url));
      assert.equal(opened.length, 1, "WhatsApp opened once, even with a second click");
      const u = new URL(opened[0]);
      assert.equal(u.origin + u.pathname, "https://wa.me/34644136936");
      const text = u.searchParams.get("text");
      assert.equal(text, [
        "Hi MRKLL! I'd like to order Mix — Beat + Vocals for one track.",
        "",
        "*My order*",
        "Artist: Lil Test",
        "Track title: Night Drive — «Remix» & más #2",
        `Estimated time: ${text.match(/Estimated time: ([^\n]+)/)[1]}`,
        "Price: €89.89, VAT included (€74.29 + €15.60 VAT at 21 %)",
        "",
        "Notes:\nStems: 24 tracks.\nReference: 100% analog vibe + punchy kick?",
        "",
        "I understand the order is confirmed by you personally before any work starts. How would you like me to send the files? Thanks!",
        "",
        "Ana García",
      ].join("\n"), "no customer e-mail address in the WhatsApp message");
      const status = await page.textContent("#orderStatus");
      assert.match(status, /Continue on WhatsApp to send your request\.[\s\S]*Nothing reaches us until you do\./);
      assert.doesNotMatch(status, /Request sent|has been sent|e-mail|\bpaid\b|payment (received|confirmed)/i);
      const rows = await page.$$eval("#orderStatus [data-request-summary] .request-final-row", (rs) => rs.map((x) => [x.querySelector("dt").textContent, x.querySelector("dd").textContent]));
      assert.deepEqual(rows[0], ["Service", "Mix — Beat + Vocals"]);
      assert.ok(!rows.some((r) => r[0] === "Reference"), "no internal reference");
      assert.deepEqual(rows[rows.length - 1], ["Status", "Not sent yet — press Send in WhatsApp"]);
      assert.deepEqual(apiCalls, [], "nothing sent to our server");
      assert.equal(server.log.requestMail.length, mailsBefore, "no e-mail");
      assert.equal((await pool.query("select count(*)::int as n from booking_requests where created_at >= $1", [iterationStart])).rows[0].n, 0, "nothing registered");
      assert.equal((await pool.query("select count(*)::int as n from mix_orders")).rows[0].n, before, "no order created");
      assert.ok(/\/order\.html\?service=mix-bv$/.test(page.url()), "no redirect, nothing personal in the URL");
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 0, `${viewport.width}px: no horizontal overflow (${overflow}px)`);
      assert.deepEqual(page.errors, []);
      await page.context().close();
    }
    // The staff tools still confirm a Mix & Master request kept on the
    // server (the request API is unchanged; the public pages no longer use
    // it for Mix & Master). Registered here the way a browser on the site would.
    const page = await open();
    await page.goto(`${page.base}/order.html?service=mix-bv`);
    const r = await page.evaluate(async () => {
      const res = await fetch("/api/contact?op=request", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "mix", serviceId: "mix-bv", variant: "night drive", clientRef: "Wtestorders0000001", website: "", elapsedMs: 6000,
          name: "Ana García", email: "ana@example.com", summary: [["Service", "Mix — Beat + Vocals"]] }),
      });
      return { status: res.status, json: await res.json() };
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    mixRequestRef = r.json.reference;
    assert.match(mixRequestRef, /^MRK-R-[0-9A-HJKMNP-TV-Z]{8}$/);
    await page.context().close();
  });

  await t.test("staff: a Mix request on the server is confirmed as an order without payment; the private link is shared; the customer can upload", async () => {
    const staff = await open();
    staff.on("dialog", (d) => d.accept());
    await staff.goto(`${staff.base}/studio-admin.html#pending`);
    await staff.waitForSelector("#adminLogin:not([hidden])");
    await staff.fill("#al-username", "admin");
    await staff.fill("#al-password", PASSWORD);
    await staff.click("#adminLoginForm button[type=submit]");
    await staff.waitForSelector('.admin-panel[data-panel="pending"]:not([hidden]) #rqList tr'); // opened on the Pending requests tab
    await staff.fill("#rq-search", mixRequestRef);
    await staff.click("#rqFilters button[type=submit]");
    await staff.waitForFunction((r) => { const rows = document.querySelectorAll("#rqList tr"); return rows.length === 1 && rows[0].textContent.includes(r); }, mixRequestRef);
    assert.match(await staff.textContent("#rqList"), /Mix & Master[\s\S]*€89\.89[\s\S]*Pending/);
    await staff.click("#rqList tr button");
    await staff.waitForSelector("#rqDetail:not([hidden]) #rqOrderForm:not([hidden])");
    assert.equal(await staff.isHidden("#rqBookingForm"), true, "a Mix request is never booked in the agenda");
    assert.equal(await staff.inputValue("#rq-service"), "mix-bv");
    assert.equal(await staff.inputValue("#rq-total"), "89.89", "the price snapshot");
    await staff.fill("#rq-oname", "Ana García");
    await staff.fill("#rq-oemail", "ana@example.com");
    await staff.fill("#rq-ophone", "600 111 222");
    await staff.fill("#rq-track", "Night Drive");
    await staff.click("#rqOrderForm button[type=submit]");
    await staff.waitForSelector("#rqLinkBox:not([hidden])");
    const link = await staff.inputValue("#rq-link");
    assert.match(link, /\/upload\.html#t=[A-Za-z0-9_-]{43}$/);
    assert.match(await staff.textContent("#rqDetailStatus"), /confirmed — awaiting files/);
    const share = new URL(await staff.getAttribute("#rqLinkWa", "href"));
    assert.equal(share.pathname, "/34600111222", "shared with the customer's own WhatsApp number");
    assert.ok(share.searchParams.get("text").includes(link));
    assert.match(share.searchParams.get("text"), /confirmed — awaiting your files[\s\S]*No payment is taken through this link/);
    assert.match(await staff.textContent("#rqFacts"), /Confirmed/);
    const order = (await pool.query("select o.* from mix_orders o join booking_requests r on r.mix_order_id = o.id where r.reference = $1", [mixRequestRef])).rows[0];
    created.push(order.id);
    assert.deepEqual([order.status, order.payment_method, order.paid_at, order.amount_paid_cents, order.confirmed_by], ["confirmed", "manual", null, null, "admin"]);
    // The order list shows it as confirmed by staff, never as paid.
    await staff.click('.admin-tab[data-tab="approved"]'); // orders sit with the approved bookings
    await staff.click("#orRefresh");
    await staff.waitForFunction((r) => document.getElementById("orList").textContent.includes(r), order.reference);
    const listed = await staff.textContent(`#orList tr:has-text("${order.reference}")`);
    assert.match(listed, /Confirmed by staff \(no online payment\)[\s\S]*Confirmed — awaiting files/);
    assert.doesNotMatch(listed, /Paid online/);
    assert.deepEqual(staff.errors, []);
    await staff.context().close();

    // The customer opens the private link: the same portal as a paid order.
    const customer = await open({ width: 390, height: 844 });
    await customer.goto(link.replace(/^https?:\/\/[^/]+/, customer.base));
    await customer.waitForFunction(() => document.querySelectorAll(".slot-card").length > 0);
    assert.equal(await customer.textContent("#poRef"), order.reference);
    assert.doesNotMatch(await customer.textContent("main"), /\bpaid\b|payment (received|confirmed)/i);
    assert.deepEqual(customer.errors, []);
    await customer.context().close();
  });

  await t.test("internal order system (off for the public site, kept intact): order API → Stripe → webhook → upload page", async () => {
    const page = await open();
    await page.goto(`${page.base}/order.html?service=mix-bv`);
    await page.waitForTimeout(1600);                       // a person takes a moment (anti-bot timer)
    const made = await page.evaluate(async () => {
      const r = await fetch("/api/mix-orders?op=create", {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ serviceId: "mix-bv", name: "Ana García", email: "ana@example.com", phone: "", trackTitle: "Night Drive",
          artistName: "Lil Test", terms: true, website: "", elapsedMs: 5000 }),
      });
      return { status: r.status, json: await r.json() };
    });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    await page.goto(made.json.url);
    await page.waitForURL(/__stripe\/cs_test_e2e_/);
    sessionId = new URL(page.url()).pathname.split("/").pop();
    const params = server.sessions.get(sessionId).params;
    assert.deepEqual(params.line_items.map((l) => l.price_data.unit_amount), [8989], "one line at the final price, VAT included — nothing added on top");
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
    assert.equal(await page.textContent("#poStatus"), "Awaiting technical review");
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
    await page.goto(`${page.base}/studio-admin.html#approved`);
    await page.waitForSelector("#adminLogin:not([hidden])");
    await page.fill("#al-username", "admin");
    await page.fill("#al-password", PASSWORD);
    await page.click("#adminLoginForm button[type=submit]");
    await page.waitForSelector("#orList tr");
    const row = await orderRow(sessionId);
    const listed = await page.textContent("#orList");
    // the test files are random bytes named .wav: the analysis flags them for the technician
    assert.ok(listed.includes(row.reference) && listed.includes("REVIEW NEEDED"), listed);
    await page.click(`#orList tr:has-text("${row.reference}") button`);
    await page.waitForSelector("#orDetail:not([hidden])");
    assert.match(await page.textContent("#orFacts"), /Paid online · €89\.89 of €89\.89 VAT included \(of which VAT €15\.60, net €74\.29\)/);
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

  await t.test("portal + staff: WAV measured in the browser, warnings, file type, stem suggestion approved / corrected", async () => {
    // A paid Full Stems order (payment path covered above).
    const o = await repo.mixCreateOrder("mix-stems", "Bo Test", "bo@example.com", null, "Loops", "e2e-ip-stems");
    created.push(o.id);
    await repo.mixAttachSession(o.id, `cs_test_e2e_stems_${o.id.slice(0, 8)}`);
    await repo.mixMarkPaid(o.id, `cs_test_e2e_stems_${o.id.slice(0, 8)}`, `pi_e2e_${o.id.slice(0, 8)}`, o.totalCents, "eur", 30);
    const token = await ordersLib.issueUploadToken(repo, o.id, LINK_SECRET);
    const kickPath = path.join(dir, "Kick 01.wav");
    const voxPath = path.join(dir, "vox lead.wav");
    const clipPath = path.join(dir, "bass clipped.wav");
    fs.writeFileSync(kickPath, wav(signals.kick(4), { bits: 24 }));
    fs.writeFileSync(voxPath, wav(signals.vocal(6), { bits: 24 }));
    fs.writeFileSync(clipPath, wav(signals.clipped(3)));

    const page = await open({ width: 390, height: 844 });
    await page.goto(`${page.base}/upload.html#t=${token}`);
    await page.waitForSelector('[data-slot="instrument_stems"]');
    assert.match(await page.textContent("#portalGuide"), /No ZIP needed/);
    assert.equal(await page.textContent("#poStatus"), "Awaiting your files");
    await page.setInputFiles('[data-slot="instrument_stems"] > .file-pick input', [kickPath, clipPath]);
    await page.waitForFunction(() => (document.querySelector('[data-slot="instrument_stems"] .slot-files').textContent.match(/Received/g) || []).length === 2, null, { timeout: 30000 });
    const stemsText = await page.textContent('[data-slot="instrument_stems"]');
    assert.match(stemsText, /44\.1 kHz · 24-bit · mono · 0:04/, "format measured and checked");
    assert.match(stemsText, /Clipping detected/, "clipping shown to the customer");
    // the vocal lands in the wrong type, the customer fixes it
    await page.setInputFiles('[data-slot="instrument_stems"] > .file-pick input', voxPath);
    await page.waitForFunction(() => /vox lead\.wav[\s\S]*Received/.test(document.querySelector('[data-slot="instrument_stems"]').textContent), null, { timeout: 30000 });
    const vox = (await repo.mixGetOrder(o.id)).files.find((f) => f.fileName === "vox lead.wav");
    await page.selectOption(`[data-slot="instrument_stems"] .slot-file:has-text("vox lead.wav") select`, "vocal_stems");
    await page.waitForFunction(() => /vox lead\.wav/.test(document.querySelector('[data-slot="vocal_stems"]').textContent));
    assert.equal((await repo.mixGetOrder(o.id)).files.find((f) => f.id === vox.id).slot, "vocal_stems");
    await page.fill("#portalArtist", "Bo");
    await page.click("#portalDetailsSave");
    await page.waitForFunction(() => document.getElementById("portalDetailsState").textContent === "Details saved.");
    assert.equal(await page.textContent("#poArtist"), "Bo");
    await page.click("#portalSubmit");
    await page.waitForFunction(() => /your files are confirmed/.test(document.getElementById("portalNotice").textContent));
    assert.equal(await page.textContent("#poStatus"), "Awaiting technical review");
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `no horizontal overflow (${overflow}px)`);
    assert.deepEqual(page.errors, []);
    await page.context().close();

    const staff = await open();
    staff.on("dialog", (d) => d.accept());
    await staff.goto(`${staff.base}/studio-admin.html#approved`);
    await staff.waitForSelector("#adminLogin:not([hidden])");
    await staff.fill("#al-username", "admin");
    await staff.fill("#al-password", PASSWORD);
    await staff.click("#adminLoginForm button[type=submit]");
    await staff.waitForSelector(`#orList tr:has-text("${o.reference}")`);
    assert.match(await staff.textContent(`#orList tr:has-text("${o.reference}")`), /REVIEW NEEDED[\s\S]*|3 to review/);
    await staff.click(`#orList tr:has-text("${o.reference}") button`);
    await staff.waitForSelector("#orDetail:not([hidden])");
    assert.match(await staff.textContent("#orAnalysis"), /Stem classification[\s\S]*No model is calibrated/);
    const kickBox = `#orFiles .or-file:has-text("Kick 01.wav")`;
    assert.match(await staff.textContent(kickBox), /Suggestion: Kick \(Drums\)[\s\S]*model not calibrated/);
    await staff.click(`${kickBox} button:has-text("Approve Kick")`);
    await staff.waitForFunction(() => /Suggestion approved/.test(document.getElementById("orStatus").textContent));
    const boxHas = (name, re) => staff.waitForFunction(([n, src]) => {
      const box = [...document.querySelectorAll("#orFiles .or-file")].find((b) => b.textContent.includes(n));
      return box && new RegExp(src).test(box.textContent);
    }, [name, re.source]);
    await boxHas("Kick 01.wav", /Copy: 02_DRUMS\/KICK_01\.wav/);
    const bassBox = `#orFiles .or-file:has-text("bass clipped.wav")`;
    await staff.selectOption(`${bassBox} .or-class select`, "synth_bass");
    await staff.click(`${bassBox} button:has-text("Correct")`);
    await boxHas("bass clipped.wav", /Corrected: Synth Bass[\s\S]*Copy: 03_BASS\/SYNTH_BASS_01\.wav/);
    assert.match(await staff.textContent("#orDecisions"), /admin · correct[\s\S]*admin · approve/);
    assert.match(await staff.textContent(bassBox), /Clipping detected/);
    assert.deepEqual(staff.errors, []);
    await staff.context().close();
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

  await t.test("order page: unknown service, and no payment wording", async () => {
    const page = await open({ width: 390, height: 844 });
    await page.goto(`${page.base}/order.html?service=nope`);
    assert.match(await page.textContent("#orderNotice"), /Choose a service first/);
    assert.equal(await page.isDisabled("#orderPay"), true);
    assert.equal(await page.getAttribute("#orderNotice a", "href"), "mixing.html#order", "no dead end");
    await page.goto(`${page.base}/order.html?service=master&cancelled=1`);
    assert.equal(await page.isVisible("#orderNotice"), false, "no payment message");
    assert.equal(await page.textContent("#sumTotal"), "€49.89");
    assert.doesNotMatch(await page.textContent("main"), /Stripe|pay securely|Continue to payment|Payment cancelled/i);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `no horizontal overflow (${overflow}px)`);
    await page.goto(`${page.base}/booking.html?service=mixing&offer=stems`);
    await page.waitForURL(/mixing-full-stems\.html$/);
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });
});
