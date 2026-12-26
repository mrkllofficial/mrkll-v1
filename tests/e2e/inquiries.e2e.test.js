"use strict";

// Browser tests (Chromium) of the Contact form (Records has none: it links
// to Request a Project, see project-request.e2e.test.js).
// 1. Public site: the form is sent by the customer on WhatsApp — the
//    message is written out and WhatsApp opened (recorded, never contacted);
//    nothing reaches our server, no e-mail, nothing stored.
// 2. CRM mode (INQUIRY_STORAGE=crm, migration 14 — not active, kept for
//    later; skipped when migration 14 is not applied): an inquiry sent to
//    the inquiry API is saved, the client confirmation and the studio
//    notification are sent (fake Brevo), staff sign in with the staff
//    username and password (checked by the server, not by Supabase), then
//    inspect, note, mark contacted and approve the inquiry, and find the
//    client with the same history. Nothing is booked by an approval.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createPool, createPgRepository } = require("../helpers/pg-repository");
const { startTestServer } = require("../helpers/test-server");
const auth = require("../../api/_lib/admin-auth");

const DB_URL = process.env.TEST_DATABASE_URL;
let chromium = null;
try {
  ({ chromium } = require("playwright"));
} catch {
  chromium = null;
}

const STAFF = "admin";
const PASSWORD = "e2e staff password";

