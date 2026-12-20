"use strict";

// Browser tests (Chromium via Playwright) of checkout.html with the real API
// handlers and the real SQL schema. The page ends in a WhatsApp booking
// request in two steps — registered on the server (reference MRK-R-…, no
// personal data), then a final summary with a real "Continue to WhatsApp" link — with no hold and no
// payment. WhatsApp itself is never contacted: wa.me is answered by a local route.
// (The internal Stripe checkout, switched off for the public site, is still
// exercised through its API by "a tampered request cannot change the price".)

const test = require("node:test");
const assert = require("node:assert/strict");
const { createPool, createPgRepository } = require("../helpers/pg-repository");
const { startTestServer } = require("../helpers/test-server");
const time = require("../../api/_lib/time");
const core = require("../../js/booking-core");

const DB_URL = process.env.TEST_DATABASE_URL;
let chromium = null;
try {
  ({ chromium } = require("playwright"));
} catch {
  chromium = null;
}

const GRID = {
  starter: ["10:00", "12:30", "15:00", "17:30", "20:00"],
  pro: ["10:00", "12:30", "15:00", "17:30"],
  legend: ["10:00", "12:30", "15:00"],
};

test("checkout page in a real browser", { skip: (!DB_URL && "TEST_DATABASE_URL not set") || (!chromium && "playwright not installed") }, async (t) => {
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const server = await startTestServer({ repository: repo, requests: { minFillMs: 0 } });
  const browser = await chromium.launch();
  const startedAt = new Date();
  const today = time.todayIn("Europe/Madrid");
  const used = new Set();

  t.after(async () => {
    await browser.close();
    await server.close();
    await pool.query("delete from bookings where created_at >= $1", [startedAt]);
    const owner = new (require("pg").Pool)({ connectionString: DB_URL, max: 1 }); // the API role cannot delete requests
    await owner.query("delete from booking_requests where created_at >= $1 and status <> 'confirmed'", [startedAt]);
    await owner.end();
    await pool.end();
  });

  // Each context is a different customer (own IP), as the server limits
  // active holds per client IP (anti-abuse, verified separately below).
  let customer = 0;
  const newCustomer = (options = {}) => {
    customer += 1;
    return browser.newContext({ ...options, extraHTTPHeaders: { "x-real-ip": `198.18.0.${customer}` } });
  };

  // The site opts in to cross-document view transitions; the fake Stripe
  // page of the test server is same-origin and does not, so Chromium reports
  // the skipped transition there. Real Stripe is cross-origin (no transition
  // is attempted), so this message cannot occur live.
  const recordError = (page, e) => {
    if (/ViewTransition opt-in disabled/.test(e.message) && /\/__stripe\//.test(page.url())) return;
    page.errors.push(e.message);
  };

  // Records what the page asks the browser to open instead of opening it.
  const recordWindowOpen = () => {
    window.__opened = [];
    window.open = function (url, target, features) { window.__opened.push({ url: String(url), target, features }); return null; };
  };
  const opened = (page) => page.evaluate(() => window.__opened);
  const decodeWa = (link) => {
    const u = new URL(link);
    return { origin: u.origin, path: u.pathname, keys: [...u.searchParams.keys()], text: u.searchParams.get("text") };
  };

  async function openPage({ width = 1280, height = 900, pkg = "pro", stubOpen = true } = {}) {
    const context = await newCustomer({ viewport: { width, height } });
    if (stubOpen) await context.addInitScript(recordWindowOpen);
    const page = await context.newPage();
    page.apiCalls = [];
    page.on("request", (r) => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/")) page.apiCalls.push(`${r.method()} ${u.pathname}`); });
    // Fonts come from Google; not needed for these checks (and keeps tests offline).
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    page.errors = [];
    page.on("pageerror", (e) => recordError(page, e));
    await page.goto(`${server.base}/checkout.html?package=${pkg}`);
    await idle(page);
    return page;
  }

  const idle = (page) => page.waitForFunction(() => {
    const p = document.querySelector(".calendar-panel");
    return p && !p.classList.contains("is-loading") && document.querySelectorAll("#calendarDays [data-date]").length > 0;
  });

  // Picks a day (and optionally a start) still free and not used by another test.
  async function pickSlot(page, start) {
    for (let i = 0; i < 4; i++) {
      const dates = await page.$$eval("#calendarDays [data-date]:not([disabled])", (els) => els.map((e) => e.dataset.date));
      for (const date of dates) {
        if (date <= time.addDays(today, 2)) continue;
        await page.click(`[data-date="${date}"]`);
        const free = await page.$$eval("#timeSlots .slot:not([disabled])", (els) => els.map((e) => e.dataset.start));
        const choice = start ? free.find((s) => s === start) : free[0];
        if (choice && !used.has(`${date} ${choice}`)) {
          used.add(`${date} ${choice}`);
          await page.click(`#timeSlots [data-start="${choice}"]`);
          return { date, start: choice };
        }
      }
      if (await page.isDisabled("#nextMonth")) break;
      await page.click("#nextMonth");
      await idle(page);
    }
    throw new Error("no free slot found");
  }

  const bookingFor = async (date, start) => (await pool.query(
    "select * from bookings where starts_at = (($1::date + $2::time) at time zone 'Europe/Madrid') and created_at >= $3 order by created_at desc",
    [date, start, startedAt]
  )).rows;

  await t.test("initial state: current month, Pro package from the API, nothing selected", async () => {
    const page = await openPage();
    assert.equal((await page.textContent("#monthTitle")).trim(), core.monthLabel(today.slice(0, 7)));
    assert.equal(await page.isDisabled("#prevMonth"), true, "cannot go before the current month");
    assert.equal((await page.textContent("#package-name")).trim(), "Recording Pro");
    assert.equal((await page.textContent("#package-duration")).trim(), "4 Hours");
    assert.equal((await page.textContent("#package-price")).trim(), "€119.89");
    assert.equal((await page.textContent("#package-vat")).trim(), "VAT included: €99.08 net + €20.81 VAT 21 %", "the net and the VAT inside the final price");
    assert.equal(await page.getAttribute('[data-package="pro"]', "aria-pressed"), "true");
    assert.equal((await page.textContent("#selected-date")).trim(), "Not selected");
    assert.equal(await page.isDisabled("#continueBtn"), true);
    assert.equal((await page.textContent("#timeSlots")).trim(), "Select a date to see the available times.");

    // Every Sunday is closed; past days are not selectable.
    const states = await page.$$eval("#calendarDays [data-date]", (els) => els.map((e) => ({ date: e.dataset.date, cls: e.className, disabled: e.disabled })));
    for (const d of states) {
      const sunday = new Date(`${d.date}T12:00:00Z`).getUTCDay() === 0;
      if (d.date < today) assert.ok(d.disabled && /past-day/.test(d.cls), d.date);
      else if (sunday) assert.ok(d.disabled && /closed-day/.test(d.cls), d.date);
    }
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  await t.test("month navigation stays inside the 90-day window", async () => {
    const page = await openPage();
    const maxMonth = time.addDays(today, 90).slice(0, 7);
    const seen = [(await page.textContent("#monthTitle")).trim()];
    while (!(await page.isDisabled("#nextMonth"))) {
      await page.click("#nextMonth");
      await idle(page);
      seen.push((await page.textContent("#monthTitle")).trim());
      assert.ok(seen.length < 6, "bounded");
    }
    assert.equal(seen[seen.length - 1], core.monthLabel(maxMonth));
    // days after today + 90 are not bookable
    const late = await page.$$eval("#calendarDays [data-date]", (els) => els.filter((e) => /future-day/.test(e.className)).map((e) => e.dataset.date));
    for (const d of late) assert.ok(d > time.addDays(today, 90), d);
    assert.equal(await page.isDisabled("#prevMonth"), false);
    await page.click("#prevMonth");
    await idle(page);
    assert.equal((await page.textContent("#monthTitle")).trim(), seen[seen.length - 2]);
    await page.context().close();
  });

  await t.test("public holidays are shown as closed", async (st) => {
    const { rows } = await pool.query(
      `select (lower(period) at time zone 'Europe/Madrid')::date::text as day from blackout_periods
       where reason like 'Festiu %' and lower(period) > now() and lower(period) < now() + interval '89 days'
         and extract(isodow from (lower(period) at time zone 'Europe/Madrid')) <> 7 order by 1 limit 1`
    );
    if (!rows.length) return st.skip("no holiday in the window");
    const page = await openPage();
    while (!(await page.$(`[data-date="${rows[0].day}"]`))) {
      await page.click("#nextMonth");
      await idle(page);
    }
    const cell = await page.$(`[data-date="${rows[0].day}"]`);
    assert.match(await cell.getAttribute("class"), /closed-day/);
    assert.equal(await cell.isDisabled(), true);
    assert.match(await cell.getAttribute("aria-label"), /studio closed/);
    await page.context().close();
  });

  await t.test("changing the day clears the time; changing package reloads slots, price and duration", async () => {
    const page = await openPage();
    const { date } = await pickSlot(page);
    assert.equal(await page.isDisabled("#continueBtn"), false);

    // another day -> time cleared (old bug: the previous time stayed selected).
    // At least two days ahead: tomorrow can lose its long slots to the 24-hour
    // notice late in the day, which would make the check depend on the clock.
    const enabled = await page.$$eval("#calendarDays [data-date]:not([disabled])", (els) => els.map((e) => e.dataset.date));
    const other = enabled.find((x) => x !== date && x > time.addDays(today, 1)) || enabled.find((x) => x !== date);
    await page.click(`[data-date="${other}"]`);
    assert.equal((await page.textContent("#session-time")).trim(), "Not selected");
    assert.equal(await page.isDisabled("#continueBtn"), true);

    for (const [pkg, name, duration, price] of [["starter", "Recording Starter", "2 Hours", "€64.89"], ["legend", "Recording Legend", "6 Hours", "€169.89"], ["pro", "Recording Pro", "4 Hours", "€119.89"]]) {
      await page.click(`[data-package="${pkg}"]`);
      await idle(page);
      assert.equal(new URL(page.url()).searchParams.get("package"), pkg);
      assert.equal((await page.textContent("#package-name")).trim(), name);
      assert.equal((await page.textContent("#package-duration")).trim(), duration);
      assert.equal((await page.textContent("#package-price")).trim(), price);
      assert.equal((await page.textContent("#selected-date")).trim(), core.dateLabel(other), "date kept");
      const starts = await page.$$eval("#timeSlots .slot", (els) => els.map((e) => e.dataset.start));
      assert.deepEqual(starts, GRID[pkg], `${pkg} grid`);
      assert.equal(await page.isDisabled("#continueBtn"), true, "time must be chosen again");
    }
    await page.context().close();
  });

  async function fillContact(page, { name = "Ana López", email = "ana@example.com", phone = "", notes = "" } = {}) {
    await page.fill("#rq-name", name);
    await page.fill("#rq-email", email);
    await page.fill("#rq-phone", phone);
    await page.fill("#rq-notes", notes);
  }
  // Only the availability is read, plus the request registration (step 1).
  const notCalled = (page) => page.apiCalls.filter((c) => !/^GET \/api\/availability$|^POST \/api\/contact$/.test(c));
  const registrations = (page) => page.apiCalls.filter((c) => c === "POST /api/contact").length;
  // Step 1: "Register Request" → the final summary with the reference and
  // the "Continue to WhatsApp" link (step 2). Returns the link and the message.
  async function register(page) {
    await page.click("#continueBtn");
    await page.waitForSelector("#requestStatus [data-wa-open]");
    const href = await page.getAttribute("#requestStatus [data-wa-open]", "href");
    return { href, wa: decodeWa(href), state: await page.getAttribute("#requestStatus", "data-state"), status: await page.textContent("#requestStatus") };
  }
  const requestRow = async (reference) => (await pool.query("select * from booking_requests where reference = $1", [reference])).rows[0];

  await t.test("WhatsApp request: registered first (server reference), then WhatsApp opens from a real link with the whole request; nothing held or paid", async () => {
    const page = await openPage({ pkg: "legend", stubOpen: false });
    const context = page.context();
    await context.route(/^https:\/\/(wa\.me|api\.whatsapp\.com)\//, (r) => r.fulfill({ contentType: "text/html", body: "<!doctype html><title>WhatsApp</title>" }));
    const { date, start } = await pickSlot(page);
    const before = { create: server.log.create.length, contact: server.log.contact.length };
    await fillContact(page, { phone: "+34 600 000 000", notes: "Two vocalists.\nReference: an old soul track." });
    assert.equal((await page.textContent("#continueBtn")).trim(), "Register Request");
    // Before registration: no WhatsApp action and no message preview anywhere.
    assert.equal(await page.locator("a[href*='wa.me'], [data-wa-open], .wa-preview, .whatsapp-float").count(), 0, "no WhatsApp before the final step");
    const r = await register(page);
    assert.equal(r.state, "registered");
    const ref = /Request registered · (MRK-R-[0-9A-HJKMNP-TV-Z]{8})/.exec(r.status)[1];
    assert.match(r.status, /not a booking yet: nothing is reserved or charged until MRKLL confirms it[\s\S]*Last step: continue to WhatsApp and press Send/);
    assert.doesNotMatch(r.status, /(booking|session|request|time) (is|has been) (confirmed|reserved|booked)|(?<!not a )confirmed booking|payment (received|made)|has been paid/i, "never says the booking is confirmed or paid");
    // The final summary: service, package, date and time, duration, total with VAT, reference, status.
    const endTime = (await page.textContent("#session-time")).split("—")[1].trim();
    const rows = await page.$$eval("#requestStatus [data-request-summary] .request-final-row", (rs) => rs.map((x) => [x.querySelector("dt").textContent, x.querySelector("dd").textContent]));
    assert.deepEqual(rows, [
      ["Service", "Recording session with engineer"], ["Package", "Recording Legend"],
      ["Date and time", `${core.dateLabel(date)} · ${start} – ${endTime} (Barcelona time)`], ["Duration", "6 hours"],
      ["Total", "€169.89 (VAT included: €140.40 net + €29.49 VAT 21 %)"], ["Reference", ref], ["Status", "Awaiting MRKLL confirmation — not a booking yet"],
    ]);
    assert.equal((await page.textContent("#requestStatus [data-wa-open]")).trim(), "Continue to WhatsApp");
    assert.equal(await page.locator("a[href*='wa.me']").count(), 1, "one WhatsApp action, in the final step");
    assert.equal(await page.evaluate(() => window.__opened === undefined || window.__opened.length === 0), true, "WhatsApp is not opened by the page itself");
    // Step 2: the customer presses the link.
    const [popup] = await Promise.all([context.waitForEvent("page"), page.click("#requestStatus [data-wa-open]")]);
    await popup.waitForLoadState("domcontentloaded");
    assert.equal(popup.url(), r.href);
    const wa = decodeWa(popup.url());
    assert.equal(wa.origin, "https://wa.me");
    assert.equal(wa.path, "/34644136936", "the official number, exactly");
    assert.deepEqual(wa.keys, ["text"], "nothing but the message in the link");
    const end = (await page.textContent("#session-time")).split("—")[1].trim();
    for (const line of [
      "*BOOKING REQUEST — RECORDING SESSION*", `Reference: ${ref}`, "Service: Recording session with engineer", "Package: Recording Legend",
      `Date: ${core.dateLabel(date)}`, `Time: ${start} – ${end} (Barcelona time)`, "Duration: 6 hours", "Recording engineer: Included",
      "Total: €169.89 (VAT included)", "of which VAT (21 %): €29.49", "Net amount: €140.40", "Name: Ana López", "Email: ana@example.com", "Phone: +34 600 000 000",
      "*Notes*\nTwo vocalists.\nReference: an old soul track.", "No payment has been made.",
    ]) assert.ok(wa.text.includes(line), `message has: ${line}\n---\n${wa.text}`);
    // The server knows the request — and nothing personal about it.
    const row = await requestRow(ref);
    assert.equal(row.status, "prepared");
    assert.equal(row.kind, "recording");
    assert.equal(row.service_id, "legend");
    assert.equal(row.gross_cents, 16989);
    assert.ok(!JSON.stringify(row).match(/Ana|ana@|600 000|vocalists/), "no personal data stored with the request");
    // Nothing held, paid or e-mailed.
    assert.equal((await bookingFor(date, start)).length, 0, "no hold, no booking");
    assert.equal(server.log.create.length, before.create, "no Stripe session");
    assert.equal(server.log.contact.length, before.contact, "no e-mail request");
    assert.deepEqual(notCalled(page), [], "only the availability and the registration");
    assert.equal(registrations(page), 1);
    assert.doesNotMatch(page.url(), /Ana|ana@|600/, "no personal data in the page URL");
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
    assert.doesNotMatch(stored, /Ana|ana@|600 000/, "no personal data in browser storage");
    // The time stays free for everyone: a request blocks nothing.
    await page.reload();
    await idle(page);
    while (!(await page.$(`[data-date="${date}"]`))) { await page.click("#nextMonth"); await idle(page); }
    await page.click(`[data-date="${date}"]`);
    assert.equal(await page.isDisabled(`#timeSlots [data-start="${start}"]`), false, "slot still available");
    assert.deepEqual(page.errors, []);
    await context.close();
  });

  await t.test("duplicates: a double click registers once; pressing again keeps the reference and says so", async () => {
    const page = await openPage();
    await pickSlot(page);
    await fillContact(page);
    await page.dblclick("#continueBtn");
    await page.click("#continueBtn", { force: true, timeout: 1000 }).catch(() => {});
    await page.waitForSelector("#requestStatus [data-wa-open]");
    const first = await page.getAttribute("#requestStatus [data-wa-open]", "href");
    const ref = /MRK-R-\w{8}/.exec(decodeWa(first).text)[0];
    assert.equal((await opened(page)).length, 0, "the page never opens WhatsApp by itself");
    assert.equal(await page.getAttribute("#requestStatus [data-wa-open]", "target"), "_blank");
    assert.match(await page.getAttribute("#requestStatus [data-wa-open]", "rel"), /noopener/);
    await page.waitForFunction(() => !document.getElementById("continueBtn").disabled, null, { timeout: 5000 });
    await page.fill("#rq-notes", "Changed my mind: bring a guitarist.");
    const again = await register(page);
    assert.match(again.status, /same request you already registered/);
    assert.equal(/MRK-R-\w{8}/.exec(again.wa.text)[0], ref, "same time, same request, same reference");
    assert.ok(again.wa.text.includes("Changed my mind: bring a guitarist."), "the message carries the current notes");
    assert.equal((await pool.query("select count(*)::int as c from booking_requests where reference = $1", [ref])).rows[0].c, 1, "one request on the server");
    assert.deepEqual(notCalled(page), []);
    await page.context().close();
  });

  await t.test("registration fails: said plainly, no invented reference, WhatsApp still offered", async () => {
    const page = await openPage();
    await page.route("**/api/contact?op=request", (r) => r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "REQUESTS_NOT_INSTALLED", message: "x" } }) }));
    await pickSlot(page);
    await fillContact(page);
    const r = await register(page);
    assert.equal(r.state, "not-registered");
    assert.match(r.status, /Not registered\.[\s\S]*was not registered on our system and has no reference[\s\S]*identify it by hand/);
    assert.doesNotMatch(r.status, /MRK-R-/);
    assert.match(r.status, /Online request registration is not switched on yet on this website\./, "the real cause, not a vague server error");
    assert.doesNotMatch(r.status, /Our server could not register it right now/);
    assert.ok(r.wa.text.includes("Reference: none — not registered on the website"), r.wa.text);
    assert.equal(r.wa.path, "/34644136936", "the customer can still reach MRKLL");
    assert.equal((await page.textContent("#requestStatus [data-wa-open]")).trim(), "Continue to WhatsApp without a reference");
    assert.match(await page.textContent("#requestStatus [data-request-summary]"), /Recording Session|Recording (Starter|Pro|Legend)[\s\S]*ReferenceNone — not registered/);
    assert.equal(await page.isDisabled("#continueBtn"), false, "they can try registering again");
    await page.unroute("**/api/contact?op=request");
    const retry = await register(page);
    assert.equal(retry.state, "registered", "a retry works once the service is back");
    await page.context().close();
  });

  await t.test("validation: nothing is registered or opened without a time, a name and a valid e-mail", async () => {
    const page = await openPage();
    assert.equal(await page.isDisabled("#continueBtn"), true, "no time chosen yet");
    await pickSlot(page);
    await page.click("#continueBtn");
    assert.match(await page.textContent("#requestStatus"), /Please add your name, a valid e-mail\./);
    assert.equal(await page.getAttribute("#rq-name", "aria-invalid"), "true");
    await fillContact(page, { email: "not-an-email", phone: "abc" });
    await page.click("#continueBtn");
    assert.match(await page.textContent("#requestStatus"), /a valid e-mail, a valid phone number/);
    assert.equal(registrations(page), 0, "nothing registered");
    assert.equal(await page.$("#requestStatus [data-wa-open]"), null, "no WhatsApp link");
    await fillContact(page, { phone: "+34 600 000 000" });
    await register(page);
    assert.equal(registrations(page), 1);
    assert.equal(await page.getAttribute("#rq-name", "aria-invalid"), null, "marks cleared");
    await page.context().close();
  });

  await t.test("long notes and special characters: encoded once, received exactly; the final preview shows the same message", async () => {
    const page = await openPage({ pkg: "starter" });
    await pickSlot(page);
    const name = "José Ñúñez-O'Brien & \"Co.\" <b>";
    const notes = [
      "Ampersand & hash # plus + percent 100% question? equals a=b&c=d slash / backslash \\",
      "Accents: àéîõü ç ñ ß — dashes – and quotes «» “” ‘’",
      "Emoji: 🎤🎧🎹🥁 漢字 العربية",
      "",
      "x".repeat(600),
    ].join("\n");
    assert.ok(notes.length <= 1000 && notes.length > 750, `notes length ${notes.length}`);
    await fillContact(page, { name, email: "jose+studio@example.co.uk", notes });
    assert.equal(await page.locator(".wa-preview").count(), 0, "no WhatsApp preview before registration");
    const { href: url, wa } = await register(page);
    // In the final step the exact message can be read before pressing Send.
    await page.click("#requestStatus .wa-preview summary");
    const preview = await page.textContent("#requestStatus .wa-preview-text");
    assert.match(wa.text, /Reference: MRK-R-\w{8}/);
    assert.equal(wa.text, preview, "the preview is exactly what WhatsApp receives");
    assert.ok(wa.text.includes(`Name: ${name}`), "name kept, characters intact");
    assert.ok(wa.text.includes("Email: jose+studio@example.co.uk"), "a + in the e-mail is not turned into a space");
    assert.ok(wa.text.includes(`*Notes*\n${notes}\n`), "notes kept exactly, line breaks included");
    assert.doesNotMatch(url.split("?text=")[1], /[ \n#&<>"]/, "properly URL-encoded");
    assert.ok(url.length < 8000, `link length ${url.length}`);
    assert.deepEqual(notCalled(page), []);
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  await t.test("confirmation page: unknown or malformed links never claim a booking", async () => {
    const context = await newCustomer({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    for (const q of ["", "?session_id=nope", "?session_id=cs_test_doesnotexist123"]) {
      await page.goto(`${server.base}/booking-success.html${q}`);
      await page.waitForFunction(() => document.getElementById("statusLabel").textContent === "Not found");
      assert.equal(await page.isVisible("#bookingDetails"), false, q);
      assert.doesNotMatch(`${await page.textContent("#statusTitle")} ${await page.textContent("#statusText")}`, /confirmed|booked/i, q);
    }
    await context.close();
  });

  // Opens the checkout with /api/availability answered by `handler` (a
  // Playwright route handler) until `release()` is called.
  async function openWithAvailability(handler, pkg = "pro") {
    const context = await newCustomer();
    const page = await context.newPage();
    page.errors = [];
    page.warnings = [];
    page.on("pageerror", (e) => recordError(page, e));
    page.on("console", (m) => { if (m.type() === "warning") page.warnings.push(m.text()); });
    let active = true;
    await page.route("**/api/availability**", (r) => (active ? handler(r) : r.fallback()));
    await page.goto(`${server.base}/checkout.html?package=${pkg}`);
    page.release = () => { active = false; };
    return page;
  }
  const stateOf = (page) => page.getAttribute(".calendar-panel", "data-state");
  const visible = (page, sel) => page.isVisible(sel);

  await t.test("availability service down: temporary error in the calendar, no fake calendar, retry works", async () => {
    const page = await openWithAvailability((r) => r.fulfill({
      status: 503, contentType: "application/json",
      body: JSON.stringify({ error: { code: "SERVICE_UNAVAILABLE", message: "x", reason: "database_unreachable" } }),
    }));
    await page.waitForSelector('.calendar-panel[data-state="error"]');
    assert.match(await page.textContent("#calendarStatusText"), /temporarily unavailable/);
    assert.equal(await visible(page, "#calendarRetry"), true);
    assert.equal(await visible(page, "#calendarContact"), false);
    for (const sel of [".calendar-weekdays", "#calendarDays", ".calendar-legend", ".time-slots"]) {
      assert.equal(await visible(page, sel), false, `${sel} hidden while there is no data`);
    }
    assert.equal(await page.$$eval("#calendarDays [data-date]", (e) => e.length), 0);
    assert.equal((await page.textContent("#package-price")).trim(), "—", "no unconfirmed price");
    assert.equal(await page.isDisabled("#continueBtn"), true);
    assert.equal(await page.isDisabled("#nextMonth"), true);
    assert.ok(page.warnings.some((w) => w.includes("database_unreachable")), "diagnosis in the console");
    assert.match(await page.textContent("#calendarStatusDetail"), /^Diagnostic \(not shown in production\): Supabase answered but its database did not/);
    assert.equal(await visible(page, "#calendarStatusDetail"), true);

    page.release();
    await page.click("#calendarRetry");
    await page.waitForSelector('.calendar-panel[data-state="ready"]');
    assert.equal(await visible(page, "#calendarStatus"), false);
    assert.equal(await visible(page, ".calendar-weekdays"), true);
    assert.ok(await page.$$eval("#calendarDays [data-date]:not([disabled])", (e) => e.length) > 0);
    assert.equal((await page.textContent("#package-price")).trim(), "€119.89");
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  await t.test("booking service not configured (CONFIG_ERROR): clear message and contact link, no retry", async () => {
    const page = await openWithAvailability((r) => r.fulfill({
      status: 500, contentType: "application/json",
      body: JSON.stringify({ error: { code: "CONFIG_ERROR", message: "x", detail: "Missing environment variable SUPABASE_URL" } }),
    }));
    await page.waitForSelector('.calendar-panel[data-state="config"]');
    assert.match(await page.textContent("#calendarStatusText"), /not available right now.*contact us/i);
    assert.equal(await visible(page, "#calendarContact"), true);
    assert.equal(await page.getAttribute("#calendarContact", "href"), "contact.html");
    assert.equal(await visible(page, "#calendarRetry"), false);
    assert.equal(await visible(page, "#calendarDays"), false);
    assert.ok(page.warnings.some((w) => w.includes("SUPABASE_URL")), "missing variable named in the console");
    assert.equal(await visible(page, "#calendarStatusDetail"), true, "Preview diagnostic shown on the page");
    assert.match(await page.textContent("#calendarStatusDetail"), /Missing environment variable SUPABASE_URL\./);
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  await t.test("Production-style CONFIG_ERROR (no detail): message only, no diagnostic line", async () => {
    const page = await openWithAvailability((r) => r.fulfill({
      status: 500, contentType: "application/json",
      body: JSON.stringify({ error: { code: "CONFIG_ERROR", message: "Online booking is not configured." } }),
    }));
    await page.waitForSelector('.calendar-panel[data-state="config"]');
    assert.equal(await visible(page, "#calendarStatusDetail"), false);
    await page.context().close();
  });

  await t.test("key refused and wrong host: the Preview diagnostic names the cause", async () => {
    for (const [reason, text] of [["database_auth_failed", /refused SUPABASE_SECRET_KEY/], ["supabase_host_not_found", /SUPABASE_URL points to a host that does not exist/], ["network_error", /No answer from Supabase/]]) {
      const page = await openWithAvailability((r) => r.fulfill({
        status: 503, contentType: "application/json",
        body: JSON.stringify({ error: { code: "SERVICE_UNAVAILABLE", message: "x", reason } }),
      }));
      await page.waitForSelector('.calendar-panel[data-state="error"]');
      assert.match(await page.textContent("#calendarStatusDetail"), text, reason);
      await page.context().close();
    }
  });

  await t.test("no connection: network message, retry offered", async () => {
    const page = await openWithAvailability((r) => r.abort("internetdisconnected"));
    await page.waitForSelector('.calendar-panel[data-state="error"]');
    assert.match(await page.textContent("#calendarStatusText"), /couldn't reach the booking system/);
    assert.equal(await visible(page, "#calendarRetry"), true);
    await page.context().close();
  });

  await t.test("non-JSON error page (e.g. a crashed function): temporary error, not a calendar", async () => {
    const page = await openWithAvailability((r) => r.fulfill({ status: 500, contentType: "text/plain", body: "A server error has occurred" }));
    await page.waitForSelector('.calendar-panel[data-state="error"]');
    assert.equal(await visible(page, "#calendarStatusDetail"), false, "no diagnostic without one from the API (Production)");
    assert.equal(await page.$$eval("#calendarDays [data-date]", (e) => e.length), 0);
    await page.context().close();
  });

  await t.test("loading state is shown until the availability arrives", async () => {
    let releaseResponse;
    const gate = new Promise((resolve) => { releaseResponse = resolve; });
    const page = await openWithAvailability(async (r) => { await gate; return r.fallback(); });
    await page.waitForSelector('.calendar-panel[data-state="loading"]');
    assert.equal((await page.textContent("#calendarStatusText")).trim(), "Loading availability…");
    assert.equal(await page.isDisabled("#continueBtn"), true);
    releaseResponse();
    await page.waitForSelector('.calendar-panel[data-state="ready"]');
    assert.equal(await visible(page, "#calendarStatus"), false);
    await page.context().close();
  });

  await t.test("a month without bookable dates says so (real API data, every day closed)", async () => {
    // Real response from the API, with every day turned into a closed day.
    const page = await openWithAvailability(async (r) => {
      const res = await r.fetch();
      const json = await res.json();
      json.days = json.days.map((d) => ({ ...d, status: d.status === "available" ? "closed" : d.status, slots: [] }));
      return r.fulfill({ response: res, json });
    });
    await page.waitForSelector('.calendar-panel[data-state="empty"]');
    assert.match(await page.textContent("#calendarStatusText"), /^No available dates in .+\. Please try the next month, or send us a request for the date you need\.$/);
    assert.equal(await visible(page, "#calendarContact"), true, "a request is offered instead of a dead end");
    assert.equal(await page.getAttribute("#calendarContact", "href"), "booking.html?service=recording&offer=pro#bookingRequestForm");
    assert.equal(await page.$$eval("#calendarDays [data-date]:not([disabled])", (e) => e.length), 0);
    assert.equal(await visible(page, "#calendarDays"), true, "the (closed) month is still shown");
    await page.context().close();
  });

  // A drift the request flow cannot absorb (a stored duration that differs,
  // or any price drift while online payments are on): the server answers
  // requestable: false and the calendar is paused. A price-only drift with
  // payments off keeps the calendar — see booking-matrix.e2e.test.js, which
  // puts the Staging (migration 12) price in the real database.
  await t.test("blocking configuration drift (requestable: false): no payment offered, a request instead", async () => {
    const context = await newCustomer({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    await page.route("**/api/availability**", async (route) => {
      const real = await route.fetch();
      const json = await real.json();
      json.package.bookableOnline = false;
      json.package.requestable = false;
      json.priceCheck = { reason: "price_config_mismatch", requestable: false, detail: "Package pro: duration differs from catalogue (check supabase/status.sql)" };
      await route.fulfill({ response: real, json });
    });
    const created = server.log.create.length;
    await page.goto(`${server.base}/checkout.html?package=pro`);
    await page.waitForFunction(() => document.querySelector(".calendar-panel").getAttribute("data-state") === "config");
    assert.match(await page.textContent("#calendarStatusText"), /paused while we update our prices/);
    assert.equal(await page.isVisible("#calendarContact"), true);
    assert.equal((await page.textContent("#calendarContact")).trim(), "REQUEST A SESSION");
    assert.match(await page.getAttribute("#calendarContact", "href"), /booking\.html\?service=recording&offer=pro#bookingRequestForm/);
    assert.equal(await page.isDisabled("#continueBtn"), true, "no request with an unconfirmed price");
    assert.equal((await page.textContent("#package-price")).trim(), "—", "no price the server has not confirmed");
    assert.equal(server.log.create.length, created, "no Stripe session");
    // No dead end: the request form takes the customer on to WhatsApp.
    await page.click("#calendarContact");
    await page.waitForURL(/\/booking\.html\?service=recording&offer=pro/);
    assert.equal(await page.inputValue("#bf-offer"), "pro");
    assert.equal((await page.textContent("#bookingRequestForm button[type=submit]")).trim(), "Register Request");
    await context.close();
  });

  await t.test("Starter, Pro and Legend: package from the URL, real price, duration and start times", async () => {
    const expected = {
      starter: { name: "Recording Starter", duration: "2 Hours", price: "€64.89" },
      pro: { name: "Recording Pro", duration: "4 Hours", price: "€119.89" },
      legend: { name: "Recording Legend", duration: "6 Hours", price: "€169.89" },
    };
    for (const [pkg, want] of Object.entries(expected)) {
      const page = await openPage({ pkg });
      assert.equal(await stateOf(page), "ready", pkg);
      assert.equal((await page.textContent("#package-name")).trim(), want.name);
      assert.equal((await page.textContent("#package-duration")).trim(), want.duration);
      assert.equal((await page.textContent("#package-price")).trim(), want.price);
      assert.equal(await page.getAttribute(`[data-package="${pkg}"]`, "aria-pressed"), "true");
      const date = await page.$eval("#calendarDays [data-date]:not([disabled])", (e) => e.dataset.date);
      await page.click(`[data-date="${date}"]`);
      const starts = await page.$$eval("#timeSlots .slot", (els) => els.map((e) => e.dataset.start));
      assert.deepEqual(starts, GRID[pkg], `${pkg} start times`);
      const first = await page.$eval("#timeSlots .slot:not([disabled])", (e) => e.dataset.start);
      await page.click(`#timeSlots [data-start="${first}"]`);
      assert.equal((await page.textContent("#selected-date")).trim(), core.dateLabel(date));
      assert.ok((await page.textContent("#session-time")).includes(first));
      assert.equal(await page.isDisabled("#continueBtn"), false);
      assert.deepEqual(page.errors, []);
      await page.context().close();
    }
  });

  await t.test("customer journey: Home → STUDIOS → Recording card → Pro → calendar → time → details → summary → WhatsApp", async () => {
    const context = await newCustomer({ viewport: { width: 1440, height: 900 } });
    await context.addInitScript(recordWindowOpen);
    const page = await context.newPage();
    page.errors = [];
    page.on("pageerror", (e) => recordError(page, e));
    await page.goto(`${server.base}/index.html`);
    await page.click(".nav-dropdown .nav-link");                       // menu → Studios
    await page.waitForURL(/\/studios\.html$/);
    const card = page.locator("a.service-card[href='recording.html']");  // service card
    await card.scrollIntoViewIfNeeded();
    await card.click();
    await page.waitForURL(/\/recording\.html$/);
    await page.click("a[href='checkout.html?package=pro']");             // package CTA
    await page.waitForURL(/\/checkout\.html\?package=pro$/);
    await idle(page);
    assert.equal(await page.getAttribute(".calendar-panel", "data-state"), "ready");
    assert.equal((await page.textContent("#package-price")).trim(), "€119.89");
    const { date, start } = await pickSlot(page);                         // calendar + time
    assert.equal((await page.textContent("#selected-date")).trim(), core.dateLabel(date));
    assert.ok((await page.textContent("#session-time")).includes(start));
    await page.fill("#rq-name", "Journey Test");                          // details
    await page.fill("#rq-email", "journey@example.com");
    const { wa } = await register(page);                                  // → register → WhatsApp link
    assert.equal(`${wa.origin}${wa.path}`, "https://wa.me/34644136936");
    assert.ok(wa.text.includes("Total: €119.89 (VAT included)\nof which VAT (21 %): €20.81\nNet amount: €99.08"), "price from the server");
    assert.ok(wa.text.includes("Package: Recording Pro") && wa.text.includes(`Date: ${core.dateLabel(date)}`));
    assert.equal((await bookingFor(date, start)).length, 0, "nothing held");
    assert.ok(page.url().endsWith("/checkout.html?package=pro"), "no redirect, no data in the URL");
    assert.deepEqual(page.errors, []);
    await context.close();
  });

  await t.test("every package shows its real start times, and can also be requested for another date", async () => {
    for (const pkg of ["starter", "pro", "legend"]) {
      const page = await openPage({ pkg });
      const date = await page.$eval("#calendarDays [data-date]:not([disabled])", (e) => e.dataset.date);
      await page.click(`[data-date="${date}"]`);
      const starts = await page.$$eval("#timeSlots .slot", (els) => els.map((e) => e.dataset.start));
      assert.deepEqual(starts, GRID[pkg], `${pkg}: all real start times, none hidden`);
      assert.doesNotMatch(await page.textContent("body"), /19:00 and|start from 19|evening/i, `${pkg}: no public hours limit`);
      assert.equal(await page.getAttribute("#requestSessionLink", "href"), `booking.html?service=recording&offer=${pkg}#bookingRequestForm`);
      await page.click("#requestSessionLink");
      await page.waitForURL(/\/booking\.html\?service=recording/);
      assert.equal(await page.inputValue("#bf-service"), "recording");
      assert.equal(await page.inputValue("#bf-offer"), pkg, `${pkg} preselected in the request`);
      assert.deepEqual(page.errors, []);
      await page.context().close();
    }
  });

  await t.test("unknown package in the URL falls back to Pro", async () => {
    const page = await openPage({ pkg: "platinum" });
    assert.equal((await page.textContent("#package-name")).trim(), "Recording Pro");
    assert.ok(page.url().includes("package=pro"));
    await page.context().close();
  });

  await t.test("internal Stripe checkout (off for the public site): a tampered request cannot change the price", async () => {
    const page = await openPage();
    const { date, start } = await pickSlot(page, undefined);
    const result = await page.evaluate(async ({ date, start }) => {
      const r = await fetch("/api/create-checkout-session", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ packageId: "pro", date, startTime: start, price: 1, priceCents: 1, amount: 1, durationMinutes: 600 }),
      });
      return r.json();
    }, { date, start });
    assert.ok(result.url);
    const params = server.log.create[server.log.create.length - 1];
    assert.equal(params.line_items[0].price_data.unit_amount, 11989);
    const b = (await bookingFor(date, start))[0];
    assert.equal(b.price_cents, 11989);
    assert.equal((new Date(b.ends_at) - new Date(b.starts_at)) / 60000, 240);
    await page.context().close();
  });

  await t.test("occupancy: confirmed entries tint the day and fill its bar; payment holds are not counted", async () => {
    // Two free open days far enough ahead not to collide with the other tests.
    const { rows } = await pool.query(
      `select d::text as day from (select current_date + i as d from generate_series(45, 80) i) x
        where extract(isodow from d) between 1 and 6
          and not exists (select 1 from blackout_periods bp
                          where bp.period && tstzrange(d::timestamp at time zone 'Europe/Madrid', (d + 1)::timestamp at time zone 'Europe/Madrid'))
          and not exists (select 1 from bookings b where b.status in ('pending_payment','confirmed','needs_review')
                          and b.during && tstzrange(d::timestamp at time zone 'Europe/Madrid', (d + 1)::timestamp at time zone 'Europe/Madrid'))
        order by d limit 2`);
    assert.equal(rows.length, 2, "two free days found");
    const [busyDay, heldDay] = rows.map((r) => r.day);
    // staff entry Pro 10:00 (4 h + 30 min buffer = 270 / 720 min → 37.5 % → level 2)
    await pool.query(`insert into bookings (package_id, starts_at, status, source, customer_name)
                      values ('pro', (($1::date + time '10:00') at time zone 'Europe/Madrid'), 'confirmed', 'admin', 'E2E occupancy')`, [busyDay]);
    await pool.query("select * from create_booking_hold('starter', $1::date, '10:00', 'e2e-occ', repeat(md5('e2e-occ'), 2))", [heldDay]);
    try {
      const page = await openPage({ pkg: "pro" });
      while (!(await page.$(`[data-date="${busyDay}"]`))) {
        await page.click("#nextMonth");
        await idle(page);
      }
      const busy = await page.$(`[data-date="${busyDay}"]`);
      assert.match(await busy.getAttribute("class"), /\bhas-occ\b.*\bocc-2\b/);
      assert.match(await busy.getAttribute("aria-label"), /, available, moderate occupancy$/);
      assert.equal(await busy.$$eval(".occ-bar", (e) => e.length), 1, "one bar under the date");
      assert.equal(await busy.innerText(), String(Number(busyDay.slice(8))), "the visible text is still just the date");
      const fill = await busy.$eval(".occ-bar", (el) => getComputedStyle(el, "::after").width);
      const track = await busy.$eval(".occ-bar", (el) => el.getBoundingClientRect().width);
      assert.ok(Math.abs(parseFloat(fill) - track * 0.5) < 1.5, `bar half filled (${fill} of ${track}px)`);
      if (await page.$(`[data-date="${heldDay}"]`)) {
        const held = await page.$(`[data-date="${heldDay}"]`);
        assert.match(await held.getAttribute("class"), /\bocc-0\b/, "a payment hold is not counted as occupancy");
      }
      const legend = await page.textContent(".occupancy-legend");
      assert.match(legend, /Studio occupancy\s*Free\s*Full/);
      assert.doesNotMatch(await page.content(), /E2E occupancy/, "no names in the page");
      assert.deepEqual(page.errors, []);
      await page.context().close();
    } finally {
      await pool.query("delete from bookings where customer_name = 'E2E occupancy' or client_ip_hash = 'e2e-occ'");
    }
  });

  await t.test("mobile (390×844): single column, no horizontal overflow, usable tap targets", async () => {
    const page = await openPage({ width: 390, height: 844 });
    const m = await page.evaluate(() => {
      const r = (s) => document.querySelector(s).getBoundingClientRect();
      const cell = document.querySelector("#calendarDays [data-date]").getBoundingClientRect();
      return {
        vw: window.innerWidth,
        grid: r(".checkout-grid").right,
        panel: r(".calendar-panel").right,
        summary: r(".summary-card"),
        calendarBottom: r(".calendar-panel").bottom,
        cell: { w: cell.width, h: cell.height },
      };
    });
    assert.ok(m.grid <= m.vw && m.panel <= m.vw && m.summary.right <= m.vw, JSON.stringify(m));
    assert.ok(m.summary.top >= m.calendarBottom - 1, "summary below the calendar");
    assert.ok(m.cell.w >= 36 && m.cell.h >= 36, `day cells ${m.cell.w}x${m.cell.h}`);
    await pickSlot(page);
    await page.fill("#rq-name", "Mobile Test");
    await page.fill("#rq-email", "mobile@example.com");
    const btn = await page.$eval("#continueBtn", (b) => { const r = b.getBoundingClientRect(); return { w: r.width, h: r.height, right: r.right }; });
    assert.ok(btn.h >= 44 && btn.right <= 390, `register button ${btn.w}x${btn.h}`);
    assert.equal((await register(page)).wa.path, "/34644136936");
    const link = await page.$eval("#requestStatus [data-wa-open]", (a) => { const r = a.getBoundingClientRect(); return { h: r.height, right: r.right }; });
    assert.ok(link.h >= 44 && link.right <= 390, `Continue to WhatsApp link ${link.h}px high`);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `no horizontal overflow after the request (${overflow}px)`);
    await page.context().close();
  });

  await t.test("other pages are unaffected: no JavaScript errors, mobile menu still works", async () => {
    const pages = ["index.html", "records.html", "studios.html", "recording.html", "mixing.html", "mastering.html",
      "live.html", "clothing.html", "contact.html", "booking.html", "booking-success.html", "404.html"];
    const context = await newCustomer({ viewport: { width: 390, height: 844 } });
    for (const name of pages) {
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.route(/fonts\.(googleapis|gstatic)\.com|unpkg\.com/, (r) => r.abort());
      await page.goto(`${server.base}/${name}`);
      const calls = [];
      page.on("request", (r) => { if (r.url().includes("/api/")) calls.push(r.url()); });
      if (await page.$("#hamburger")) {
        // Triggers main.js's click handler (visibility is a CSS matter, unchanged).
        await page.evaluate(() => document.getElementById("hamburger").click());
        assert.equal(await page.evaluate(() => document.getElementById("mobileMenu").classList.contains("active")), true, `${name}: menu opens`);
      }
      await page.waitForTimeout(150);
      assert.deepEqual(errors.filter((e) => !/lucide|WaveSurfer/.test(e)), [], `${name}: no errors`);
      if (name !== "booking-success.html") assert.deepEqual(calls, [], `${name}: no booking API calls outside the checkout`);
      await page.close();
    }
    await context.close();
  });

  await t.test("tablet and desktop widths: two columns from 901px", async () => {
    for (const width of [768, 1024, 1440]) {
      const page = await openPage({ width, height: 900 });
      const m = await page.evaluate(() => ({
        vw: window.innerWidth,
        cal: document.querySelector(".calendar-panel").getBoundingClientRect(),
        sum: document.querySelector(".summary-card").getBoundingClientRect(),
      }));
      assert.ok(m.sum.right <= m.vw + 0.5 && m.cal.right <= m.vw + 0.5, `${width}: fits`);
      if (width > 900) assert.ok(m.sum.left > m.cal.left, `${width}: side by side`);
      else assert.ok(m.sum.top >= m.cal.bottom - 1, `${width}: stacked`);
      if (width === 1440) {
        await pickSlot(page);
        await page.fill("#rq-name", "Desktop Test");
        await page.fill("#rq-email", "desktop@example.com");
        assert.equal((await register(page)).wa.path, "/34644136936", "desktop opens WhatsApp too");
      }
      await page.context().close();
    }
  });
});
