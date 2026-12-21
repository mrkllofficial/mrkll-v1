"use strict";

// Project inquiries in e-mail mode (the default; no migration 14): the
// Contact and Records forms are e-mailed to the studio through Brevo, then a
// receipt goes to the sender. Nothing is stored except the duplicate record
// of migration 3 (email_notifications: a hash and a status). Success only
// when the studio e-mail was accepted by the provider.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createInquiryHandler, INQUIRY_SERVICES } = require("../../api/_lib/inquiry");
const { invoke, SITE } = require("../helpers/http");

const site = () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) });
const EMAIL = { apiKey: "xkeysib-test", sender: { email: "studios@mrkll.com", name: "MRKLL Studios" }, studio: { email: "studio-inbox@example.org", name: "MRKLL Studios" } };
const NOW = Date.parse("2027-01-10T10:00:00Z");

function valid(extra = {}) {
  return {
    name: "Ana Test", email: "Ana@Example.com", artist: "Ana Band", instagram: "@ana.band",
    service: "live", description: "A live set for a festival in June, four musicians.", tracks: "",
    deadline: "2027-03-01", links: "https://example.com/demo", budget: "1000_2500",
    notes: "Evenings only.", consent: true, submissionId: "6f1c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f",
    website: "", elapsedMs: 8000, page: "/contact.html", ...extra,
  };
}

// In-memory copy of claim_notification / complete_notification (migration 3).
// CRM functions are missing on purpose: calling one fails the test.
function memoryRecord() {
  const rows = new Map();
  const crm = () => { throw Object.assign(new Error("function public.inquiry_create does not exist"), { code: "PGRST202" }); };
  return {
    rows,
    inquiryCreate: crm, inquiryEmailClaim: crm, inquiryEmailComplete: crm,
    async claimNotification(key, bookingId, kind) {
      const row = rows.get(key);
      if (!row) { rows.set(key, { kind, status: "sending" }); return true; }
      if (row.status === "failed") { row.status = "sending"; return true; }
      return false;
    },
    async completeNotification(key, outcome) {
      const row = rows.get(key);
      if (!row || row.status !== "sending") return false;
      row.status = outcome;
      return true;
    },
    async notificationStatus(key) { return rows.has(key) ? rows.get(key).status : null; },
  };
}

function fakeMail({ fail = {} } = {}) {
  const sent = [];
  return {
    sent,
    async send(msg) {
      const kind = msg.tags[1];
      if (fail[kind]) throw fail[kind];
      sent.push(msg);
      return { messageId: `<msg-${sent.length}@brevo>` };
    },
  };
}

function handler(repo, mail, extra = {}) {
  return createInquiryHandler({
    env: { STUDIO_NOTIFICATION_EMAIL: "studio-inbox@example.org" }, getSite: site, getSalt: () => "s".repeat(40),
    getEmail: () => EMAIL, sendEmail: mail.send, getRepository: () => repo, now: () => NOW, dedupTimeoutMs: 200, ...extra,
  });
}
const post = (h, body, headers = {}) => invoke(h, { method: "POST", headers: { origin: SITE, "content-type": "application/json", ...headers }, body });

test("default mode is e-mail: studio e-mail then receipt, nothing saved in CRM tables", async () => {
  const repo = memoryRecord();
  const mail = fakeMail();
  const r = await post(handler(repo, mail), valid());
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { sent: true, saved: false, reference: null, duplicate: false, confirmation: "accepted" });
  assert.deepEqual(mail.sent.map((m) => m.tags[1]), ["internal_notification", "client_confirmation"], "studio first");
  const [internal, receipt] = mail.sent;
  assert.equal(internal.to.email, "studio-inbox@example.org", "STUDIO_NOTIFICATION_EMAIL by default");
  assert.equal(internal.replyTo.email, "ana@example.com", "the team answers by replying");
  assert.equal(internal.subject, "New inquiry — Live — Ana Test");
  assert.doesNotMatch(internal.html + internal.text, /staff area|INQ-|\/admin/, "no reference, no staff link");
  assert.match(internal.text, /A live set for a festival/);
  assert.equal(receipt.to.email, "ana@example.com");
  assert.equal(receipt.subject, "Your MRKLL LIVE request has been received");
  assert.match(receipt.text, /A live set for a festival/, "a summary of what was sent");
  assert.match(receipt.text, /contact you personally/);
  assert.doesNotMatch(receipt.html + receipt.text, /studio-inbox@example\.org|INQ-|\/admin/, "no internal data");
  assert.deepEqual([...repo.rows.values()].map((v) => [v.kind, v.status]), [["inquiry_studio", "sent"], ["inquiry_ack", "sent"]]);
  for (const key of repo.rows.keys()) assert.match(key, /^inquiry:[0-9a-f]{40}:(studio|ack)$/, "only a hash is recorded");
});

test("every form option is accepted, live and press included", async () => {
  for (const service of Object.keys(INQUIRY_SERVICES)) {
    const mail = fakeMail();
    const r = await post(handler(memoryRecord(), mail), valid({ service }));
    assert.equal(r.status, 200, service);
    assert.equal(r.json.sent, true, service);
    assert.ok(mail.sent[0].subject.includes(INQUIRY_SERVICES[service]), service);
  }
  for (const s of ["live", "press"]) assert.ok(INQUIRY_SERVICES[s], s);
});