test("Contact form on WhatsApp (Records links to Request a Project): real browser, nothing sent to our server, no e-mail, nothing stored", { skip: (!DB_URL && "TEST_DATABASE_URL not set") || (!chromium && "playwright not installed") }, async (t) => {
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const server = await startTestServer({ repository: repo });
  const browser = await chromium.launch();
  const crm = (await pool.query("select to_regclass('public.inquiries') is not null ok")).rows[0].ok;
  const crmBefore = crm ? (await pool.query("select count(*)::int n from inquiries")).rows[0].n : null;
  const mailsBefore = server.log.inquiryMail.length + server.log.requestMail.length + server.log.contact.length;
  t.after(async () => {
    await browser.close();
    await server.close();
    await pool.end();
  });
  const open = async (path, viewport = { width: 390, height: 844 }) => {
    const context = await browser.newContext({ viewport, extraHTTPHeaders: { "x-real-ip": "198.19.8.1" } });
    await context.addInitScript(() => {
      window.__opened = [];
      window.open = function (url) { window.__opened.push(String(url)); return null; };
    });
    const page = await context.newPage();
    page.errors = [];
    page.api = [];
    page.on("pageerror", (e) => page.errors.push(e.message));
    page.on("request", (r) => { if (new URL(r.url()).pathname.startsWith("/api/")) page.api.push(r.url()); });
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    await page.goto(`${server.base}${path}`);
    return page;
  };
  const status = (page, form) => page.textContent(`${form} [data-form-status]`);
  const opened = (page) => page.evaluate(() => window.__opened);
  const textOf = (link) => { const u = new URL(link); assert.equal(u.origin + u.pathname, "https://wa.me/34644624313"); assert.deepEqual([...u.searchParams.keys()], ["text"]); return u.searchParams.get("text"); };

  await t.test("contact: a press enquiry is written as a natural WhatsApp message with every detail; the status never claims it was sent", async () => {
    const page = await open("/contact.html");
    assert.equal((await page.textContent("#contactForm button[type=submit]")).trim(), "Continue on WhatsApp");
    await page.fill("#cf-name", "Ana Mail");
    await page.fill("#cf-email", "ana@example.com");
    await page.fill("#cf-artist", "Ana Band");
    await page.fill("#cf-instagram", "@anaband");
    await page.selectOption("#cf-service", "press");
    await page.fill("#cf-description", "Interview request for a music magazine.\nAbout the studio and its artists.");
    await page.fill("#cf-tracks", "3");
    await page.fill("#cf-deadline", "2027-02-28");
    await page.fill("#cf-links", "https://example.org/one\nhttps://example.org/two");
    await page.selectOption("#cf-budget", "500_1000");
    await page.fill("#cf-notes", "Weekends preferred.");
    await page.check("#cf-consent");
    await page.click("#contactForm button[type=submit]");
    await page.waitForSelector("#contactForm [data-form-status][data-state=whatsapp]");
    const links = await opened(page);
    assert.equal(links.length, 1);
    assert.equal(textOf(links[0]), [
      "Hi MRKLL! I'm getting in touch about a press request.",
      "",
      "Interview request for a music magazine.\nAbout the studio and its artists.",
      "",
      "*A few details*\nArtist / company: Ana Band\nInstagram: @anaband\nNumber of tracks: 3\nDeadline: Sunday 28 February 2027\nBudget: €500 – €1,000",
      "",
      "Links:\nhttps://example.org/one\nhttps://example.org/two",
      "",
      "Notes:\nWeekends preferred.",
      "",
      "Thanks, I look forward to hearing from you.",
      "",
      "Ana Mail",
    ].join("\n"), "the customer's own description, every detail, nothing invented");
    assert.doesNotMatch(textOf(links[0]), /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/, "no customer e-mail address in the WhatsApp message");
    const msg = await status(page, "#contactForm");
    assert.match(msg, /Continue on WhatsApp to send your request\.[\s\S]*Nothing reaches us until you do\./);
    assert.doesNotMatch(msg, /has been (sent|received)|confirmation e-mail|e-mail service|temporarily unavailable|contact@mrkll\.com|MRK-/i);
    assert.equal(await page.getAttribute("#contactForm [data-wa-open]", "href"), links[0]);
    assert.equal(await page.inputValue("#cf-description"), "Interview request for a music magazine.\nAbout the studio and its artists.", "values kept");
    assert.deepEqual(page.api, [], "nothing sent to our server");
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  await t.test("contact: every service arrives preselected from its page link and is named in the message", async () => {
    const ABOUT = { recording: "a recording session", rental: "renting the studio", mixing: "mixing", mastering: "mastering", mixmaster: "mixing and mastering",
      content: "content creation", records: "MRKLL Records services", clothing: "MRKLL Clothing", press: "a press request" };
    for (const [service, about] of Object.entries(ABOUT)) {
      const page = await open(`/contact.html?service=${service}#contactForm`);
      assert.equal(await page.inputValue("#cf-service"), service);
      await page.fill("#cf-name", "Leo");
      await page.fill("#cf-email", "leo@example.com");
      await page.fill("#cf-description", `A question about ${service}: 28 December at 15:30, for 2 hours.`);
      await page.check("#cf-consent");
      await page.click("#contactForm button[type=submit]");
      await page.waitForSelector("#contactForm [data-form-status][data-state=whatsapp]");
      const text = textOf((await opened(page))[0]);
      assert.ok(text.startsWith(`Hi MRKLL! I'm getting in touch about ${about}.\n\nA question about ${service}: 28 December at 15:30, for 2 hours.\n\n`), `${service}\n---\n${text}`);
      assert.doesNotMatch(text, /undefined|null|\*A few details\*|Links?:|Notes:/, `${service}: no empty fields`);
      assert.deepEqual(page.api, []);
      await page.context().close();
    }
  });

  await t.test("contact: the privacy box is a real checkbox — label click, keyboard, a specific error that clears; errors only in the status area", async () => {
    for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 1024 }, { width: 1440, height: 900 }]) {
      const page = await open("/contact.html", viewport);
      await page.locator("#cf-consent").scrollIntoViewIfNeeded();
      const box = await page.$eval("#cf-consent", (e) => { const r = e.getBoundingClientRect(); const c = getComputedStyle(e); return { w: r.width, h: r.height, appearance: c.appearance, pe: c.pointerEvents }; });
      assert.deepEqual([box.w, box.h, box.appearance, box.pe], [18, 18, "auto", "auto"], `${viewport.width}: a native 18 px checkbox`);
      const align = await page.evaluate(() => {
        const b = document.getElementById("cf-consent").getBoundingClientRect();
        const t = document.querySelector("label[for=cf-consent] > span").getBoundingClientRect();
        return { boxLeft: b.left, textLeft: t.left, top: Math.abs(b.top - t.top) };
      });
      assert.ok(align.boxLeft < align.textLeft && align.top < 6, `${viewport.width}: box beside the first line of text ${JSON.stringify(align)}`);
      assert.equal(await page.evaluate(() => { const r = document.getElementById("cf-consent").getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2).id; }), "cf-consent");
      await page.fill("#cf-name", "Leo Beats");
      await page.fill("#cf-email", "leo@example.com");
      await page.fill("#cf-description", "Beats and drum kits, ten years making music.");
      await page.click("#contactForm button[type=submit]");
      assert.match(await status(page, "#contactForm"), /privacy notice/);
      assert.equal(await page.getAttribute("#cf-consent", "aria-invalid"), "true");
      assert.equal(await page.inputValue("#cf-description"), "Beats and drum kits, ten years making music.", "the error is never written into a field");
      assert.equal((await opened(page)).length, 0);
      await page.click("label[for=cf-consent] > span", { position: { x: 3, y: 3 } });
      assert.equal(await page.isChecked("#cf-consent"), true, "the label text ticks the box");
      assert.equal(await page.getAttribute("#cf-consent", "aria-invalid"), null);
      assert.equal(await status(page, "#contactForm"), "", "the error clears");
      await page.click("#cf-consent");
      assert.equal(await page.isChecked("#cf-consent"), false, "the box itself unticks");
      await page.focus("#cf-consent");
      await page.keyboard.press("Space");
      assert.equal(await page.isChecked("#cf-consent"), true, "keyboard");
      assert.equal(await page.$eval("#cf-consent", (e) => e.matches(":focus-visible") && getComputedStyle(e).outlineStyle !== "none"), true, "visible focus");
      assert.equal(await page.$eval("#cf-consent", (e) => getComputedStyle(e).accentColor), "rgb(255, 26, 26)", "red when ticked (the site red)");
      await page.dblclick("#contactForm button[type=submit]");
      await page.waitForSelector("#contactForm [data-form-status][data-state=whatsapp]");
      assert.equal((await opened(page)).length, 1, "a double click opens WhatsApp once");
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 0, `${viewport.width}: no horizontal overflow (${overflow}px)`);
      assert.deepEqual(page.api, [], "nothing sent to our server");
      assert.deepEqual(page.errors, []);
      await page.context().close();
    }
  });

  await t.test("contact: links start empty, refuse this site's own address and anything that is not a link", async () => {
    const page = await open("/contact.html");
    assert.equal(await page.inputValue("#cf-links"), "");
    assert.equal(await page.getAttribute("#cf-links", "autocomplete"), "off");
    await page.fill("#cf-name", "Mia");
    await page.fill("#cf-email", "mia@example.com");
    await page.fill("#cf-description", "Five songs written, two demos recorded at home.");
    await page.fill("#cf-links", "not a link");
    await page.check("#cf-consent");
    await page.click("#contactForm button[type=submit]");
    assert.equal(await page.getAttribute("#cf-links", "aria-invalid"), "true");
    assert.equal((await opened(page)).length, 0);
    await page.fill("#cf-links", "https://soundcloud.com/example/demo");
    await page.click("#contactForm button[type=submit]");
    await page.waitForSelector("#contactForm [data-form-status][data-state=whatsapp]");
    assert.ok(textOf((await opened(page))[0]).includes("Link:\nhttps://soundcloud.com/example/demo"));
    assert.deepEqual(page.api, []);
    await page.context().close();
  });

  await t.test("records: no form of its own — artists and producers go to Request a Project, service questions to WhatsApp", async () => {
    const page = await open("/records.html", { width: 1280, height: 900 });
    assert.equal(await page.locator("form").count(), 0);
    await page.click('#submit a[href="booking.html?category=producer#projectForm"]');
    await page.waitForURL(/booking\.html\?category=producer#projectForm$/);
    assert.equal(await page.inputValue("#pr-category"), "producer");
    await page.goto(`${server.base}/records.html`);
    await page.click('#submit a[href="contact.html?service=records#contactForm"]');
    await page.waitForURL(/contact\.html\?service=records#contactForm$/);
    assert.equal(await page.inputValue("#cf-service"), "records");
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  assert.equal(server.log.inquiryMail.length + server.log.requestMail.length + server.log.contact.length, mailsBefore, "no e-mail at all");
  if (crm) assert.equal((await pool.query("select count(*)::int n from inquiries")).rows[0].n, crmBefore, "CRM tables untouched");
});

test("project inquiries: public form to staff area", { skip: (!DB_URL && "TEST_DATABASE_URL not set") || (!chromium && "playwright not installed") }, async (t) => {
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const installed = (await pool.query("select to_regclass('public.inquiries') is not null ok")).rows[0].ok;
  if (!installed) { t.skip("migration 14 not applied to the test database"); await pool.end(); return; }
  const admin = { passwordHash: await auth.hashPassword(PASSWORD, { N: 16384 }), secret: "e2e-inquiries-".repeat(3) };
  const server = await startTestServer({ repository: repo, admin, inquiries: { storage: "crm" } });
  const startedAt = new Date();
  const browser = await chromium.launch();
  const email = `ana.e2e.${Date.now()}@example.com`;
  t.after(async () => {
    await browser.close();
    await server.close();
    const owner = new (require("pg").Pool)({ connectionString: DB_URL, max: 1 });
    await owner.query("delete from admin_audit_log where actor = $1 and at >= $2", [STAFF, startedAt]);
    await owner.query("delete from client_notes where client_id in (select id from clients where email = $1)", [email]);
    await owner.query("delete from inquiry_emails where inquiry_id in (select id from inquiries where email = $1)", [email]);
    await owner.query("delete from inquiries where email = $1", [email]);
    await owner.query("delete from clients where email = $1", [email]);
    await owner.end();
    await pool.end();
  });

  const base = server.base.replace("127.0.0.1", "localhost"); // Secure cookies, like on HTTPS
  async function open(path, viewport = { width: 1280, height: 900 }) {
    const context = await browser.newContext({ viewport, extraHTTPHeaders: { "x-real-ip": "198.19.7.1" } });
    const page = await context.newPage();
    page.errors = [];
    page.on("pageerror", (e) => page.errors.push(e.message));
    page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) page.errors.push(m.text()); });
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    await page.goto(`${base}${path}`);
    return page;
  }

  let reference;
  // The public Contact form now goes to WhatsApp; the inquiry API (CRM mode,
  // not active) is exercised directly, as a browser on the site would.
  const postInquiry = (page, body) => page.evaluate(async (b) => {
    const res = await fetch("/api/contact?op=inquiry", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    return { status: res.status, json: await res.json() };
  }, body);
  const inquiryBody = (extra) => ({ name: "Ana E2E", email, artist: "Ana Band", instagram: "", service: "recording",
    description: "Four songs to record live with the band, then mix.", tracks: "4", deadline: "", links: ["https://example.org/demo"],
    budget: "1000_2500", notes: "Weekends preferred.", consent: true, page: "/contact.html", website: "", elapsedMs: 6000,
    submissionId: "5b0f3c1e-8d7a-4c2b-9f6e-1a2b3c4d5e6f", ...extra });
  await t.test("inquiry API: saved, then both e-mails accepted", async () => {
    const page = await open("/contact.html", { width: 390, height: 844 });
    const sentBefore = server.log.inquiryMail.length;
    const res = await postInquiry(page, inquiryBody());
    assert.equal(res.status, 200, JSON.stringify(res.json));
    reference = res.json.reference;
    assert.match(reference, /^INQ-[0-9A-F]{8}$/);
    assert.equal(res.json.confirmation, "accepted");

    const row = (await pool.query("select status, service, consent_at is not null consent, privacy_version from inquiries where reference = $1", [reference])).rows[0];
    assert.deepEqual([row.status, row.service, row.consent], ["pending", "recording", true]);
    assert.match(row.privacy_version, /^\d{4}-\d{2}-\d{2}$/);
    const mails = server.log.inquiryMail.slice(sentBefore);
    assert.equal(mails.length, 2);
    const client = mails.find((m) => m.to.email === email);
    const internal = mails.find((m) => m !== client);
    assert.equal(client.subject, "Your request to MRKLL Studios has been received");
    assert.match(client.text, /Your request has been received\.[\s\S]*contact you personally/);
    assert.match(client.text, /Weekends preferred/, "the customer's own summary");
    assert.doesNotMatch(client.html + client.text, /Open in the staff area|admin|INQ-[0-9A-F]{8}.*staff/i, "no staff links in the customer e-mail");
    assert.match(internal.subject, new RegExp(`^New inquiry ${reference} — Recording — Ana E2E$`));
    assert.match(internal.text, /Weekends preferred/);
    const emails = (await pool.query("select e.kind, e.status, e.attempts from inquiry_emails e join inquiries i on i.id = e.inquiry_id where i.reference = $1 order by kind", [reference])).rows;
    assert.deepEqual(emails, [{ kind: "client_confirmation", status: "accepted", attempts: 1 }, { kind: "internal_notification", status: "accepted", attempts: 1 }]);

    // The same inquiry sent again (lost answer, double click) is not saved or e-mailed twice.
    const n = server.log.inquiryMail.length;
    const again = await postInquiry(page, inquiryBody({ submissionId: "7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f" }));
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal((await pool.query("select count(*)::int n from inquiries where email = $1", [email])).rows[0].n, 1, "same content within 24 h: one inquiry");
    assert.equal(server.log.inquiryMail.length, n, "no second e-mail");
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  let staff;
  await t.test("staff sign-in: username + password at /admin; e-mail addresses are not usernames", async () => {
    staff = await open("/admin");
    await staff.waitForSelector("#adminLogin:not([hidden])");
    assert.equal(await staff.$("#al-email"), null, "no e-mail field");
    for (const [user, pw] of [["admin@mrkll.com", PASSWORD], ["ADMIN", PASSWORD], [STAFF, "wrong password"]]) {
      await staff.fill("#al-username", user);
      await staff.fill("#al-password", pw);
      await staff.click("#adminLoginForm button[type=submit]");
      await staff.waitForFunction(() => /Wrong username or password\./.test(document.getElementById("adminStatus").textContent)
        && document.getElementById("al-password").value === "");
      assert.equal(await staff.isVisible("#adminApp"), false);
    }
    await staff.fill("#al-username", STAFF);
    await staff.fill("#al-password", PASSWORD);
    await staff.click("#adminLoginForm button[type=submit]");
    await staff.waitForSelector("#adminApp:not([hidden])");
    assert.equal(await staff.textContent("#adminUserName"), STAFF);
    const c = (await staff.context().cookies()).find((x) => x.name === "__Host-mrkll_admin");
    assert.ok(c && c.httpOnly && c.secure && c.sameSite === "Strict");
    await staff.waitForFunction(() => Number(document.getElementById("tabPendingCount").textContent) >= 1);
  });

  await t.test("pending: inspect, internal note, contacted, approved — nothing booked", async () => {
    await staff.click('.admin-tab[data-tab="pending"]');
    await staff.fill("#iq-search", reference);
    await staff.click("#iqFilters button[type=submit]");
    await staff.waitForFunction((r) => { const rows = document.querySelectorAll("#iqList tr"); return rows.length === 1 && rows[0].textContent.includes("Ana E2E"); }, reference);
    assert.match(await staff.textContent("#iqList"), /Recording[\s\S]*Client ✓ · Studio ✓[\s\S]*Pending/);
    await staff.click("#iqList tr button");
    await staff.waitForSelector("#iqDetail:not([hidden])");
    assert.match(await staff.textContent("#iq-detail-title"), new RegExp(reference));
    const facts = await staff.textContent("#iqFacts");
    for (const re of [/Ana Band/, /Number of tracks\s*4/, /€1,000 – €2,500/, /privacy notice/]) assert.match(facts, re);
    assert.equal(await staff.textContent("#iqClientNotes"), "Weekends preferred.", "the client's own notes, apart from staff notes");
    assert.match(await staff.textContent("#iqEmails"), /Confirmation to the client: Accepted by the provider[\s\S]*not confirmed by the provider[\s\S]*Notification to the studio: Accepted/);
    assert.equal(await staff.getAttribute('#iqFacts a[href^="https://example.org"]', "rel"), "noopener noreferrer");

    staff.on("dialog", (d) => d.accept());
    await staff.fill("#iq-note", "Called back, wants March.");
    await staff.click('[data-iq-action="note"]');
    await staff.waitForFunction(() => /Called back, wants March\./.test(document.getElementById("iqNotes").textContent));
    await staff.click('[data-iq-action="contacted"]');
    await staff.waitForFunction(() => /^Status\s*Contacted/.test(document.getElementById("iqFacts").textContent));
    await staff.click('[data-iq-action="approved"]');
    await staff.waitForFunction(() => /^Status\s*Approved by admin/.test(document.getElementById("iqFacts").textContent));
    assert.equal(await staff.isDisabled('[data-iq-action="rejected"]'), true, "a decision is final");
    const row = (await pool.query("select status, decided_by from inquiries where reference = $1", [reference])).rows[0];
    assert.deepEqual(row, { status: "approved", decided_by: STAFF });
    assert.equal((await pool.query("select count(*)::int n from bookings where customer_email = $1", [email])).rows[0].n, 0, "approving books nothing");
    const audit = (await pool.query("select action from admin_audit_log where actor = $1 and entity in ('inquiry','client') order by at", [STAFF])).rows.map((r) => r.action);
    assert.ok(["note", "approve"].every((a) => audit.includes(a)), audit.join(","));
  });

  await t.test("clients: one profile per e-mail, with history and notes", async () => {
    await staff.click("#iqOpenClient");
    await staff.waitForSelector('.admin-panel[data-panel="clients"]:not([hidden]) #clDetail:not([hidden])');
    assert.equal(await staff.inputValue("#cl-email"), email);
    assert.match(await staff.textContent("#clInquiries"), new RegExp(`${reference} · Recording · Approved`));
    assert.match(await staff.textContent("#clNotes"), /Called back, wants March\./);
    await staff.fill("#cl-instagram", "@anaband");
    await staff.click("#clForm button[type=submit]");
    await staff.waitForFunction(() => /Profile saved\./.test(document.getElementById("clDetailStatus").textContent));
    assert.equal((await pool.query("select instagram from clients where email = $1", [email])).rows[0].instagram, "@anaband");
    await staff.click("#clClose");
    await staff.fill("#cl-search", "ana.e2e");
    await staff.click("#clFilters button[type=submit]");
    await staff.waitForFunction((e) => document.getElementById("clList").textContent.includes(e), email);
    assert.deepEqual(staff.errors, []);
  });

  await t.test("a new password or a new session secret ends the session", async () => {
    const cookie = (await staff.context().cookies()).find((x) => x.name === "__Host-mrkll_admin");
    const header = { cookie: `${cookie.name}=${cookie.value}` };
    assert.equal((await fetch(`${server.base}/api/admin/agenda?view=settings`, { headers: header })).status, 200, "control");
    for (const changed of [
      { ...admin, passwordHash: await auth.hashPassword("another e2e password", { N: 16384 }) },
      { ...admin, secret: "rotated-e2e-secret-".repeat(3) },
    ]) {
      const other = await startTestServer({ repository: repo, admin: changed });
      try {
        assert.equal((await fetch(`${other.base}/api/admin/agenda?view=settings`, { headers: header })).status, 401);
      } finally {
        await other.close();
      }
    }
    await staff.click("#adminLogout");
    await staff.waitForSelector("#adminLogin:not([hidden])");
    assert.equal((await fetch(`${server.base}/api/admin/agenda?view=settings`, { headers: header })).status, 401, "revoked at sign-out");
    await staff.context().close();
  });
});
