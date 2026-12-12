"use strict";

// Browser tests (Chromium) of the staff agenda page with the real API
// handlers and the real SQL schema: sign in, add with a confirmation step,
// a refused overlap with a clear message, cancel, and the public calendar.

const test = require("node:test");
const assert = require("node:assert/strict");
const auth = require("../../api/_lib/admin-auth");
const { createPool, createPgRepository } = require("../helpers/pg-repository");
const { startTestServer } = require("../helpers/test-server");
const time = require("../../api/_lib/time");

const DB_URL = process.env.TEST_DATABASE_URL;
let chromium = null;
try {
  ({ chromium } = require("playwright"));
} catch {
  chromium = null;
}

const PASSWORD = "e2e studio password";

test("staff agenda in a real browser", { skip: (!DB_URL && "TEST_DATABASE_URL not set") || (!chromium && "playwright not installed") }, async (t) => {
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const admin = { passwordHash: await auth.hashPassword(PASSWORD, { N: 16384 }), secret: "e2e-".repeat(10) };
  const server = await startTestServer({ repository: repo, admin });
  const off = await startTestServer({ repository: repo });
  const browser = await chromium.launch();
  const startedAt = new Date();

  t.after(async () => {
    await browser.close();
    await server.close();
    await off.close();
    await pool.query("delete from bookings where admin_kind is not null and created_at >= $1", [startedAt]);
    await pool.query("delete from blackout_periods where created_by is not null and created_at >= $1", [startedAt]);
    await pool.end();
  });

  const today = time.todayIn("Europe/Madrid");
  const { rows } = await pool.query(
    `select d::text as day from (select $1::date + i as d from generate_series(62, 85) i) x
      where extract(isodow from d) between 1 and 6
        and not exists (select 1 from blackout_periods bp
                        where bp.period && tstzrange(d::timestamp at time zone 'Europe/Madrid', (d + 1)::timestamp at time zone 'Europe/Madrid'))
        and not exists (select 1 from bookings b where b.status in ('pending_payment','confirmed','needs_review')
                        and b.during && tstzrange(d::timestamp at time zone 'Europe/Madrid', (d + 1)::timestamp at time zone 'Europe/Madrid'))
      order by d limit 1`, [today]);
  const day = rows[0].day;

  let ip = 0;
  async function open(base = server.base, viewport = { width: 1280, height: 900 }) {
    ip += 1;
    // localhost: Chromium accepts Secure (__Host-) cookies there, like on HTTPS.
    const url = base.replace("127.0.0.1", "localhost");
    const context = await browser.newContext({ viewport, extraHTTPHeaders: { "x-real-ip": `198.19.1.${ip}` } });
    const page = await context.newPage();
    page.errors = [];
    page.on("pageerror", (e) => page.errors.push(e.message));
    // 401 / 409 answers are expected in these tests; Chromium logs them as "Failed to load resource".
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) page.errors.push(m.text()); });
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    await page.goto(`${url}/studio-admin.html`);
    return page;
  }

  async function signIn(page, password = PASSWORD) {
    await page.waitForSelector("#adminLogin:not([hidden])");
    await page.fill("#al-name", "Marta");
    await page.fill("#al-password", password);
    await page.click("#adminLoginForm button[type=submit]");
  }

  async function fillEntry(page, { kind, start, end, title }) {
    await page.click("#agAdd");
    await page.selectOption("#ag-kind", kind);
    await page.fill("#ag-start-date", day);
    await page.fill("#ag-start-time", start);
    await page.fill("#ag-end-date", day);
    await page.fill("#ag-end-time", end);
    await page.fill("#ag-title", title);
    await page.click("#agReview");
    await page.waitForSelector("#agConfirm:not([hidden])");
  }

  await t.test("unconfigured deployment: the staff area says it is off", async () => {
    const page = await open(off.base);
    await page.waitForSelector("#adminOff:not([hidden])");
    assert.equal(await page.isVisible("#adminLoginForm"), false);
    await page.context().close();
  });

  await t.test("page is private: noindex and not linked from the site", async () => {
    const page = await open();
    assert.equal(await page.getAttribute('meta[name="robots"]', "content"), "noindex, nofollow");
    const res = await page.request.get(`${server.base}/studio-admin.html`);
    assert.equal(res.headers()["x-robots-tag"], "noindex, nofollow");
    assert.equal(res.headers()["cache-control"], "no-store");
    const home = await page.request.get(`${server.base}/index.html`);
    assert.doesNotMatch(await home.text(), /studio-admin/);
    await page.context().close();
  });

  let page;
  await t.test("sign in: wrong password refused, right password opens the agenda", async () => {
    page = await open();
    await signIn(page, "not the password");
    await page.waitForFunction(() => /Wrong password/.test(document.getElementById("adminStatus").textContent));
    assert.equal(await page.isVisible("#adminApp"), false);
    await signIn(page);
    await page.waitForSelector("#adminApp:not([hidden])");
    assert.equal(await page.textContent("#adminUserName"), "Marta");
    assert.equal(await page.inputValue("#al-password"), "", "password field cleared");
    const cookies = await page.context().cookies();
    const c = cookies.find((x) => x.name === "__Host-mrkll_admin");
    assert.ok(c && c.httpOnly && c.secure && c.sameSite === "Strict", "HttpOnly, Secure, SameSite=Strict cookie");
    assert.equal(await page.evaluate(() => document.cookie), "", "not readable from JavaScript");
  });

  await t.test("add a rental: confirmation step first, then saved and listed", async () => {
    await fillEntry(page, { kind: "rental", start: "10:00", end: "14:00", title: "E2E Band" });
    const summary = await page.textContent("#agConfirmSummary");
    assert.match(summary, /Studio rental/);
    assert.match(summary, /10:00 – 14:00/);
    assert.match(await page.textContent("#agConfirmNote"), /30 minutes after the end/);
    assert.equal((await pool.query("select count(*)::int n from bookings where customer_name = 'E2E Band'")).rows[0].n, 0, "nothing saved before confirming");
    await page.click("#agConfirmYes");
    await page.waitForFunction(() => /^Saved: Studio rental MRK-/.test(document.getElementById("adminStatus").textContent));
    await page.waitForSelector(`.ag-entry[data-kind="rental"] >> text=E2E Band`);
    assert.equal((await pool.query("select count(*)::int n from bookings where customer_name = 'E2E Band' and status = 'confirmed'")).rows[0].n, 1);
    assert.match(await page.textContent("#agAudit"), /Marta added Studio rental MRK-/);
  });

  await t.test("an overlap is refused with what is in the way; the form keeps what was typed", async () => {
    await fillEntry(page, { kind: "internal", start: "13:00", end: "15:00", title: "Overlap test" });
    await page.click("#agConfirmYes");
    await page.waitForFunction(() => document.getElementById("adminStatus").dataset.tone === "error");
    const msg = await page.textContent("#adminStatus");
    assert.match(msg, /overlaps something already in the agenda\. Nothing was changed\. Overlaps studio rental MRK-\w+/);
    assert.equal(await page.isVisible("#agEditor"), true);
    assert.equal(await page.inputValue("#ag-title"), "Overlap test");
    assert.equal((await pool.query("select count(*)::int n from bookings where customer_name = 'Overlap test'")).rows[0].n, 0);
    await page.click("#agCloseEditor");
  });

  await t.test("the public calendar shows the time as taken, never who or why", async () => {
    const pub = await (await browser.newContext({ extraHTTPHeaders: { "x-real-ip": "198.19.1.200" } })).newPage();
    await pub.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    await pub.goto(`${server.base}/checkout.html?package=pro`);
    await pub.waitForSelector("#calendarDays [data-date]");
    while (!(await pub.$(`[data-date="${day}"]`))) {
      await pub.click("#nextMonth");
      await pub.waitForFunction(() => !document.querySelector(".calendar-panel").classList.contains("is-loading"));
    }
    await pub.click(`[data-date="${day}"]`);
    const slots = await pub.$$eval("#timeSlots .slot", (els) => els.map((e) => [e.dataset.start, e.disabled]));
    assert.deepEqual(slots.slice(0, 2), [["10:00", true], ["12:30", true]]);
    assert.doesNotMatch(await pub.content(), /E2E Band|MRK-/);
    await pub.context().close();
  });

  await t.test("cancel: confirmation, then the entry is gone and logged", async () => {
    await page.click(`.ag-entry[data-kind="rental"]:has-text("E2E Band") .ag-danger`);
    await page.waitForSelector("#agConfirm:not([hidden])");
    assert.equal(await page.textContent("#confirm-title"), "Cancel this entry?");
    await page.click("#agConfirmYes");
    await page.waitForFunction(() => /Cancelled\. The time is bookable online again\./.test(document.getElementById("adminStatus").textContent));
    await page.waitForFunction(() => !document.querySelector('.ag-entry[data-kind="rental"]') ||
      ![...document.querySelectorAll('.ag-entry[data-kind="rental"]')].some((e) => e.textContent.includes("E2E Band")));
    assert.match(await page.textContent("#agAudit"), /Marta cancelled Studio rental/);
    assert.equal((await pool.query("select status::text s from bookings where customer_name = 'E2E Band'")).rows[0].s, "cancelled");
  });

  await t.test("maintenance can be added and removed the same way", async () => {
    await fillEntry(page, { kind: "maintenance", start: "18:00", end: "20:00", title: "E2E calibration" });
    assert.match(await page.textContent("#agConfirmNote"), /Online booking will not be possible during this period/);
    await page.click("#agConfirmYes");
    await page.waitForSelector(`.ag-entry[data-kind="maintenance"] >> text=E2E calibration`);
    await page.click(`.ag-entry[data-kind="maintenance"]:has-text("E2E calibration") .ag-danger`);
    await page.click("#agConfirmYes");
    await page.waitForFunction(() => /Removed\./.test(document.getElementById("adminStatus").textContent));
    assert.equal((await pool.query("select count(*)::int n from blackout_periods where reason = 'E2E calibration'")).rows[0].n, 0);
    assert.deepEqual(page.errors, []);
  });

  await t.test("sign out ends the session", async () => {
    await page.click("#adminLogout");
    await page.waitForSelector("#adminLogin:not([hidden])");
    const r = await page.evaluate(() => fetch("/api/admin/agenda?from=2027-01-01&to=2027-01-02").then((x) => x.status));
    assert.equal(r, 401);
    await page.context().close();
  });

  await t.test("mobile (390×844): usable, no horizontal overflow", async () => {
    const m = await open(server.base, { width: 390, height: 844 });
    await signIn(m);
    await m.waitForSelector("#adminApp:not([hidden])");
    await m.click("#agAdd");
    assert.ok(await m.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no horizontal scroll");
    const box = await m.$eval("#agReview", (b) => b.getBoundingClientRect().height);
    assert.ok(box >= 44, "tap target");
    assert.deepEqual(m.errors, []);
    await m.context().close();
  });
});
