"use strict";

// Project inquiry API (/api/contact?op=inquiry) with a fake repository and a
// fake e-mail provider, in CRM mode (INQUIRY_STORAGE=crm, migration 14 — not
// active in the first version; e-mail mode: inquiry-email-mode.test.js):
// validation, save-before-e-mail order, honest
// answers, e-mail outcomes recorded, failures kept. The real SQL is covered
// by supabase/tests/inquiries.test.sql and tests/integration/inquiries.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createInquiryHandler, validateInquiry, INQUIRY_SERVICES, BUDGETS, PRIVACY_VERSION } = require("../../api/_lib/inquiry");
const mails = require("../../api/_lib/inquiry-emails");
const { createContactRouter } = require("../../api/contact");
const { invoke, SITE } = require("../helpers/http");

const site = () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) });
const EMAIL = { apiKey: "xkeysib-test", sender: { email: "studios@mrkll.com", name: "MRKLL Studios" }, studio: { email: "studio-inbox@example.org", name: "MRKLL Studios" } };
const NOW = Date.parse("2027-01-10T10:00:00Z");

function valid(extra = {}) {
  return {
    name: "Ana Test", email: "Ana@Example.com", artist: "Ana Band", instagram: "https://instagram.com/ana.band",
    service: "mixing", description: "A five track EP, recorded at home, needs mixing.", tracks: "5",
    deadline: "2027-03-01", links: "https://example.com/demo\nhttps://example.com/ref", budget: "500_1000",
    notes: "Evenings only.", consent: true, submissionId: "6f1c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f",
    website: "", elapsedMs: 8000, page: "/contact.html", ...extra,
  };
}

function fakeRepo({ failCreate = null } = {}) {
  const calls = [];
  const emails = {};
  return {
    calls, emails,
    async inquiryCreate(...args) {
      calls.push(["create", args]);
      if (failCreate) throw failCreate;
      const created = !calls.slice(0, -1).some((c) => c[0] === "create" && c[1][0] === args[0]);
      return { id: "11111111-2222-4333-8444-555555555555", reference: "INQ-1A2B3C4D", created, emails: {} };
    },
    async inquiryEmailClaim(id, kind, force) {
      calls.push(["claim", kind, force]);
      if (emails[kind] === "accepted" || emails[kind] === "sending") return false;
      emails[kind] = "sending";
      return true;
    },
    async inquiryEmailComplete(id, kind, outcome, messageId, error) {
      calls.push(["complete", kind, outcome, messageId, error]);
      emails[kind] = outcome;
      return true;
    },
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
    env: { INQUIRY_STORAGE: "crm", INQUIRY_NOTIFICATION_EMAIL: "notify@example.org" }, getSite: site, getSalt: () => "s".repeat(40),
    getEmail: () => EMAIL, sendEmail: mail.send, getRepository: () => repo, now: () => NOW, ...extra,
  });
}
const post = (h, body, headers = {}) => invoke(h, { method: "POST", headers: { origin: SITE, "content-type": "application/json", ...headers }, body });

// ---------------- validation ----------------

test("validation: required fields, formats and limits", () => {
  const ok = validateInquiry(valid(), NOW);
  assert.ok(ok.data, JSON.stringify(ok));
  assert.equal(ok.data.email, "ana@example.com");
  assert.equal(ok.data.instagram, "@ana.band", "profile link becomes a handle");
  assert.equal(ok.data.tracks, 5);
  assert.deepEqual(ok.data.links, ["https://example.com/demo", "https://example.com/ref"]);
  assert.equal(validateInquiry(valid({ service: "" }), NOW).data.service, "other", "service optional");
  const bad = (extra) => validateInquiry(valid(extra), NOW).fields || [];
  assert.deepEqual(bad({ name: "A" }), ["name"]);
  assert.deepEqual(bad({ name: "Ana\nBcc: x" }), ["name"]);
  assert.deepEqual(bad({ email: "nope" }), ["email"]);
  assert.deepEqual(bad({ description: "short" }), ["description"]);
  assert.deepEqual(bad({ description: "x".repeat(4001) }), ["description"]);
  assert.deepEqual(bad({ service: "tattoos" }), ["service"]);
  assert.deepEqual(bad({ tracks: "0" }), ["tracks"]);
  assert.deepEqual(bad({ tracks: "101" }), ["tracks"]);
  assert.deepEqual(bad({ tracks: "2.5" }), ["tracks"]);
  assert.deepEqual(bad({ deadline: "2027-01-09" }), ["deadline"], "deadline in the past");
  assert.deepEqual(bad({ deadline: "2027-02-30" }), ["deadline"]);
  assert.deepEqual(bad({ deadline: "2031-01-01" }), ["deadline"], "more than 3 years ahead");
  assert.deepEqual(bad({ links: "javascript:alert(1)" }), ["links"]);
  assert.deepEqual(bad({ links: Array(6).fill("https://example.com") }), ["links"]);
  assert.deepEqual(bad({ budget: "a lot" }), ["budget"]);
  assert.deepEqual(bad({ instagram: "not a handle!" }), ["instagram"]);
  assert.deepEqual(bad({ submissionId: "123" }), ["submissionId"]);
  assert.deepEqual(validateInquiry(valid({ consent: false }), NOW), { consent: true });
  assert.deepEqual(validateInquiry(valid({ consent: "yes" }), NOW), { consent: true }, "consent must be an explicit true");
  for (const key of Object.keys(BUDGETS)) assert.ok(validateInquiry(valid({ budget: key }), NOW).data);
  for (const key of Object.keys(INQUIRY_SERVICES)) assert.ok(validateInquiry(valid({ service: key }), NOW).data, key);
});