test("studio e-mail fails: never a success, receipt not sent, a retry can send it", async () => {
  const repo = memoryRecord();
  const down = Object.assign(new Error("timeout"), { retryable: true, hint: "brevo_unreachable" });
  const mail = fakeMail({ fail: { internal_notification: down } });
  const r = await post(handler(repo, mail), valid());
  assert.equal(r.status, 503);
  assert.equal(r.json.error.code, "SERVICE_UNAVAILABLE");
  assert.equal(r.json.sent, undefined);
  assert.equal(mail.sent.length, 0, "no receipt for an inquiry the studio did not get");
  const retry = fakeMail();
  const again = await post(handler(repo, retry), valid());
  assert.equal(again.status, 200);
  assert.equal(again.json.duplicate, false);
  assert.equal(retry.sent.length, 2);
});

test("e-mail not configured: 503, nothing sent", async () => {
  const mail = fakeMail();
  const r = await post(handler(memoryRecord(), mail, { getEmail: () => { throw new Error("BREVO_API_KEY missing"); } }), valid());
  assert.equal(r.status, 503);
  assert.equal(mail.sent.length, 0);
});

test("receipt fails: still a success (the studio has it), reported honestly", async () => {
  const mail = fakeMail({ fail: { client_confirmation: Object.assign(new Error("bad"), { hint: "brevo_rejected" }) } });
  const r = await post(handler(memoryRecord(), mail), valid());
  assert.equal(r.status, 200);
  assert.equal(r.json.sent, true);
  assert.equal(r.json.confirmation, "not_sent");
});

test("duplicates: same inquiry again (even with a new form fill) is not e-mailed twice", async () => {
  const repo = memoryRecord();
  const first = fakeMail();
  await post(handler(repo, first), valid());
  const second = fakeMail();
  const again = await post(handler(repo, second), valid({ submissionId: "0a0a0a0a-1b1b-4c2c-8d3d-4e4e4e4e4e4e", description: "  A live set for a festival in June,   four musicians. " }));
  assert.equal(again.status, 200);
  assert.deepEqual(again.json, { sent: true, saved: false, reference: null, duplicate: true, confirmation: "accepted" });
  assert.equal(second.sent.length, 0);
  const other = fakeMail();
  const changed = await post(handler(repo, other), valid({ description: "A different project: an acoustic live session." }));
  assert.equal(changed.json.duplicate, false);
  assert.equal(other.sent.length, 2, "a different inquiry is sent");
});

test("duplicates: while the first is being sent, a repeat gets 409 and sends nothing", async () => {
  const repo = memoryRecord();
  let release;
  const slow = { sent: [], send: (msg) => new Promise((resolve) => { slow.sent.push(msg); release = () => resolve({ messageId: "x" }); }) };
  const h = handler(repo, slow);
  const firstP = post(h, valid());
  await new Promise((r) => setTimeout(r, 20));
  const repeat = await post(h, valid());
  assert.equal(repeat.status, 409);
  assert.equal(repeat.json.error.code, "REQUEST_IN_PROGRESS");
  release();
  await new Promise((r) => setTimeout(r, 20));
  release();
  assert.equal((await firstP).status, 200);
  assert.equal(slow.sent.length, 2, "studio + receipt once");
});

test("duplicate record unavailable: the inquiry is still sent (it matters more)", async () => {
  for (const getRepository of [() => { throw new Error("SUPABASE_URL missing"); }, () => ({ claimNotification: () => new Promise(() => {}) })]) {
    const mail = fakeMail();
    const r = await post(handler(null, mail, { getRepository }), valid());
    assert.equal(r.status, 200);
    assert.equal(mail.sent.length, 2);
  }
});

test("checks still apply in e-mail mode: honeypot, speed, origin, consent, fields, rate limit", async () => {
  const mail = fakeMail();
  const h = handler(memoryRecord(), mail);
  assert.equal((await post(h, valid({ website: "spam.example" }))).json.error.code, "REQUEST_NOT_ACCEPTED");
  assert.equal((await post(h, valid({ elapsedMs: 300 }))).json.error.code, "REQUEST_NOT_ACCEPTED");
  assert.equal((await post(h, valid(), { origin: "https://evil.example" })).status, 403);
  assert.equal((await post(h, valid({ consent: false }))).json.error.code, "CONSENT_REQUIRED");
  assert.deepEqual((await post(h, valid({ email: "x" }))).json.error.fields, ["email"]);
  assert.equal(mail.sent.length, 0);
  let last;
  for (let i = 0; i < 6; i += 1) last = await post(h, valid({ description: `Live project number ${i} for the summer.` }));
  assert.equal(last.status, 429);
});

test("INQUIRY_STORAGE=crm switches back to the CRM (migration 14) path", async () => {
  const mail = fakeMail();
  const r = await post(handler(memoryRecord(), mail, { env: { INQUIRY_STORAGE: "crm" } }), valid());
  assert.equal(r.status, 503);
  assert.equal(r.json.error.code, "INQUIRIES_NOT_INSTALLED");
  assert.equal(mail.sent.length, 0);
});
