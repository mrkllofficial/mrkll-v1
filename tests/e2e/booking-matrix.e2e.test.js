"use strict";

// The booking matrix: EVERY public service and package, in a real browser,
// against the real SQL schema and the real API handlers, from the page to
// the database and back through the staff area.
//
//   Recording Starter / Pro / Legend   checkout.html?package=…
//   Studio Rental 2 h / 4 h / 6 h / Full day   studio-rental.html
//   Mix B+V / Mix Stems / Mastering / Mix+Master B+V / Mix+Master Stems   order.html?service=…
//
// For each one: page opens → package selected → price shown (catalogue,
// one final price) → date → live availability → time → form → "Continue on
// WhatsApp" → the whole request written out for the official number
// (nothing sent to our server, no e-mail). The staff side is then checked
// with the same request registered through the request API (unchanged; the
// public pages no longer call it for these services): row in
// booking_requests (kind, service, price snapshot, duration) → listed in
// the staff area (real login, session and CSRF) → confirmed (availability
// checked again at that moment) or declined. It also checks the rules that tie the journeys together:
// a request never blocks the calendar, a confirmed booking blocks the
// shared room for Recording AND Rental (with the 30-minute buffer), an
// overlapping request cannot be confirmed, and the price drift of a
// database without migration 16 (pro €119.89 stored) keeps the calendar open
// with the catalogue price. WhatsApp is never contacted (window.open is
// recorded); no e-mail leaves (fake Brevo); Google Drive is simulated.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createPool, createPgRepository } = require("../helpers/pg-repository");
const { startTestServer } = require("../helpers/test-server");
const { createFakeDrive } = require("../helpers/fake-drive");
const auth = require("../../api/_lib/admin-auth");
const catalog = require("../../api/_lib/catalog");

const DB_URL = process.env.TEST_DATABASE_URL;
let chromium = null;
try {
  ({ chromium } = require("playwright"));
} catch {
  chromium = null;
}

const euro = (cents) => (cents % 100 === 0 ? `€${cents / 100}` : `€${(cents / 100).toFixed(2)}`);
const waLib = require("../../js/whatsapp.js");
// "15:00" + 360 minutes → "21:00": the end time the customer saw.
const endOf = (start, minutes) => {
  const m = Number(start.slice(0, 2)) * 60 + Number(start.slice(3)) + minutes;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};
const REF = /MRK-R-[0-9A-HJKMNP-TV-Z]{8}/;

const RECORDING = [
  { id: "starter", name: "Recording Starter", minutes: 120, gross: 6900, start: "10:00" },
  { id: "pro", name: "Recording Pro", minutes: 240, gross: 12900, start: "12:30" },
  { id: "legend", name: "Recording Legend", minutes: 360, gross: 17900, start: "15:00" },
];
const RENTAL = [
  { id: "2", minutes: 120, gross: 3900, label: "2 hours", start: "10:00" },
  { id: "4", minutes: 240, gross: 7500, label: "4 hours", start: "12:30" },
  { id: "6", minutes: 360, gross: 10900, label: "6 hours", start: "10:00" },
  { id: "day", minutes: 480, gross: 13900, label: "Full day (8 hours)", start: "11:00" },
];
const MIX = [
  { id: "mix-bv", name: "Mix — Beat + Vocals", gross: 8900 },
  { id: "mix-stems", name: "Mix — Full Stems", gross: 14900 },
  { id: "master", name: "Mastering", gross: 4900 },
  { id: "mixmaster-bv", name: "Mix + Master — Beat + Vocals", gross: 11900 },
  { id: "mixmaster-stems", name: "Mix + Master — Full Stems", gross: 17900 },
];