test("services and budgets match the database constraints of migration 14", () => {
  const sql = require("fs").readFileSync(require("path").join(__dirname, "../../supabase/migrations/20261223000000_inquiries_clients.sql"), "utf8");
  const list = (re) => [...(sql.match(re)[1].matchAll(/'([^']+)'/g))].map((m) => m[1]).sort();
  assert.deepEqual(list(/service\s+text not null check \(service in \(([^)]+)\)/), Object.keys(INQUIRY_SERVICES).sort());
  assert.deepEqual(list(/budget in \(([^)]+)\)/), Object.keys(BUDGETS).sort());
});

// ---------------- flow ----------------

test("saved first, then both e-mails; outcomes recorded; answer says so", async () => {
  const repo = fakeRepo();
  const mail = fakeMail();
  const r = await post(handler(repo, mail), valid());
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { saved: true, reference: "INQ-1A2B3C4D", duplicate: false, confirmation: "accepted" });
  assert.equal(repo.calls[0][0], "create", "the database comes first");
  const args = repo.calls[0][1];
  assert.equal(args[12], true, "consent");
  assert.equal(args[13], PRIVACY_VERSION);
  assert.match(args[14], /^[0-9a-f]{64}$/, "content hash");
  assert.match(args[15], /^[0-9a-f]{64}$/, "keyed IP hash, never the address");
  assert.equal(mail.sent.length, 2);
  const client = mail.sent.find((m) => m.tags[1] === "client_confirmation");
  const internal = mail.sent.find((m) => m.tags[1] === "internal_notification");
  assert.equal(client.to.email, "ana@example.com");
  assert.equal(client.subject, "Your mixing and mastering request has been received");
  assert.equal(internal.to.email, "notify@example.org", "INQUIRY_NOTIFICATION_EMAIL");
  assert.equal(internal.replyTo.email, "ana@example.com");
  assert.match(internal.subject, /^New inquiry INQ-1A2B3C4D — Mixing — Ana Test$/);
  const completes = repo.calls.filter((c) => c[0] === "complete");
  assert.deepEqual(completes.map((c) => [c[1], c[2]]).sort(), [["client_confirmation", "accepted"], ["internal_notification", "accepted"]]);
  assert.ok(completes.every((c) => /^<msg-\d@brevo>$/.test(c[3])), "provider message ids stored");
});

test("the client e-mail repeats the customer's own summary, never internal data or third-party links", async () => {
  const repo = fakeRepo();
  const mail = fakeMail();
  await post(handler(repo, mail), valid({ notes: "Evenings only. See https://spam.example/offer" }));
  const client = mail.sent.find((m) => m.tags[1] === "client_confirmation");
  for (const leak of ["INQ-1A2B3C4D", "notify@example.org", "/admin", "11111111-2222", "spam.example", "example.com/demo"]) {
    assert.ok(!client.html.includes(leak) && !client.text.includes(leak), leak);
  }
  for (const own of ["Hello Ana,", "Mixing", "Ana Band", "@ana.band", "€500 – €1,000", "2 links received", "A five track EP", "Evenings only. See [link]"]) {
    assert.ok(client.text.includes(own), own);
  }
});

test("database failure: never a success, no e-mail sent", async () => {
  for (const [error, status, code] of [
    [Object.assign(new Error("boom"), { code: "08006" }), 503, "SERVICE_UNAVAILABLE"],
    [Object.assign(new Error("relation does not exist"), { code: "42P01" }), 503, "INQUIRIES_NOT_INSTALLED"],
    [Object.assign(new Error("Could not find the function"), { code: "PGRST202" }), 503, "INQUIRIES_NOT_INSTALLED"],
    [Object.assign(new Error("INQUIRY_RATE_LIMITED"), { code: "P0001" }), 429, "RATE_LIMITED"],
    [Object.assign(new Error("INQUIRY_INVALID"), { code: "P0001" }), 400, "INVALID_INPUT"],
  ]) {
    const mail = fakeMail();
    const r = await post(handler(fakeRepo({ failCreate: error }), mail), valid());
    assert.equal(r.status, status, code);
    assert.equal(r.json.error.code, code);
    assert.equal(r.json.saved, undefined);
    assert.equal(mail.sent.length, 0, "no e-mail without a saved inquiry");
  }
});

