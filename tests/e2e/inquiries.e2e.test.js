"use strict";

// Browser test (Chromium) of the project inquiry path with the real API
// handlers and the real SQL schema.
// 1. E-mail mode (the first public version, migrations 1–13 are enough): the
//    Contact form e-mails the studio, then the receipt; a repeat is not sent
//    twice; nothing is stored in CRM tables.
// 2. CRM mode (INQUIRY_STORAGE=crm, migration 14 — not active, kept for
//    later; skipped when migration 14 is not applied): the Contact form saves an
// inquiry, the client confirmation and the studio notification are sent
// (fake Brevo), staff sign in with the staff username and password (checked
// by the server, not by Supabase), then inspect, note, mark contacted and
// approve the inquiry, and find the client with the same history. Nothing is
// booked by an approval.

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

test("project inquiries by e-mail: Contact and Records forms, real API, nothing stored", { skip: (!DB_URL && "TEST_DATABASE_URL not set") || (!chromium && "playwright not installed") }, async (t) => {
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const server = await startTestServer({ repository: repo });
  const startedAt = new Date();
  const browser = await chromium.launch();
  const crm = (await pool.query("select to_regclass('public.inquiries') is not null ok")).rows[0].ok;
  const crmBefore = crm ? (await pool.query("select count(*)::int n from inquiries")).rows[0].n : null;
  t.after(async () => {
    await browser.close();
    await server.close();
    await pool.query("delete from email_notifications where key like 'inquiry:%' and created_at >= $1", [startedAt]);
    await pool.end();
  });
  const email = `mail.e2e.${Date.now()}@example.com`;
  const open = async (path) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, extraHTTPHeaders: { "x-real-ip": "198.19.8.1" } });
    const page = await context.newPage();
    page.errors = [];
    page.on("pageerror", (e) => page.errors.push(e.message));
    await page.goto(`${server.base}${path}`);
    return page;
  };

  await t.test("contact: press inquiry e-mailed to the studio, receipt sent, a repeat is not sent twice", async () => {
    const page = await open("/contact.html");
    const fill = async () => {
      await page.fill("#cf-name", "Ana Mail");
      await page.fill("#cf-email", email);
      await page.selectOption("#cf-service", "press");
      await page.fill("#cf-description", "Interview request for a music magazine about the studio.");
      await page.check("#cf-consent");
      await page.waitForTimeout(2600);
    };
    await fill();
    const before = server.log.inquiryMail.length;
    await page.click("#contactForm button[type=submit]");
    await page.waitForFunction(() => document.querySelector("#contactForm [data-form-status]").getAttribute("data-tone") === "ok");
    const msg = await page.textContent("#contactForm [data-form-status]");
    assert.match(msg, /your inquiry has been received[\s\S]*confirmation e-mail is on its way/);
    assert.doesNotMatch(msg, /Reference|saved/);
    const mails = server.log.inquiryMail.slice(before);
    assert.deepEqual(mails.map((m) => m.tags[1]), ["internal_notification", "client_confirmation"]);
    assert.equal(mails[0].subject, "New inquiry — Press — Ana Mail");
    assert.equal(mails[0].replyTo.email, email);
    assert.equal(mails[1].to.email, email);

    await fill();
    await page.click("#contactForm button[type=submit]");
    await page.waitForFunction(() => document.querySelector("#contactForm [data-form-status]").getAttribute("data-tone") === "ok");
    assert.match(await page.textContent("#contactForm [data-form-status]"), /already reached us: it was not sent twice/);
    assert.equal(server.log.inquiryMail.length, before + 2, "no second e-mail");
    assert.deepEqual(page.errors, []);
    await page.context().close();
  });

  await t.test("contact: live inquiry is accepted too", async () => {
    const page = await open("/contact.html");
    await page.fill("#cf-name", "Ana Mail");
    await page.fill("#cf-email", email);
    await page.selectOption("#cf-service", "live");
    await page.fill("#cf-description", "A live set with four musicians for a summer festival.");
    await page.check("#cf-consent");
    await page.waitForTimeout(2600);
    const before = server.log.inquiryMail.length;
    await page.click("#contactForm button[type=submit]");
    await page.waitForFunction(() => document.querySelector("#contactForm [data-form-status]").getAttribute("data-tone") === "ok");
    assert.equal(server.log.inquiryMail[before].subject, "New inquiry — Live — Ana Mail");
    await page.context().close();
  });

  await t.test("records: artist introduction e-mailed with role, genre and links", async () => {
    const page = await open("/records.html");
    await page.fill("#rf-name", "Ana Mail");
    await page.fill("#rf-email", email);
    await page.selectOption("#rf-role", "Singer");
    await page.fill("#rf-genre", "Alt R&B");
    await page.fill("#rf-link1", "https://soundcloud.com/example/demo");
    await page.fill("#rf-message", "Five songs written, two demos recorded at home.");
    await page.check("#rf-consent");
    await page.waitForTimeout(2600);
    const before = server.log.inquiryMail.length;
    await page.click("#recordsForm button[type=submit]");
    await page.waitForFunction(() => document.querySelector("#recordsForm [data-form-status]").getAttribute("data-tone") === "ok");
    const internal = server.log.inquiryMail[before];
    assert.match(internal.subject, /^New proposal — MRKLL Records — Artist Submission — Ana Mail$/);
    assert.match(internal.text, /Role: Singer[\s\S]*Genre: Alt R&B/);
    assert.match(internal.text, /soundcloud\.com\/example\/demo/);
    await page.context().close();
  });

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
  await t.test("contact form: saved, then both e-mails accepted", async () => {
    const page = await open("/contact.html", { width: 390, height: 844 });
    await page.fill("#cf-name", "Ana E2E");
    await page.fill("#cf-email", email);
    await page.fill("#cf-artist", "Ana Band");
    await page.selectOption("#cf-service", "recording");
    await page.fill("#cf-description", "Four songs to record live with the band, then mix.");
    await page.fill("#cf-tracks", "4");
    await page.fill("#cf-links", "https://example.org/demo");
    await page.selectOption("#cf-budget", "1000_2500");
    await page.fill("#cf-notes", "Weekends preferred.");
    await page.check("#cf-consent");
    await page.waitForTimeout(2600);
    const sentBefore = server.log.inquiryMail.length;
    await page.click("#contactForm button[type=submit]");
    await page.waitForFunction(() => document.querySelector("#contactForm [data-form-status]").getAttribute("data-tone") === "ok");
    const msg = await page.textContent("#contactForm [data-form-status]");
    reference = /Reference: (INQ-[0-9A-F]{8})/.exec(msg)[1];
    assert.match(msg, /confirmation e-mail is on its way/);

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

    // The same fill sent again (lost answer, double click) is not saved or e-mailed twice.
    const n = server.log.inquiryMail.length;
    await page.fill("#cf-name", "Ana E2E");
    await page.fill("#cf-email", email);
    await page.selectOption("#cf-service", "recording");
    await page.fill("#cf-description", "Four songs to record live with the band, then mix.");
    await page.check("#cf-consent");
    await page.waitForTimeout(2600);
    await page.click("#contactForm button[type=submit]");
    await page.waitForFunction(() => document.querySelector("#contactForm [data-form-status]").getAttribute("data-tone") === "ok");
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
