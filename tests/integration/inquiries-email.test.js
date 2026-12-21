"use strict";

// Project inquiries in e-mail mode (the default of the first public
// version) against the real SQL of migrations 1–13: the duplicate record is
// public.email_notifications (migration 3) through claim_notification /
// complete_notification. Nothing is written to CRM tables (they need not
// exist). The e-mail provider is SIMULATED: this proves our side, not that
// Brevo accepts the configured sender.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createPool, createPgRepository } = require("../helpers/pg-repository");
const { invoke, SITE } = require("../helpers/http");
const { createContactRouter } = require("../../api/contact");
const { createInquiryHandler } = require("../../api/_lib/inquiry");

const DB_URL = process.env.TEST_DATABASE_URL;
const EMAIL = { apiKey: "xkeysib-test", sender: { email: "studios@mrkll.com", name: "MRKLL Studios" }, studio: { email: "inbox@example.org", name: "MRKLL Studios" } };

test("project inquiries by e-mail against the real database (migrations 1–13 are enough)", { skip: !DB_URL && "TEST_DATABASE_URL not set" }, async (t) => {
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const startedAt = new Date();
  const crmBefore = (await pool.query("select to_regclass('public.inquiries') is not null ok")).rows[0].ok
    ? (await pool.query("select count(*)::int n from public.inquiries")).rows[0].n : null;
  const requestsBefore = (await pool.query("select count(*)::int n from public.booking_requests")).rows[0].n;
  t.after(async () => {
    await pool.query("delete from public.email_notifications where key like 'inquiry:%' and created_at >= $1", [startedAt]);
    await pool.end();
  });

  const outbox = [];
  let fail = null;
  const sendEmail = async (msg) => {
    if (fail && fail === msg.tags[1]) { fail = null; throw Object.assign(new Error("down"), { hint: "brevo_unreachable" }); }
    outbox.push(msg);
    return { messageId: `<m${outbox.length}@test>` };
  };
  const contact = createContactRouter({
    contact: async (req, res) => { res.statusCode = 500; res.end(); },
    request: async (req, res) => { res.statusCode = 500; res.end(); },
    inquiry: createInquiryHandler({
      env: {}, getSite: () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) }), getSalt: () => "i".repeat(40),
      getEmail: () => EMAIL, sendEmail, getRepository: () => repo,
    }),
  });
  const stamp = Date.now();
  const body = (extra = {}) => ({
    name: "Press Test", email: `press.${stamp}@example.org`, service: "press",
    description: `Interview request for a music magazine, ${stamp}.`, consent: true,
    submissionId: "7a1c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f", website: "", elapsedMs: 9000, page: "/contact.html", ...extra,
  });
  const send = (b, ip = "198.18.0.1") => invoke(contact, {
    method: "POST", query: { op: "inquiry" }, body: b, headers: { "content-type": "application/json", origin: SITE, "x-real-ip": ip },
  });
  const rows = async () => (await pool.query(
    "select kind, status from public.email_notifications where key like 'inquiry:%' and created_at >= $1 order by kind", [startedAt])).rows;

  // 1. Studio e-mail fails: no success, the studio row is "failed", no receipt.
  fail = "internal_notification";
  const down = await send(body());
  assert.equal(down.status, 503);
  assert.equal(outbox.length, 0);
  assert.deepEqual(await rows(), [{ kind: "inquiry_studio", status: "failed" }]);

  // 2. The retry sends it: studio first, then the receipt.
  const ok = await send(body());
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { sent: true, saved: false, reference: null, duplicate: false, confirmation: "accepted" });
  assert.deepEqual(outbox.map((m) => m.tags[1]), ["internal_notification", "client_confirmation"]);
  assert.equal(outbox[0].subject, "New inquiry — Press — Press Test");
  assert.deepEqual(await rows(), [{ kind: "inquiry_ack", status: "sent" }, { kind: "inquiry_studio", status: "sent" }]);

  // 3. The same inquiry again, even from a new form fill: not e-mailed twice.
  const again = await send(body({ submissionId: "8b2c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f" }), "198.18.0.2");
  assert.deepEqual(again.json, { sent: true, saved: false, reference: null, duplicate: true, confirmation: "accepted" });
  assert.equal(outbox.length, 2);

  // 4. Two identical sends at the same moment: exactly one studio e-mail.
  const live = body({ service: "live", description: `Live show booking for a festival, ${stamp}.` });
  const both = await Promise.all([send(live, "198.18.0.3"), send(live, "198.18.0.4")]);
  const statuses = both.map((r) => r.status).sort();
  assert.ok(statuses[0] === 200 && [200, 409].includes(statuses[1]), `one success, the other 409 or duplicate: ${statuses}`);
  assert.equal(outbox.filter((m) => m.tags[1] === "internal_notification" && /Live/.test(m.subject)).length, 1);

  // 5. Nothing stored anywhere else: no hash of personal data in the keys, no CRM rows, no booking requests.
  const keys = (await pool.query("select key from public.email_notifications where key like 'inquiry:%' and created_at >= $1", [startedAt])).rows;
  for (const { key } of keys) {
    assert.match(key, /^inquiry:[0-9a-f]{40}:(studio|ack)$/);
    assert.ok(!key.includes(String(stamp)));
  }
  if (crmBefore !== null) assert.equal((await pool.query("select count(*)::int n from public.inquiries")).rows[0].n, crmBefore, "CRM tables untouched");
  assert.equal((await pool.query("select count(*)::int n from public.booking_requests")).rows[0].n, requestsBefore);
});