test("e-mail failures: inquiry kept, failure recorded, answer is honest", async () => {
  const repo = fakeRepo();
  const temporary = Object.assign(new Error("Brevo API error 503"), { retryable: true, status: 503, hint: "brevo_unavailable" });
  const permanent = Object.assign(new Error("Brevo API error 400"), { retryable: false, status: 400, hint: "brevo_sender_not_valid" });
  const mail = fakeMail({ fail: { client_confirmation: temporary, internal_notification: permanent } });
  const r = await post(handler(repo, mail), valid());
  assert.equal(r.status, 200);
  assert.equal(r.json.saved, true);
  assert.equal(r.json.confirmation, "not_sent");
  const completes = Object.fromEntries(repo.calls.filter((c) => c[0] === "complete").map((c) => [c[1], c.slice(2)]));
  assert.deepEqual(completes.client_confirmation, ["failed", null, "brevo_unavailable"]);
  assert.deepEqual(completes.internal_notification, ["abandoned", null, "brevo_sender_not_valid"]);
});

test("e-mail not configured: inquiry kept, both e-mails recorded as failed (visible to staff)", async () => {
  const repo = fakeRepo();
  const mail = fakeMail();
  const h = handler(repo, mail, { getEmail: () => { throw new Error("BREVO_API_KEY is required"); } });
  const r = await post(h, valid());
  assert.equal(r.status, 200);
  assert.equal(r.json.confirmation, "not_sent");
  const completes = repo.calls.filter((c) => c[0] === "complete");
  assert.deepEqual(completes.map((c) => [c[2], c[4]]), [["failed", "email_not_configured"], ["failed", "email_not_configured"]]);
  assert.equal(mail.sent.length, 0);
});

test("same submission again: same inquiry, accepted e-mails never sent twice, failed ones retried", async () => {
  const repo = fakeRepo();
  const flaky = Object.assign(new Error("timeout"), { retryable: true, hint: "brevo_unreachable" });
  const mail1 = fakeMail({ fail: { internal_notification: flaky } });
  const first = await post(handler(repo, mail1), valid());
  assert.equal(first.json.confirmation, "accepted");
  const mail2 = fakeMail();
  const again = await post(handler(repo, mail2), valid());
  assert.equal(again.status, 200);
  assert.equal(again.json.duplicate, true);
  assert.deepEqual(mail2.sent.map((m) => m.tags[1]), ["internal_notification"], "only the failed e-mail is retried");
});

test("bots and abuse: honeypot, too fast, other origin, rate limit", async () => {
  const repo = fakeRepo();
  const mail = fakeMail();
  const h = handler(repo, mail);
  assert.equal((await post(h, valid({ website: "spam.example" }))).json.error.code, "REQUEST_NOT_ACCEPTED");
  assert.equal((await post(h, valid({ elapsedMs: 300 }))).json.error.code, "REQUEST_NOT_ACCEPTED");
  assert.equal((await post(h, valid(), { origin: "https://evil.example" })).status, 403);
  assert.equal(repo.calls.length, 0);
  const consent = await post(h, valid({ consent: false }));
  assert.equal(consent.json.error.code, "CONSENT_REQUIRED");
  assert.deepEqual(consent.json.error.fields, ["consent"]);
  const fields = await post(h, valid({ email: "x", description: "" }));
  assert.deepEqual(fields.json.error.fields, ["email", "description"]);
  let last;
  for (let i = 0; i < 6; i += 1) last = await post(h, valid({ submissionId: `6f1c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e${String(i).padStart(2, "0")}` }));
  assert.equal(last.status, 429);
});

test("router: /api/contact?op=inquiry reaches the inquiry handler only", async () => {
  const hits = [];
  const router = createContactRouter({
    contact: async (req, res) => { hits.push("contact"); res.end(); },
    request: async (req, res) => { hits.push("request"); res.end(); },
    inquiry: async (req, res) => { hits.push("inquiry"); res.end(); },
  });
  await invoke(router, { method: "POST", query: { op: "inquiry" } });
  await invoke(router, { method: "POST", query: { op: "request" } });
  await invoke(router, { method: "POST" });
  assert.deepEqual(hits, ["inquiry", "request", "contact"]);
});

// ---------------- templates ----------------