test("booking matrix: every service and package, browser → database → staff", { skip: (!DB_URL && "TEST_DATABASE_URL not set") || (!chromium && "playwright not installed") }, async (t) => {
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const owner = new (require("pg").Pool)({ connectionString: DB_URL, max: 1 }); // the API role cannot delete requests
  const PASSWORD = "e2e booking matrix staff password";
  const admin = { passwordHash: await auth.hashPassword(PASSWORD, { N: 16384 }), secret: "matrix-e2e-".repeat(4) };
  // Upload portal off, as in the first public version: MRKLL sends the link for the files on WhatsApp.
  const orders = { drive: createFakeDrive(), linkSecret: "matrix-order-link-secret-0123456789abcdef", uploadPortal: false };
  const server = await startTestServer({ repository: repo, admin, orders, requests: { minFillMs: 0 } });
  const browser = await chromium.launch();
  const startedAt = new Date();
  const base = server.base.replace("127.0.0.1", "localhost"); // Secure cookies kept, as on HTTPS

  t.after(async () => {
    await browser.close();
    await server.close();
    await owner.query("update packages set price_cents = 12900 where id = 'pro'"); // in case a check stopped half-way
    await owner.query("update mix_orders set request_id = null where created_at >= $1", [startedAt]);
    await owner.query("update booking_requests set booking_id = null, mix_order_id = null, status = 'cancelled', decided_at = coalesce(decided_at, now()) where created_at >= $1", [startedAt]);
    await owner.query("delete from booking_requests where created_at >= $1", [startedAt]);
    await owner.query("delete from mix_orders where created_at >= $1", [startedAt]);
    await owner.query("delete from bookings where created_at >= $1", [startedAt]);
    await owner.end();
    await pool.end();
  });

  // Free open days (Monday–Saturday, no holiday or closure, nothing booked),
  // at least 3 days ahead (the 24-hour notice never interferes): one per
  // calendar package, so each confirmation is checked on its own day.
  const freeDays = (await owner.query(
    `select d::text as day from (select (now() at time zone 'Europe/Madrid')::date + i as d from generate_series(3, 85) i) x
      where extract(isodow from d) between 1 and 6
        and not exists (select 1 from blackout_periods bp
                        where bp.period && tstzrange(d::timestamp at time zone 'Europe/Madrid', (d + 1)::timestamp at time zone 'Europe/Madrid'))
        and not exists (select 1 from bookings b where b.status in ('pending_payment','confirmed','needs_review')
                        and b.during && tstzrange(d::timestamp at time zone 'Europe/Madrid', (d + 1)::timestamp at time zone 'Europe/Madrid'))
      order by d`)).rows.map((r) => r.day);
  assert.ok(freeDays.length >= 10, `enough free days in the 90-day window (${freeDays.length})`);
  const dayFor = {};
  [...RECORDING.map((p) => `rec:${p.id}`), ...RENTAL.map((p) => `rent:${p.id}`), "drift"].forEach((k, i) => { dayFor[k] = freeDays[i]; });

  let ip = 0;
  async function open(url, viewport = { width: 1280, height: 900 }) {
    ip += 1;
    const context = await browser.newContext({ viewport, extraHTTPHeaders: { "x-real-ip": `198.18.40.${ip}` } });
    // WhatsApp opens only from the customer's own click: recorded, never followed.
    await context.addInitScript(() => {
      window.__opened = [];
      window.open = function (u) { window.__opened.push(String(u)); return null; };
    });
    await context.route(/^https:\/\/(wa\.me|api\.whatsapp\.com)\//, (r) => r.fulfill({ contentType: "text/html", body: "<!doctype html><title>WhatsApp</title>" }));
    const page = await context.newPage();
    page.errors = [];
    page.on("pageerror", (e) => page.errors.push(e.message));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) page.errors.push(m.text()); });
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    await page.goto(`${base}/${url}`);
    return page;
  }

  // Availability exactly as the public API serves it to the browser.
  const availability = async (pkg, date) => {
    const r = await fetch(`${base}/api/availability?package=${pkg}&month=${date.slice(0, 7)}`);
    assert.equal(r.status, 200);
    const json = await r.json();
    return { json, day: json.days.find((d) => d.date === date) };
  };
  const slotFree = async (pkg, date, start) => {
    const { day } = await availability(pkg, date);
    const s = day && day.slots.find((x) => x.start === start);
    return Boolean(s && s.available);
  };
  const requestRow = async (reference) => (await owner.query("select * from booking_requests where reference = $1", [reference])).rows[0];

  // The page's last WhatsApp message (recorded, never followed), checked
  // for the official number; then nothing sent to our server or e-mailed.
  async function whatsappMessage(page, statusSel, apiCalls, mailsBefore) {
    await page.waitForSelector(`${statusSel} [data-request-final=whatsapp]`);
    const opened = await page.evaluate(() => window.__opened);
    assert.equal(opened.length, 1, "WhatsApp opened once, from the customer's press");
    const u = new URL(opened[0]);
    assert.equal(u.origin + u.pathname, "https://wa.me/34644624313");
    assert.deepEqual(apiCalls.filter((c) => !/\/api\/availability/.test(c)), [], "nothing sent to our server");
    assert.equal(server.log.requestMail.length, mailsBefore, "no e-mail");
    return u.searchParams.get("text");
  }
  const watch = (page) => { const calls = []; page.on("request", (r) => { if (new URL(r.url()).pathname.startsWith("/api/")) calls.push(r.url()); }); return calls; };
  // The same request registered through the request API, for the staff checks.
  let apiIp = 0;
  async function register(body) {
    apiIp += 1;
    const r = await fetch(`${base}/api/contact?op=request`, {
      method: "POST", headers: { "content-type": "application/json", origin: base, "x-real-ip": `198.18.42.${apiIp}` },
      body: JSON.stringify({ people: "2", clientRef: `Wmatrix${Date.now()}x${apiIp}`, website: "", elapsedMs: 6000, name: "Matrix Test", email: "matrix@example.com", ...body }),
    });
    const json = await r.json();
    assert.equal(r.status, 200, JSON.stringify(json));
    assert.match(json.reference, REF);
    return json.reference;
  }

  // ---- staff: real login through the page, then the real staff API with the session and CSRF cookies ----
  let staff = null;
  const staffApi = (path, body) => staff.evaluate(async ({ path, body }) => {
    const csrf = (document.cookie.match(/(?:^|; )__Host-mrkll_csrf=([^;]+)/) || [])[1] || "";
    const r = await fetch(path, body === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json", "x-csrf-token": decodeURIComponent(csrf) }, body: JSON.stringify(body),
    });
    return { status: r.status, json: await r.json().catch(() => null) };
  }, { path, body });

  await t.test("staff signs in (username + password) for the checks below", async () => {
    staff = await open("admin");
    await staff.waitForSelector("#adminLogin:not([hidden])");
    await staff.fill("#al-username", "admin");
    await staff.fill("#al-password", PASSWORD);
    await staff.click("#adminLoginForm button[type=submit]");
    await staff.waitForSelector("#adminLogin", { state: "hidden" });
    const list = await staffApi("/api/admin/agenda?view=requests&status=open");
    assert.equal(list.status, 200, JSON.stringify(list.json));
  });

  const listed = async (reference) => {
    const r = await staffApi(`/api/admin/agenda?view=requests&q=${encodeURIComponent(reference)}`);
    assert.equal(r.status, 200);
    return r.json.items.find((i) => i.reference === reference);
  };

  // Calendar journeys: moves to the month of `date` one step at a time —
  // each step waits for that month to be drawn, so fast clicks never
  // overshoot — and picks the day.
  async function goToDay(page, { days, next, idle }, date) {
    const shown = () => page.$$eval(`${days} [data-date]`, (els) => (els.length ? els[Math.floor(els.length / 2)].dataset.date.slice(0, 7) : ""));
    for (let i = 0; i < 5; i++) {
      const month = await shown();
      if (month >= date.slice(0, 7)) break;
      await page.click(next);
      await page.waitForFunction(({ days, month }) => {
        const els = document.querySelectorAll(`${days} [data-date]`);
        return els.length && els[Math.floor(els.length / 2)].dataset.date.slice(0, 7) > month;
      }, { days, month });
      await idle();
    }
    await page.click(`${days} [data-date="${date}"]`);
  }

  // The calendar opens on the current month. In its last days a long
  // package can have no bookable date left there (24-hour notice): the
  // calendar then says so ("empty") and the next month must be ready.
  async function readyMonth(page, idle, next = "#nextMonth") {
    let state = await page.getAttribute(".calendar-panel", "data-state");
    if (state === "empty") {
      const today = new Date();
      const lastDay = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0)).getUTCDate();
      assert.ok(lastDay - today.getUTCDate() <= 3, "no bookable date left this month only in its last days");
      const before = await page.$eval("#monthTitle", (e) => e.textContent);
      await page.click(next);
      await page.waitForFunction((b) => document.querySelector("#monthTitle").textContent !== b, before);
      await idle();
      state = await page.getAttribute(".calendar-panel", "data-state");
    }
    assert.equal(state, "ready");
  }

  const results = [];

  // ------------------------------------------------------------ Recording
  for (const p of RECORDING) {
    await t.test(`Recording ${p.id}: price, date, live slots, time, request registered, listed, confirmed`, async () => {
      const date = dayFor[`rec:${p.id}`];
      const page = await open(`checkout.html?package=${p.id}`, { width: 390, height: 844 });
      const idle = () => page.waitForFunction(() => {
        const el = document.querySelector(".calendar-panel");
        return el && !el.classList.contains("is-loading") && document.querySelectorAll("#calendarDays [data-date]").length > 0;
      });
      await idle();
      await readyMonth(page, idle);
      assert.equal(await page.getAttribute(`[data-package="${p.id}"]`, "aria-pressed"), "true", "package selected");
      assert.equal((await page.textContent("#package-name")).trim(), p.name);
      assert.equal((await page.textContent("#package-price")).trim(), euro(p.gross), "catalogue price");
      await goToDay(page, { days: "#calendarDays", next: "#nextMonth", idle }, date);
      assert.ok(await page.$$eval("#timeSlots .slot:not([disabled])", (e) => e.length) > 0, "live availability loaded");
      await page.click(`#timeSlots [data-start="${p.start}"]`);
      await page.fill("#rq-name", "Matrix Test");
      await page.fill("#rq-email", "matrix@example.com");
      await page.fill("#rq-phone", "+34 600 000 000");
      await page.fill("#rq-notes", `Matrix ${p.id}`);
      const calls = watch(page);
      const mailsBefore = server.log.requestMail.length;
      await page.click("#continueBtn");
      const text = await whatsappMessage(page, "#requestStatus", calls, mailsBefore);
      // Exactly what was chosen: package, duration, date, start and end, price.
      for (const line of [
        `I've chosen ${p.name}: ${p.minutes / 60} hours on ${waLib.longDate(date)}, from ${p.start} to ${endOf(p.start, p.minutes)} (Barcelona time), for 1 person.`,
        `The price is ${euro(p.gross)}.`, `Notes:\nMatrix ${p.id}`, "\n\nMatrix Test\nmatrix@example.com · +34 600 000 000"]) {
        assert.ok(text.includes(line), `message has: ${line}\n---\n${text}`);
      }
      assert.doesNotMatch(text, /MRK-|Reference:|undefined|null|NaN/);
      assert.match(await page.textContent("#requestStatus"), /It is not a booking/);
      assert.deepEqual(page.errors, []);
      await page.context().close();
      const reference = await register({ kind: "recording", serviceId: p.id, date, time: p.start });

      const row = await requestRow(reference);
      assert.deepEqual([row.kind, row.service_id, row.gross_cents, row.duration_minutes, row.status],
        ["recording", p.id, p.gross, p.minutes, "prepared"]);
      assert.equal(row.net_cents + row.vat_cents, row.gross_cents, "bookkeeping split adds up to the price shown");
      assert.equal(row.vat_cents, catalog.recordingPrice(p.id).taxCents, "bookkeeping split from the catalogue");
      assert.equal(await slotFree(p.id, date, p.start), true, "a request does not block the calendar");

      const item = await listed(reference);
      assert.ok(item, "visible to staff");
      const ok = await staffApi("/api/admin/agenda", { action: "request_confirm", id: row.id, name: "Matrix Test", email: "matrix@example.com", shortNotice: false });
      assert.equal(ok.status, 200, JSON.stringify(ok.json));
      assert.equal(ok.json.request.status, "confirmed");
      assert.equal(ok.json.request.booking.priceCents, p.gross, "booked at the request price");
      const b = (await owner.query("select status, price_cents, extract(epoch from ends_at - starts_at)::int / 60 as minutes, extract(epoch from blocked_until - ends_at)::int / 60 as buffer from bookings where id = $1", [ok.json.request.booking.id])).rows[0];
      assert.deepEqual(b, { status: "confirmed", price_cents: p.gross, minutes: p.minutes, buffer: 30 });
      assert.equal(await slotFree(p.id, date, p.start), false, "now taken in the calendar");
      results.push({ service: `Recording ${p.id}`, reference, price: euro(p.gross), confirmed: true });
    });
  }

  await t.test("shared room: a confirmed Recording Starter blocks the same time for Studio Rental, with the 30-minute buffer", async () => {
    const date = dayFor["rec:starter"]; // Starter booked 10:00–12:00, then 30 minutes buffer
    const { day: rent2 } = await availability("starter", date);
    assert.equal(rent2.slots.find((s) => s.start === "10:00").available, false, "rental 2 h (same slots) blocked");
    const { day: rent4 } = await availability("pro", date);
    assert.equal(rent4.slots.find((s) => s.start === "10:00").available, false, "rental 4 h overlapping blocked");
    assert.equal(rent4.slots.find((s) => s.start === "12:30").available, true, "12:30 free: 12:00 end + 30-minute buffer");
    const { rows } = await owner.query(
      `select extract(epoch from ends_at - starts_at)::int / 60 as len, extract(epoch from blocked_until - ends_at)::int / 60 as buffer
         from bookings where status = 'confirmed' and starts_at = (($1::date + '10:00'::time) at time zone 'Europe/Madrid')`, [date]);
    assert.deepEqual(rows, [{ len: 120, buffer: 30 }], "a 2-hour booking, then the room is held 30 minutes more");
  });

  // --------------------------------------------------------------- Rental
  for (const p of RENTAL) {
    await t.test(`Studio Rental ${p.label}: price, date, live slots, time, request registered, listed, confirmed`, async () => {
      const date = dayFor[`rent:${p.id}`];
      const page = await open("studio-rental.html", { width: 1280, height: 900 });
      await page.click(`#rentalCalendar [data-duration='${p.id}']`);
      assert.equal(await page.getAttribute(`#rentalCalendar [data-duration='${p.id}']`, "aria-pressed"), "true");
      // Loaded (in the last days of a month a long rental can have no free date left in it: goToDay moves on).
      const idle = () => page.waitForFunction(() => !document.querySelector("#rentalCalendar").classList.contains("is-loading")
        && document.querySelectorAll("#rtCalendarDays .calendar-day").length > 0);
      await idle();
      assert.equal(await page.textContent("#rtSumPrice"), euro(p.gross), "approved rental price");
      assert.equal(await page.textContent("#rtSumDuration"), p.label);
      await goToDay(page, { days: "#rtCalendarDays", next: "#rtNextMonth", idle }, date);
      if (p.id === "day") {
        await page.fill("#rt-other-time", p.start); // a full day: the start time is chosen, confirmed by MRKLL
      } else {
        assert.ok(await page.locator("#rtTimeSlots .slot:not([disabled])").count() > 0, "live availability loaded");
        await page.locator("#rtTimeSlots .slot:not([disabled])", { hasText: `${p.start} –` }).click();
      }
      await page.fill("#rt-name", "Matrix Test");
      await page.fill("#rt-email", "matrix@example.com");
      await page.selectOption("#rt-people", "4");
      await page.fill("#rt-message", `Matrix rental ${p.id}, four people.`);
      await page.check("#rt-ack");
      const calls = watch(page);
      const mailsBefore = server.log.requestMail.length;
      await page.click("#rentalForm button[type=submit]");
      const text = await whatsappMessage(page, "#rtFormStatus", calls, mailsBefore);
      const length = p.id === "day" ? "the full-day rental (8 hours)" : `the ${p.id}-hour rental`;
      for (const line of [
        `Would it be possible on ${waLib.longDate(date)}, from ${p.start} to ${endOf(p.start, p.minutes)} (Barcelona time)? That's ${length}, for 4 people`,
        `The price on the website is ${euro(p.gross)}.`, `About my session:\nMatrix rental ${p.id}, four people.`, "\n\nMatrix Test\nmatrix@example.com"]) {
        assert.ok(text.includes(line), `message has: ${line}\n---\n${text}`);
      }
      assert.doesNotMatch(text, /MRK-|Reference:|undefined|null|NaN/);
      assert.deepEqual(page.errors, []);
      await page.context().close();
      const reference = await register({ kind: "rental", serviceId: p.id, date, time: p.start, people: "4" });

      const row = await requestRow(reference);
      assert.deepEqual([row.kind, row.service_id, row.gross_cents, row.duration_minutes, row.status],
        ["rental", p.id, p.gross, p.minutes, "prepared"]);
      assert.equal(row.net_cents + row.vat_cents, row.gross_cents);
      const pkg = { "2": "starter", "4": "pro", "6": "legend", day: "legend" }[p.id];
      if (p.id !== "day") assert.equal(await slotFree(pkg, date, p.start), true, "a request does not block the calendar");

      assert.ok(await listed(reference), "visible to staff");
      const ok = await staffApi("/api/admin/agenda", { action: "request_confirm", id: row.id, name: "Matrix Test", shortNotice: false });
      assert.equal(ok.status, 200, JSON.stringify(ok.json));
      assert.equal(ok.json.request.booking.priceCents, p.gross);
      const b = (await owner.query("select extract(epoch from ends_at - starts_at)::int / 60 as minutes, extract(epoch from blocked_until - ends_at)::int / 60 as buffer from bookings where id = $1", [ok.json.request.booking.id])).rows[0];
      assert.deepEqual(b, { minutes: p.minutes, buffer: 30 }, "booked for the requested length, plus the 30-minute buffer");
      // The room is shared: the rental now blocks Recording at that time too.
      assert.equal(await slotFree(pkg, date, p.start), false, "Recording blocked by the rental");
      results.push({ service: `Rental ${p.id}`, reference, price: euro(p.gross), confirmed: true });
    });
  }

  await t.test("an overlapping request is registered but cannot be confirmed (availability checked again); it can be declined", async () => {
    const date = dayFor["rent:4"]; // 12:30–16:30 rented
    const page = await open("checkout.html?package=starter");
    const idle = () => page.waitForFunction(() => {
      const el = document.querySelector(".calendar-panel");
      return el && !el.classList.contains("is-loading") && document.querySelectorAll("#calendarDays [data-date]").length > 0;
    });
    await idle();
    await goToDay(page, { days: "#calendarDays", next: "#nextMonth", idle }, date);
    assert.equal(await page.isDisabled('#timeSlots [data-start="12:30"]'), true, "the taken time is shown as unavailable");
    await page.context().close();
    // A customer can still register that time (e.g. from an old tab): the
    // server stores it, staff cannot confirm it.
    const r = await fetch(`${base}/api/contact?op=request`, {
      method: "POST", headers: { "content-type": "application/json", origin: base, "x-real-ip": "198.18.41.1" },
      body: JSON.stringify({ kind: "recording", serviceId: "starter", date, time: "12:30", people: "2", clientRef: `Wmatrix${Date.now()}`, website: "", elapsedMs: 6000, name: "Late Customer", email: "late@example.com" }),
    });
    assert.equal(r.status, 200);
    const { reference } = await r.json();
    const row = await requestRow(reference);
    const clash = await staffApi("/api/admin/agenda", { action: "request_confirm", id: row.id, name: "Late", shortNotice: false });
    assert.equal(clash.status, 409);
    assert.equal(clash.json.error.code, "AGENDA_CONFLICT");
    assert.equal((await requestRow(reference)).status, "prepared", "left open, not declined automatically");
    const d = await staffApi("/api/admin/agenda", { action: "request_status", id: row.id, status: "declined", note: "Time taken" });
    assert.equal(d.status, 200);
    assert.equal((await requestRow(reference)).status, "declined");
  });

  // ---------------------------------------------------------- Mix & Master
  for (const p of MIX) {
    await t.test(`Mix & Master ${p.id}: price, form, request registered, listed, confirmed as an order without payment`, async () => {
      const page = await open(`order.html?service=${p.id}`, { width: 390, height: 844 });
      assert.equal(await page.textContent("#sumTotal"), euro(p.gross), "final price");
      assert.equal(await page.$("#sumNet, #sumVat"), null, "the total only, no breakdown");
      assert.doesNotMatch(await page.textContent("main"), /\bVAT\b|\bIVA\b/i);
      await page.fill("#of-name", "Matrix Test");
      await page.fill("#of-email", "matrix@example.com");
      await page.fill("#of-track", `Matrix ${p.id}`);
      await page.fill("#of-artist", "Matrix");
      await page.check("#of-terms");
      const calls = watch(page);
      const mailsBefore = server.log.requestMail.length;
      await page.click("#orderPay");
      const text = await whatsappMessage(page, "#orderStatus", calls, mailsBefore);
      for (const line of [`Price: ${euro(p.gross)}`, `Track title: Matrix ${p.id}`, "Artist: Matrix", "\n\nMatrix Test\nmatrix@example.com"]) {
        assert.ok(text.includes(line), `message has: ${line}\n---\n${text}`);
      }
      assert.doesNotMatch(text, /MRK-|Reference:|undefined|null|NaN/);
      assert.doesNotMatch(await page.textContent("#orderStatus"), /\bpaid\b|payment (received|confirmed)/i);
      assert.deepEqual(page.errors, []);
      await page.context().close();
      const reference = await register({ kind: "mix", serviceId: p.id, variant: `matrix ${p.id}` });

      const row = await requestRow(reference);
      assert.deepEqual([row.kind, row.service_id, row.gross_cents, row.starts_at, row.status], ["mix", p.id, p.gross, null, "prepared"]);
      const item = await listed(reference);
      assert.ok(item, "visible to staff");
      const ok = await staffApi("/api/admin/orders", {
        action: "confirm_request", requestId: row.id, serviceId: p.id, name: "Matrix Test", email: "matrix@example.com",
        track: `Matrix ${p.id}`, sendEmail: false, totalCents: row.gross_cents,
      });
      assert.equal(ok.status, 200, JSON.stringify(ok.json));
      assert.equal(ok.json.order.status, "confirmed");
      assert.equal(ok.json.order.paymentMethod, "manual");
      assert.equal(ok.json.order.paidAt, null, "never marked as paid");
      assert.equal(ok.json.request.status, "confirmed");
      assert.deepEqual([ok.json.uploadUrl, ok.json.filesBy], [null, "whatsapp"], "no website upload link: the files link is sent on WhatsApp");
      results.push({ service: `Mix ${p.id}`, reference, price: euro(p.gross), confirmed: true });
    });
  }

  // ------------------------------------------- price drift (migration 16 missing)
  await t.test("price drift (Pro stored at €119.89, migration 16 not applied): calendar open, catalogue price, request at €129", async () => {
    await owner.query("update packages set price_cents = 11989 where id = 'pro'");
    try {
      const date = dayFor.drift;
      const api = await availability("pro", date);
      assert.deepEqual([api.json.package.bookableOnline, api.json.package.requestable, api.json.package.priceCents], [false, true, 12900]);
      const page = await open("checkout.html?package=pro", { width: 390, height: 844 });
      const idle = () => page.waitForFunction(() => {
        const el = document.querySelector(".calendar-panel");
        return el && !el.classList.contains("is-loading") && document.querySelectorAll("#calendarDays [data-date]").length > 0;
      });
      await idle();
      assert.equal(await page.getAttribute(".calendar-panel", "data-state"), "ready", "not paused");
      assert.doesNotMatch(await page.textContent("#calendarStatusText"), /paused while we update our prices/);
      assert.equal((await page.textContent("#package-price")).trim(), "€129");
      await goToDay(page, { days: "#calendarDays", next: "#nextMonth", idle }, date);
      await page.click('#timeSlots [data-start="10:00"]');
      await page.fill("#rq-name", "Matrix Drift");
      await page.fill("#rq-email", "matrix@example.com");
      const calls = watch(page);
      const mailsBefore = server.log.requestMail.length;
      await page.click("#continueBtn");
      const text = await whatsappMessage(page, "#requestStatus", calls, mailsBefore);
      assert.ok(text.includes("The price is €129.") && !text.includes("€119.89"), "the catalogue price in the message");
      assert.deepEqual(page.errors, []);
      await page.context().close();
      const reference = await register({ kind: "recording", serviceId: "pro", date, time: "10:00" });
      const row = await requestRow(reference);
      assert.equal(row.gross_cents, 12900, "the catalogue price, never the stale stored one");
      const ok = await staffApi("/api/admin/agenda", { action: "request_confirm", id: row.id, name: "Matrix Drift", shortNotice: false });
      assert.equal(ok.status, 200, JSON.stringify(ok.json));
      assert.equal(ok.json.request.booking.priceCents, 12900, "confirmed at €129 even with the stale stored price");
      // Online payment (switched off) would charge the stored amount: refused while it differs.
      const pay = await fetch(`${base}/api/create-checkout-session`, {
        method: "POST", headers: { "content-type": "application/json", origin: base, "x-real-ip": "198.18.41.2" },
        body: JSON.stringify({ packageId: "pro", date, time: "17:30", name: "X", email: "x@example.com" }),
      });
      assert.notEqual(pay.status, 200, "no online payment with a stored price that differs");
    } finally {
      await owner.query("update packages set price_cents = 12900 where id = 'pro'");
    }
  });

  await t.test("the staff area lists the matrix requests with their prices", async () => {
    await staff.goto(`${base}/admin#pending`);
    await staff.waitForSelector('.admin-panel[data-panel="pending"]:not([hidden])');
    await staff.click('[data-rq-status="confirmed"]');
    for (const r of results.slice(0, 3)) {
      await staff.fill("#rq-search", r.reference);
      await staff.click("#rqFilters button[type=submit]");
      await staff.waitForFunction((ref) => { const rows = document.querySelectorAll("#rqList tr"); return rows.length === 1 && rows[0].textContent.includes(ref); }, r.reference);
      assert.ok((await staff.textContent("#rqList")).includes(r.price), `${r.service} shows ${r.price}`);
    }
    assert.equal(results.length, 12, "all 12 packages went through");
    await staff.context().close();
  });
});
