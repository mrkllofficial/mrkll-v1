"use strict";

// Project inquiries end to end against the real SQL (migration 14), on the
// throw-away database of scripts/db-test.sh: the public form endpoint
// (/api/contact?op=inquiry) saves first, then the two e-mails are recorded;
// duplicates; failures and staff retry; staff list / detail / statuses /
// notes; clients and history; erasure; availability untouched.
// The e-mail provider is SIMULATED (no message leaves this machine): this
// proves our side, not that Brevo accepts the configured sender.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createPool, createPgRepository } = require("../helpers/pg-repository");
const { invoke, postJson, SITE } = require("../helpers/http");
const { staffEnv, staffCookie: signedInCookie } = require("../helpers/staff");
const { createContactRouter } = require("../../api/contact");
const { createInquiryHandler } = require("../../api/_lib/inquiry");
const { createAgendaHandler } = require("../../api/admin/agenda");
const { createAvailabilityHandler } = require("../../api/availability");

const DB_URL = process.env.TEST_DATABASE_URL;
const EMAIL = { apiKey: "xkeysib-test", sender: { email: "studios@mrkll.com", name: "MRKLL Studios" }, studio: { email: "inbox@example.org", name: "MRKLL Studios" } };

test("project inquiries against the real database (CRM mode, migration 14)", { skip: !DB_URL && "TEST_DATABASE_URL not set" }, async (t) => {
  const pool = createPool(DB_URL);
  const installed = (await pool.query("select to_regclass('public.inquiries') is not null ok")).rows[0].ok;
  if (!installed) { t.skip("CRM mode: migration 14 not applied to the test database"); await pool.end(); return; }
  const repo = createPgRepository(pool);
  const owner = new (require("pg").Pool)({ connectionString: DB_URL, max: 1 });
  const startedAt = new Date();
  t.after(async () => {
    await owner.query("delete from client_notes where created_at >= $1", [startedAt]);
    await owner.query("delete from inquiry_emails where inquiry_id in (select id from inquiries where created_at >= $1)", [startedAt]);
    await owner.query("delete from inquiries where created_at >= $1", [startedAt]);
    await owner.query("delete from clients where created_at >= $1", [startedAt]);
    await owner.query("delete from bookings where reference = 'MRK-INQTEST' ");
    await owner.query("delete from admin_audit_log where at >= $1 and entity in ('inquiry', 'client')", [startedAt]);
    await owner.end();
    await pool.end();
  });

  const site = () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) });
  const outbox = [];
  let failNext = null;
  const sendEmail = async (msg) => {
    if (failNext && failNext.kind === msg.tags[1]) {
      const e = failNext.error; failNext = null; throw e;
    }
    outbox.push(msg);
    return { messageId: `<m${outbox.length}@test>` };
  };
  const contact = createContactRouter({
    contact: async (req, res) => { res.statusCode = 500; res.end(); },
    request: async (req, res) => { res.statusCode = 500; res.end(); },
    inquiry: createInquiryHandler({
      env: { INQUIRY_STORAGE: "crm" }, getSite: site, getSalt: () => "i".repeat(40), getEmail: () => EMAIL, sendEmail, getRepository: () => repo,
    }),
  });
  const env = { ...(await staffEnv("staff password", { secret: "q".repeat(40) })), INQUIRY_STORAGE: "crm", SUPABASE_URL: "https://ref.supabase.co", SUPABASE_SECRET_KEY: "sb_secret_x" };
  const agenda = createAgendaHandler({ env, getSite: site, getRepository: () => repo, getEmail: () => EMAIL, sendEmail });
  const cookie = signedInCookie(env);
  const staffGet = (query) => invoke(agenda, { method: "GET", query, headers: { cookie } });
  const staffPost = (body) => postJson(agenda, body, { headers: { cookie } });
  const availability = createAvailabilityHandler({ getRepository: () => repo });

  let n = 0;
  const submit = (extra = {}, ip = "198.51.100.7") => {
    n += 1;
    return invoke(contact, {
      method: "POST", query: { op: "inquiry" },
      headers: { origin: SITE, "content-type": "application/json", "x-real-ip": ip },
      body: {
        name: "Ana Test", email: "ana.inq@example.com", artist: "Ana Band", instagram: "@ana.band", service: "mixing",
        description: `An EP of five tracks that needs mixing (${n}).`, tracks: 5, links: ["https://example.com/demo"],
        budget: "500_1000", notes: "Evenings", consent: true, website: "", elapsedMs: 9000, page: "/contact.html",
        submissionId: `0f0e0d0c-0b0a-4908-8706-${String(n).padStart(12, "0")}`, ...extra,
      },
    });
  };

  const month = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 7);
  const before = await invoke(availability, { method: "GET", query: { package: "starter", month } });

  // --- the public form ---
  const first = await submit();
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.saved, true);
  assert.equal(first.json.confirmation, "accepted");
  assert.match(first.json.reference, /^INQ-[0-9A-F]{8}$/);
  assert.deepEqual(outbox.map((m) => m.to.email).sort(), ["ana.inq@example.com", "inbox@example.org"]);
  const { rows: saved } = await owner.query("select i.*, c.email as client_email from inquiries i join clients c on c.id = i.client_id where i.reference = $1", [first.json.reference]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].status, "pending");
  assert.equal(saved[0].client_email, "ana.inq@example.com");
  assert.ok(saved[0].ip_hash && !saved[0].ip_hash.includes("198.51"), "only a keyed hash of the address");
  const { rows: mails } = await owner.query("select kind, status, provider_message_id from inquiry_emails where inquiry_id = $1 order by kind", [saved[0].id]);
  assert.deepEqual(mails.map((m) => [m.kind, m.status]), [["client_confirmation", "accepted"], ["internal_notification", "accepted"]]);
  assert.ok(mails.every((m) => /^<m\d@test>$/.test(m.provider_message_id)));

  // --- double click: same submission id ---
  const again = await invoke(contact, {
    method: "POST", query: { op: "inquiry" }, headers: { origin: SITE, "content-type": "application/json" },
    body: { name: "Ana Test", email: "ana.inq@example.com", service: "mixing",
      description: "An EP of five tracks that needs mixing (1).", consent: true, elapsedMs: 9000,
      submissionId: "0f0e0d0c-0b0a-4908-8706-000000000001" },
  });
  assert.equal(again.json.reference, first.json.reference);
  assert.equal(again.json.duplicate, true);
  assert.equal(again.json.confirmation, "accepted", "already accepted earlier");
  assert.equal(outbox.length, 2, "nothing sent twice");

  // --- the provider fails: the inquiry stays, staff see it and retry ---
  failNext = { kind: "internal_notification", error: Object.assign(new Error("Brevo API error 503"), { retryable: true, status: 503, hint: "brevo_unavailable" }) };
  const second = await submit({ email: "Bo.Inq@Example.com", name: "Bo Inq", service: "recording", artist: "" });
  assert.equal(second.status, 200);
  assert.equal(second.json.confirmation, "accepted");
  const list = await staffGet({ view: "inquiries" });
  assert.equal(list.status, 200);
  assert.equal(list.json.staff, "admin");
  assert.ok(list.json.emailProblems >= 1, "visible to staff");
  const item = list.json.items.find((i) => i.reference === second.json.reference);
  assert.equal(item.emails.internal_notification.status, "failed");
  assert.equal(item.emails.internal_notification.lastError, "brevo_unavailable");
  const retry = await staffPost({ action: "inquiry_email_retry", id: item.id, kind: "internal_notification" });
  assert.equal(retry.status, 200, JSON.stringify(retry.json));
  assert.equal(retry.json.outcome, "accepted");
  assert.equal(retry.json.inquiry.emails.internal_notification.attempts, 2);
  const twice = await staffPost({ action: "inquiry_email_retry", id: item.id, kind: "client_confirmation" });
  assert.equal(twice.status, 409, "an accepted e-mail is never sent twice");

  // --- staff: detail, statuses, notes, audit ---
  const detail = await staffGet({ inquiry: saved[0].id });
  assert.equal(detail.json.inquiry.description, "An EP of five tracks that needs mixing (1).");
  assert.equal(detail.json.inquiry.client.email, "ana.inq@example.com");
  const contacted = await staffPost({ action: "inquiry_status", id: saved[0].id, status: "contacted", note: "Called, prefers March." });
  assert.equal(contacted.status, 200);
  assert.equal(contacted.json.inquiry.status, "contacted");
  assert.equal(contacted.json.inquiry.staffNotes[0].body, "Called, prefers March.");
  assert.equal(contacted.json.inquiry.staffNotes[0].actor, "admin");
  const approved = await staffPost({ action: "inquiry_status", id: saved[0].id, status: "approved" });
  assert.equal(approved.json.inquiry.status, "approved");
  const final = await staffPost({ action: "inquiry_status", id: saved[0].id, status: "rejected" });
  assert.equal(final.status, 409);
  assert.equal(final.json.error.code, "INQUIRY_ALREADY_DECIDED");
  const rejected = await staffPost({ action: "inquiry_status", id: item.id, status: "rejected" });
  assert.equal(rejected.json.inquiry.status, "rejected");
  const foreign = await invoke(agenda, { method: "POST", headers: { cookie, origin: "https://evil.example" }, body: { action: "inquiry_status", id: item.id, status: "approved" } });
  assert.equal(foreign.status, 403, "writes need the site origin");
  const { rows: audit } = await owner.query("select actor, action from admin_audit_log where at >= $1 and entity = 'inquiry' order by id", [startedAt]);
  assert.deepEqual(audit.map((a) => a.action), ["contacted", "approve", "reject"]);
  assert.ok(audit.every((a) => a.actor === "admin"));

  // --- same address later: same client; history; search ---
  await submit({ description: "Second project: a full album for later this year.", service: "mastering" });

  // --- availability untouched by inquiries (before the test booking below) ---
  const after = await invoke(availability, { method: "GET", query: { package: "starter", month } });
  assert.equal(before.status, 200, JSON.stringify(before.json));
  assert.ok(Array.isArray(before.json.days) && before.json.days.length >= 28, "a real availability answer");
  assert.deepEqual(after.json, before.json);

  const clients = await staffGet({ view: "clients", q: "ana.inq" });
  assert.equal(clients.json.items.length, 1);
  assert.equal(clients.json.items[0].inquiries, 2);
  await owner.query(`insert into bookings (reference, package_id, starts_at, ends_at, status, source, customer_name, customer_email, confirmed_at)
    values ('MRK-INQTEST', 'starter', now() + interval '40 days', now() + interval '40 days 2 hours', 'confirmed', 'admin', 'Ana', 'ANA.INQ@example.com', now())`);
  const profile = await staffGet({ client: clients.json.items[0].id });
  assert.equal(profile.json.client.inquiries.length, 2);
  assert.equal(profile.json.client.bookings.length, 1, "bookings with the same e-mail");
  assert.ok(Array.isArray(profile.json.client.projects));
  const note = await staffPost({ action: "note", clientId: clients.json.items[0].id, body: "Pays by transfer." });
  assert.equal(note.status, 200);
  const updated = await staffPost({ action: "client_update", id: clients.json.items[0].id, name: "Ana T.", artist: "Ana Band", instagram: "@anaband" });
  assert.equal(updated.json.client.instagram, "@anaband");
  assert.equal((await staffGet({ view: "inquiries", q: "Bo Inq" })).json.items.length, 1, "search by name");

  // --- settings: yes / no only ---
  const settings = await staffGet({ view: "settings" });
  assert.equal(settings.status, 200);
  assert.ok(!JSON.stringify(settings.json).includes("sb_secret_x"), "no secret value");

  // --- erasure ---
  const refuse = await staffPost({ action: "client_erase", id: clients.json.items[0].id });
  assert.equal(refuse.status, 400, "needs ERASE");
  const erased = await staffPost({ action: "client_erase", id: clients.json.items[0].id, confirm: "ERASE" });
  assert.equal(erased.status, 200);
  const { rows: left } = await owner.query("select count(*)::int as n from inquiries where client_id = $1 and (email is not null or description is not null)", [clients.json.items[0].id]);
  assert.equal(left[0].n, 0);

  // --- no session, no data ---
  for (const query of [{ view: "inquiries" }, { view: "clients" }, { inquiry: saved[0].id }, { view: "settings" }]) {
    assert.equal((await invoke(agenda, { method: "GET", query })).status, 401);
  }
});
