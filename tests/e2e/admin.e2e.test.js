"use strict";

// Browser tests (Chromium) of the staff agenda page with the real API
// handlers and the real SQL schema: sign in, add with a confirmation step,
// a refused overlap with a clear message, cancel, and the public calendar.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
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
    const owner = new (require("pg").Pool)({ connectionString: DB_URL, max: 1 }); // requests: owner only
    await owner.query("delete from booking_requests where created_at >= $1", [startedAt]);
    await owner.end();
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
      order by d limit 2`, [today]);
  const day = rows[0].day;
  const reqDay = rows[1].day; // website requests (separate day)

  // Step 1 of the public journey, as the browser sends it (real handler, real SQL).
  let reqIp = 0;
  async function registerRequest(body) {
    reqIp += 1;
    const r = await fetch(`${server.base}/api/contact?op=request`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: server.base, "x-real-ip": `198.19.9.${reqIp}` },
      body: JSON.stringify({ clientRef: `Wadmin${crypto.randomBytes(8).toString("hex")}`, website: "", elapsedMs: 6000, people: "2",
        name: "Admin Test", email: `admin-test${reqIp}@example.com`, ...body }),
    });
    assert.equal(r.status, 200);
    return (await r.json()).reference;
  }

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

  async function signIn(page, password = PASSWORD, username = "admin") {
    await page.waitForSelector("#adminLogin:not([hidden])");
    await page.fill("#al-username", username);
    await page.fill("#al-password", password);
    await page.click("#adminLoginForm button[type=submit]");
  }

  // The staff area is tabbed (Overview, Pending requests, Approved bookings, Calendar, Settings; Clients only
  // with the CRM, which is off in the first version: tests/e2e/inquiries.e2e.test.js covers it).
  async function tab(page, name) {
    await page.click(`.admin-tab[data-tab="${name}"]`);
    await page.waitForSelector(`.admin-panel[data-panel="${name}"]:not([hidden])`);
  }

  async function fillEntry(page, { kind, start, end, title }) {
    await tab(page, "calendar");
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
    assert.doesNotMatch(await home.text(), /studio-admin|href="\/?admin"/);
    // /admin is the same page (vercel.json rewrite), with the same private headers.
    const short = await page.request.get(`${server.base}/admin`);
    assert.equal(short.status(), 200);
    assert.match(await short.text(), /id="adminLoginForm"/);
    assert.equal(short.headers()["x-robots-tag"], "noindex, nofollow");
    assert.equal(short.headers()["cache-control"], "no-store");
    await page.context().close();
  });

  let page;
  await t.test("login form: Username, Password and Login only (no e-mail, sign-up or reset)", async () => {
    const p = await open();
    await p.waitForSelector("#adminLogin:not([hidden])");
    const fields = await p.$$eval("#adminLoginForm input", (xs) => xs.map((x) => [x.name, x.type, x.autocomplete]));
    assert.deepEqual(fields, [["username", "text", "username"], ["password", "password", "current-password"]]);
    assert.deepEqual(await p.$$eval("#adminLoginForm label", (xs) => xs.map((x) => x.textContent.trim())), ["Username", "Password"]);
    assert.equal((await p.textContent("#adminLoginForm button[type=submit]")).trim(), "Login");
    assert.doesNotMatch(await p.textContent("#adminLogin"), /e-mail|sign up|register|forgot|reset/i);
    // MRKLL look: black background, white text, red primary button
    const look = await p.evaluate(() => ({
      bg: getComputedStyle(document.body).backgroundColor,
      text: getComputedStyle(document.querySelector("#login-title")).color,
      button: getComputedStyle(document.querySelector("#adminLoginForm .btn--primary")).backgroundColor,
    }));
    const rgb = (c) => c.match(/\d+/g).slice(0, 3).map(Number);
    assert.ok(rgb(look.bg).every((v) => v < 30), `dark background ${look.bg}`);
    assert.ok(rgb(look.text).every((v) => v > 220), `white text ${look.text}`);
    const [r, g, b] = rgb(look.button);
    assert.ok(r > 150 && g < 80 && b < 80, `red button ${look.button}`);
    await p.context().close();
  });

  await t.test("sign in: wrong password and other usernames refused, right ones open the staff area", async () => {
    page = await open();
    await signIn(page, "not the password");
    await page.waitForFunction(() => /Wrong username or password/.test(document.getElementById("adminStatus").textContent));
    await signIn(page, PASSWORD, "Admin");
    await page.waitForFunction(() => /Wrong username or password/.test(document.getElementById("adminStatus").textContent)
      && document.getElementById("al-password").value === "");
    await signIn(page, PASSWORD, "staff");
    await page.waitForFunction(() => /Wrong username or password/.test(document.getElementById("adminStatus").textContent)
      && document.getElementById("al-password").value === "");
    assert.equal(await page.isVisible("#adminApp"), false);
    await signIn(page);
    await page.waitForSelector("#adminApp:not([hidden])");
    assert.equal(await page.textContent("#adminUserName"), "admin");
    assert.equal(await page.inputValue("#al-password"), "", "password field cleared");
    const cookies = await page.context().cookies();
    const c = cookies.find((x) => x.name === "__Host-mrkll_admin");
    assert.ok(c && c.httpOnly && c.secure && c.sameSite === "Strict", "HttpOnly, Secure, SameSite=Strict cookie");
    const k = cookies.find((x) => x.name === "__Host-mrkll_csrf");
    assert.ok(k && !k.httpOnly && k.secure && k.sameSite === "Strict", "CSRF cookie for the page");
    const visible = await page.evaluate(() => document.cookie);
    assert.ok(!visible.includes("__Host-mrkll_admin"), "the session is not readable from JavaScript");
    assert.match(visible, /^__Host-mrkll_csrf=[A-Za-z0-9_-]{43}$/);
    // a change without the CSRF header is refused, even from the page itself
    const noCsrf = await page.evaluate(() => fetch("/api/admin/agenda", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "cancel", entryType: "blackout", id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed" }) })
      .then((r) => r.json().then((j) => [r.status, j.error.code])));
    assert.deepEqual(noCsrf, [403, "CSRF_FAILED"]);
    // Opens on the Overview tab, with real counts only.
    assert.equal(await page.getAttribute('.admin-tab[data-tab="overview"]', "aria-current"), "page");
    await page.waitForFunction(() => document.querySelectorAll("#ovCards .ov-card").length >= 2);
    const cards = await page.textContent("#ovCards");
    assert.match(cards, /Open WhatsApp requests[\s\S]*Confirmed bookings, next 7 days/);
    assert.doesNotMatch(cards, /inquir|migration|—/i, "CRM off: no inquiry card, no error card");
    // CRM sections (migration 14) are hidden and never requested; the API refuses them.
    assert.equal(await page.isHidden('.admin-tab[data-tab="clients"]'), true, "no Clients tab");
    const crm = await page.evaluate(() => Promise.all([
      fetch("/api/admin/session").then((r) => r.json()).then((j) => j.features),
      fetch("/api/admin/agenda?view=inquiries").then((r) => r.json().then((j) => [r.status, j.error && j.error.code])),
      fetch("/api/admin/agenda?view=clients").then((r) => r.status),
    ]));
    assert.deepEqual(crm, [{ crm: false, uploadPortal: false }, [404, "CRM_DISABLED"], 404]);
    await tab(page, "pending");
    assert.equal(await page.isHidden("#inquiries"), true, "no project inquiries section");
    assert.equal(await page.isVisible("#requests"), true);
    assert.match(await page.textContent("#requests"), /arrive by e-mail in the studio inbox/);
    await page.evaluate(() => { location.hash = "#clients"; });
    await page.waitForFunction(() => location.hash === "#overview");
    assert.equal(await page.isHidden('.admin-panel[data-panel="clients"]'), true, "#clients leads to the overview");
    // One panel at a time; the address follows the tab.
    await tab(page, "settings");
    assert.equal(await page.isHidden('.admin-panel[data-panel="overview"]'), true);
    assert.equal(new URL(page.url()).hash, "#settings");
    await page.waitForFunction(() => /Username and password checked on the server/.test(document.getElementById("stFacts").textContent));
    assert.match(await page.textContent("#stFacts"), /Online payments/);
    assert.doesNotMatch(await page.textContent("#stFacts"), /e2e-e2e-|scrypt|\$/, "no secret values");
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
    assert.match(await page.textContent("#agAudit"), /admin added Studio rental MRK-/);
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
    // No booking reference (MRK-XXXXXXXX) or name; the page's own copy only names the request format "MRK-R-…".
    assert.doesNotMatch(await pub.content(), /E2E Band|MRK-(?!R-…)/);
    await pub.context().close();
  });

  await t.test("calendar tab: month, week and day views from the real agenda", async () => {
    await tab(page, "calendar");
    await page.waitForSelector("#cvGrid .cv-day");
    while (!(await page.$eval("#cvLabel", (e, d) => e.textContent.includes(["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"][+d.slice(5, 7) - 1]), day))) {
      await page.click("#cvNext");
      await page.waitForFunction(() => !document.getElementById("cvGrid").hasAttribute("aria-busy"));
    }
    await page.waitForFunction(() => /E2E Band/.test(document.getElementById("cvGrid").textContent));
    await page.click(`#cvGrid .cv-date[aria-label="Show ${await page.evaluate((d) => {
      const x = new Date(d + "T12:00:00Z");
      return ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][(x.getUTCDay() + 6) % 7] + " " + x.getUTCDate() + " " + ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][x.getUTCMonth()];
    }, day)}"]`);
    await page.waitForFunction(() => document.getElementById("cvGrid").dataset.mode === "day");
    assert.match(await page.textContent("#cvGrid"), /10:00 Studio rental · E2E Band/);
    await page.click('[data-cv-mode="week"]'); // the week of the selected day
    await page.waitForFunction(() => document.getElementById("cvGrid").dataset.mode === "week" && /E2E Band/.test(document.getElementById("cvGrid").textContent));
    await page.click('[data-cv-mode="month"]');
    assert.deepEqual(page.errors, []);
  });

  await t.test("cancel: confirmation, then the entry is gone and logged", async () => {
    await page.click(`.ag-entry[data-kind="rental"]:has-text("E2E Band") .ag-danger`);
    await page.waitForSelector("#agConfirm:not([hidden])");
    assert.equal(await page.textContent("#confirm-title"), "Cancel this entry?");
    await page.click("#agConfirmYes");
    await page.waitForFunction(() => /Cancelled\. The time is bookable online again\./.test(document.getElementById("adminStatus").textContent));
    await page.waitForFunction(() => !document.querySelector('.ag-entry[data-kind="rental"]') ||
      ![...document.querySelectorAll('.ag-entry[data-kind="rental"]')].some((e) => e.textContent.includes("E2E Band")));
    assert.match(await page.textContent("#agAudit"), /admin cancelled Studio rental/);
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

  await t.test("website requests: found by reference, confirmed as a booking; an overlapping one is refused and stays open, then declined", async () => {
    const refA = await registerRequest({ kind: "recording", serviceId: "pro", date: reqDay, time: "12:30" });
    const refB = await registerRequest({ kind: "rental", serviceId: "4", date: reqDay, time: "14:00" });
    const answer = (d) => d.accept(d.type() === "prompt" ? "Time taken" : undefined);
    page.on("dialog", answer);
    await tab(page, "pending");
    await page.click("#rqRefresh");
    await page.waitForFunction((r) => document.getElementById("rqList").textContent.includes(r), refA);
    assert.match(await page.textContent('[data-rq-status="open"]'), /Open\s*[2-9]/);
    // Search by the reference from the team e-mail.
    await page.fill("#rq-search", refA);
    await page.click("#rqFilters button[type=submit]");
    await page.waitForFunction((r) => { const rows = document.querySelectorAll("#rqList tr"); return rows.length === 1 && rows[0].textContent.includes(r); }, refA);
    assert.match(await page.textContent("#rqList"), new RegExp(`Recording[\\s\\S]*${reqDay} 12:30 – 16:30[\\s\\S]*Also requested by ${refB}[\\s\\S]*€129(?![.0-9])[\\s\\S]*Pending`));
    await page.click("#rqList tr button");
    await page.waitForSelector("#rqDetail:not([hidden]) #rqBookingForm:not([hidden])");
    assert.match(await page.textContent("#rqConflicts"), new RegExp(`Other open requests[\\s\\S]*${refB}`));
    assert.equal(await page.inputValue("#rq-start-time"), "12:30");
    assert.equal(await page.inputValue("#rq-end-time"), "16:30");
    assert.equal(await page.inputValue("#rq-price"), "129.00", "the price snapshot");
    assert.equal(await page.isHidden("#rqShortField"), true, "no short-notice choice two months ahead");
    assert.match(await page.textContent("#rqFacts"), /no|Requested/);
    // Name is required (it is in the team e-mail, never stored with the request).
    await page.click("#rqBookingForm button[type=submit]");
    assert.match(await page.textContent("#rqDetailStatus"), /Enter the name/);
    await page.fill("#rq-name", "WhatsApp Artist");
    await page.click("#rqBookingForm button[type=submit]");
    await page.waitForFunction(() => /^Confirmed: booking MRK-/.test(document.getElementById("rqDetailStatus").textContent));
    const booked = (await pool.query("select b.admin_kind, b.status, b.price_cents, b.customer_name from booking_requests r join bookings b on b.id = r.booking_id where r.reference = $1", [refA])).rows[0];
    assert.deepEqual(booked, { admin_kind: "recording", status: "confirmed", price_cents: 12900, customer_name: "WhatsApp Artist" });
    assert.match(await page.textContent("#rqFacts"), /Confirmed[\s\S]*Booking\s*MRK-/);
    assert.equal(await page.isHidden("#rqBookingForm"), true, "no second confirmation");
    await page.waitForFunction((r) => document.getElementById("agAudit").textContent.includes(r), refA);
    assert.match(await page.textContent("#agAudit"), new RegExp(`admin confirmed Recording session request ${refA} → booking MRK-`));

    // The overlapping rental: conflict shown, confirmation refused, request untouched.
    await page.fill("#rq-search", refB);
    await page.click("#rqFilters button[type=submit]");
    await page.waitForFunction((r) => { const rows = document.querySelectorAll("#rqList tr"); return rows.length === 1 && rows[0].textContent.includes(r); }, refB);
    assert.match(await page.textContent("#rqList"), /Conflict: the time is no longer free/);
    await page.click("#rqList tr button");
    await page.waitForFunction((r) => document.getElementById("rq-detail-title").textContent.includes(r), refB);
    assert.match(await page.textContent("#rqConflicts"), /Conflict: recording session MRK-/);
    await page.fill("#rq-name", "Second Band");
    await page.click("#rqBookingForm button[type=submit]");
    await page.waitForFunction(() => /Nothing was changed: the request is still open/.test(document.getElementById("rqDetailStatus").textContent));
    assert.equal((await pool.query("select status from booking_requests where reference = $1", [refB])).rows[0].status, "prepared", "not declined automatically");
    await page.click('#rqActions button:has-text("Decline")');
    await page.waitForFunction(() => /^Declined\./.test(document.getElementById("rqDetailStatus").textContent));
    const declined = (await pool.query("select status, staff_note, decided_by from booking_requests where reference = $1", [refB])).rows[0];
    assert.deepEqual(declined, { status: "declined", staff_note: "Time taken", decided_by: "admin" });
    page.off("dialog", answer);
    assert.deepEqual(page.errors, []);
  });

  await t.test("sign out ends the session, also for a copy of the old cookie", async () => {
    const before = (await page.context().cookies()).filter((c) => c.name.startsWith("__Host-mrkll_"));
    await page.click("#adminLogout");
    await page.waitForSelector("#adminLogin:not([hidden])");
    assert.match(await page.textContent("#adminStatus"), /Signed out/);
    assert.deepEqual((await page.context().cookies()).filter((c) => c.name.startsWith("__Host-mrkll_")), [], "both cookies cleared");
    const r = await page.evaluate(() => fetch("/api/admin/agenda?from=2027-01-01&to=2027-01-02").then((x) => x.status));
    assert.equal(r, 401);
    // someone who copied the cookie before the sign-out cannot use it
    await page.context().addCookies(before);
    const replay = await page.evaluate(() => fetch("/api/admin/agenda?from=2027-01-01&to=2027-01-02").then((x) => x.status));
    assert.equal(replay, 401);
    await page.context().close();
  });

  await t.test("mobile (390×844): usable, no horizontal overflow", async () => {
    const m = await open(server.base, { width: 390, height: 844 });
    await signIn(m);
    await m.waitForSelector("#adminApp:not([hidden])");
    for (const name of ["overview", "pending", "approved", "settings", "calendar"]) {
      await tab(m, name);
      assert.ok(await m.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no horizontal scroll (${name})`);
    }
    await m.click("#agAdd");
    assert.ok(await m.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "no horizontal scroll");
    const box = await m.$eval("#agReview", (b) => b.getBoundingClientRect().height);
    assert.ok(box >= 44, "tap target");
    assert.deepEqual(m.errors, []);
    await m.context().close();
  });
});