test("customer confirmation: MRKLL voice per enquiry type, summary, not a booking, branded and e-mail safe", () => {
  const inquiry = { name: "Ana Test", email: "ana@example.com", artist: "Ana Band", instagram: "@ana", service: "live",
    description: "A live set for a festival in June.", tracks: null, deadline: "2027-06-01", links: [], budget: "over_2500", notes: null };
  const m = mails.clientConfirmation({ siteUrl: "https://mrkll.com", inquiry, serviceLabel: "Live", budgetLabel: "Over €2,500" });
  assert.equal(m.subject, "Your MRKLL LIVE request has been received");
  for (const line of [
    "MRKLL LIVE", "Your request has been received.", "Hello Ana,", "Thank you for contacting MRKLL LIVE.",
    "contact you personally", "Tuesday, 1 June 2027", "Over €2,500", "A live set for a festival in June.",
    "No date or performance is confirmed until our team agrees it with you.",
    "Thank you for considering MRKLL.", "Where Frequencies Become Reality.", "contact@mrkll.com",
  ]) {
    assert.ok(m.text.includes(line), line);
    assert.ok(m.html.includes(line.replace(/'/g, "&#039;")), `html: ${line}`);
  }
  const voice = (service) => mails.clientConfirmation({ siteUrl: "https://mrkll.com", inquiry: { ...inquiry, service }, serviceLabel: service });
  assert.equal(voice("records").subject, "Your submission to MRKLL Records has been received");
  assert.match(voice("producer").text, /evaluate your proposal/);
  assert.match(voice("clothing").text, /Your proposal has been received\.[\s\S]*evaluate it carefully before responding/);
  assert.match(voice("recording").text, /not a booking confirmation/);
  assert.match(voice("mastering").text, /not an order confirmation/);
  assert.match(voice("press").text, /does not confirm a booking, an order or an agreement/);
  for (const service of Object.keys(INQUIRY_SERVICES)) {
    assert.match(voice(service).text, /personally/, `${service}: the team follows up personally`);
    assert.doesNotMatch(voice(service).text, /\bconfirmed\b(?! until)|accepted|is booked/i, `${service}: no promise`);
  }
  assert.match(m.html, /<img src="https:\/\/mrkll\.com\/images\/icon-192\.png"[^>]*alt="MRKLL"/, "official logo from a public HTTPS address");
  assert.match(m.html, /#ff1a1a/i, "MRKLL red");
  assert.match(m.html, /role="presentation"/, "table layout");
  assert.doesNotMatch(m.html, /<script|<style|@import|fonts\.googleapis|<link\b|class="/i, "no script, no style sheet, no web font, no classes");
  assert.doesNotMatch(m.html + m.text, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, "no emoji");
  assert.doesNotMatch(m.html, /<a\b/i, "no buttons or links");
  assert.match(m.html, /font-family:Arial/);
  // No HTTPS site (local): no image, the wordmark in text.
  assert.doesNotMatch(mails.clientConfirmation({ siteUrl: "http://localhost:3000", inquiry, serviceLabel: "Live" }).html, /<img/);
});

test("internal notification: every field, escaped, link to the staff area", () => {
  const m = mails.internalNotification({
    inquiry: { id: "11111111-2222-4333-8444-555555555555", reference: "INQ-1A2B3C4D", name: "Ana <b>Test</b>", email: "ana@example.com",
      artist: null, instagram: "@ana", service: "mixing", description: "Line one\nLine two <script>", tracks: 5, deadline: "2027-03-01",
      links: ["https://example.com/demo"], budget: "500_1000", notes: "Evenings", page: "/contact.html" },
    serviceLabel: "Mixing", budgetLabel: "€500 – €1,000", submittedAt: "Sun 10 Jan 2027, 11:00 (Barcelona time)",
    adminUrl: "https://mrkll.com/admin#inquiry=11111111-2222-4333-8444-555555555555", siteUrl: "https://mrkll.com",
  });
  for (const v of ["INQ-1A2B3C4D", "ana@example.com", "Mixing", "€500 – €1,000", "Monday, 1 March 2027", "Sun 10 Jan 2027, 11:00 (Barcelona time)",
    "11111111-2222-4333-8444-555555555555", "https://example.com/demo", "Evenings", "@ana"]) {
    assert.ok(m.html.includes(v), v);
    assert.ok(m.text.includes(v), `text: ${v}`);
  }
  assert.ok(m.html.includes("Ana &lt;b&gt;Test&lt;/b&gt;") && !m.html.includes("<script>"), "escaped");
  assert.ok(m.html.includes("Line one<br>Line two"));
  assert.match(m.html, /href="https:\/\/mrkll\.com\/admin#inquiry=/);
  assert.doesNotMatch(m.subject, /[\r\n]/);
  assert.notEqual(m.html, mails.clientConfirmation({ siteUrl: "https://mrkll.com" }).html, "a separate template");
});
