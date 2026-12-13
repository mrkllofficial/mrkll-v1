"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createBookingStatusHandler } = require("../../api/booking-status");
const { createContactHandler, validateContact } = require("../../api/contact");
const { EmailError } = require("../../api/_lib/brevo");
const { invoke, postJson, SITE } = require("../helpers/http");

// ---------------------------------------------------------------------
// GET /api/booking-status
// ---------------------------------------------------------------------

const SESSION = "cs_test_a1B2c3D4e5F6g7H8";

function booking(o = {}) {
  return {
    id: "3f2b9c1e-8d4a-4b6f-9a1c-2e5d7f8a9b0c", reference: "MRK-1A2B3C4D", status: "confirmed", package_id: "pro",
    package_name: "Recording Pro", starts_at: "2026-12-17T09:00:00Z", ends_at: "2026-12-17T13:00:00Z",
    price_cents: 20000, amount_paid_cents: 20000, currency: "eur", timezone: "Europe/Madrid",
    customer_name: "Ana García", customer_email: "ana@example.com", customer_phone: "+34 600 000 000",
    stripe_payment_intent_id: "pi_secret_value", ...o,
  };
}

function statusSetup({ found = booking(), session = { payment_status: "unpaid", status: "open" }, stripeFails = false, repoFails = false } = {}) {
  const calls = { find: [], retrieve: [] };
  const repo = {
    async findBookingBySession(id) {
      calls.find.push(id);
      if (repoFails) throw new Error("db down");
      return found;
    },
  };
  const stripe = {
    checkout: { sessions: { async retrieve(id) { calls.retrieve.push(id); if (stripeFails) throw new Error("stripe down"); return session; } } },
  };
  const handler = createBookingStatusHandler({ getRepository: () => repo, getStripe: () => stripe });
  return { handler, calls };
}

const get = (handler, sessionId) => invoke(handler, { query: sessionId === undefined ? {} : { session_id: sessionId } });

test("booking-status: confirmed booking, local times, no personal data", async () => {
  const { handler, calls } = statusSetup();
  const r = await get(handler, SESSION);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, {
    status: "confirmed", reference: "MRK-1A2B3C4D", packageId: "pro", packageName: "Recording Pro", date: "2026-12-17",
    startTime: "10:00", endTime: "14:00", timezone: "Europe/Madrid", amountCents: 20000, currency: "EUR", testMode: true,
  });
  assert.equal(r.headers["cache-control"], "no-store");
  assert.equal(calls.retrieve.length, 0, "final states never call Stripe");
  for (const secret of ["Ana", "ana@example.com", "600 000", "pi_secret_value"]) assert.ok(!r.body.includes(secret), secret);
});

test("booking-status: final states are mapped", async () => {
  for (const [db, api] of [["needs_review", "review"], ["payment_conflict", "conflict"], ["refunded", "refunded"]]) {
    const { handler } = statusSetup({ found: booking({ status: db }) });
    assert.equal((await get(handler, SESSION)).json.status, api);
  }
});

test("booking-status: webhook not arrived yet -> processing when Stripe says paid", async () => {
  const { handler, calls } = statusSetup({ found: booking({ status: "pending_payment", amount_paid_cents: null }), session: { payment_status: "paid", status: "complete" } });
  const r = await get(handler, SESSION);
  assert.equal(r.json.status, "processing");
  assert.equal(r.json.amountCents, 20000, "falls back to the price");
  assert.deepEqual(calls.retrieve, [SESSION]);
});

test("booking-status: unpaid, expired and Stripe failures", async () => {
  let s = statusSetup({ found: booking({ status: "pending_payment" }), session: { payment_status: "unpaid", status: "open" } });
  assert.equal((await get(s.handler, SESSION)).json.status, "awaiting_payment");
  s = statusSetup({ found: booking({ status: "expired" }), session: { payment_status: "unpaid", status: "expired" } });
  assert.equal((await get(s.handler, SESSION)).json.status, "expired");
  s = statusSetup({ found: booking({ status: "expired" }), session: { payment_status: "paid", status: "complete" } });
  assert.equal((await get(s.handler, SESSION)).json.status, "processing", "paid late: the webhook will settle it");
  s = statusSetup({ found: booking({ status: "pending_payment" }), stripeFails: true });
  assert.equal((await get(s.handler, SESSION)).json.status, "processing");
});

test("booking-status: invalid ids are rejected before any lookup; unknown -> 404; errors -> 503", async () => {
  const { handler, calls } = statusSetup();
  for (const bad of [undefined, "", "cs_test_", "pi_123456789", "cs_test_abc$def123", ["cs_test_a1B2c3D4e5"], "cs_prod_a1B2c3D4e5F6"]) {
    const r = await invoke(handler, { query: bad === undefined ? {} : { session_id: bad } });
    assert.equal(r.status, 400, String(bad));
  }
  assert.equal(calls.find.length, 0);
  assert.equal((await get(statusSetup({ found: null }).handler, SESSION)).status, 404);
  const down = await get(statusSetup({ repoFails: true }).handler, SESSION);
  assert.equal(down.status, 503);
  assert.ok(!down.body.includes("db down"));
  assert.equal((await invoke(handler, { method: "POST", query: { session_id: SESSION } })).status, 405);
  const noConfig = createBookingStatusHandler({ getRepository: () => { throw new Error("Missing SUPABASE_URL"); } });
  const r = await get(noConfig, SESSION);
  assert.equal(r.status, 500);
  assert.ok(!r.body.includes("SUPABASE"));
});

// ---------------------------------------------------------------------
// POST /api/contact
// ---------------------------------------------------------------------

const EMAIL = {
  apiKey: "test-key",
  sender: { email: "studios@mrkll.com", name: "MRKLL Studios" },
  studio: { email: "studios@mrkll.com", name: "MRKLL Studios" },
};

const valid = (o = {}) => ({
  name: "Ana García", email: "Ana@Example.com", phone: "+34 600 000 000", service: "mixing",
  projectType: "Single", preferredDate: "2027-01-20", preferredTime: "18:30", message: "Hello, I would like a mix for my single.",
  page: "/booking.html", website: "", elapsedMs: 12000, ...o,
});

// sent: messages to the studio · acks: acknowledgements to the sender.
function contactSetup({ fail, failAck, limits, env = {} } = {}) {
  const sent = [];
  const acks = [];
  const handler = createContactHandler({
    ...(limits || {}),
    env,
    getSite: () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) }),
    getEmail: () => EMAIL,
    sendEmail: async (msg) => {
      const toStudio = msg.to === EMAIL.studio;
      if (fail && toStudio) throw fail;
      if (failAck && !toStudio) throw failAck;
      (toStudio ? sent : acks).push(msg);
      return { messageId: "m1" };
    },
  });
  return { handler, sent, acks };
}

test("contact: a valid request is e-mailed to the studio, reply-to the sender", async () => {
  const { handler, sent } = contactSetup();
  const r = await postJson(handler, valid());
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { sent: true, confirmation: true });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, EMAIL.studio);
  assert.deepEqual(sent[0].replyTo, { email: "ana@example.com", name: "Ana García" });
  assert.equal(sent[0].subject, "Website request — Mixing — Ana García");
  assert.ok(sent[0].text.includes("Hello, I would like a mix"));
  assert.deepEqual(sent[0].tags, ["mrkll-website", "contact-mixing"]);
});

test("contact: studio rental and Mix & Master requests are accepted as their own services", async () => {
  const { handler, sent } = contactSetup();
  for (const [service, label] of [["rental", "Studio Rental"], ["mixmaster", "Mixing + Mastering"], ["records", "Records — Artist Submission"]]) {
    const r = await postJson(handler, valid({ service, projectType: "", page: "/studio-rental.html" }));
    assert.equal(r.status, 200, service);
    const msg = sent[sent.length - 1];
    assert.equal(msg.subject, `Website request — ${label} — Ana García`);
    assert.deepEqual(msg.tags, ["mrkll-website", `contact-${service}`]);
  }
  const bad = await postJson(handler, valid({ service: "rental-free" }));
  assert.equal(bad.status, 400);
});

test("contact: the sender gets a fixed-text confirmation that repeats nothing they typed", async () => {
  const { handler, acks } = contactSetup();
  const r = await postJson(handler, valid({
    service: "rental", name: "Visit http://spam.example now", message: "Buy pills at http://spam.example — very cheap!",
    preferredDate: "2027-01-20", preferredTime: "10:00",
  }));
  assert.equal(r.status, 200);
  assert.equal(acks.length, 1);
  const a = acks[0];
  assert.deepEqual(a.to, { email: "ana@example.com" });
  assert.deepEqual(a.replyTo, EMAIL.studio);
  assert.equal(a.subject, "MRKLL Studios — we received your Studio Rental request");
  assert.match(a.text, /not a booking yet/);
  assert.match(a.text, /2027-01-20/);
  assert.doesNotMatch(a.text + a.html, /spam\.example|pills|Visit/, "nothing typed by the sender is relayed");
  assert.deepEqual(a.tags, ["mrkll-website", "contact-ack-rental"]);
});

test("contact: a failed confirmation does not undo an accepted request, and is reported", async () => {
  const { handler, sent } = contactSetup({ failAck: new EmailError("Brevo API error 400", { status: 400 }) });
  const r = await postJson(handler, valid({ service: "rental" }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { sent: true, confirmation: false });
  assert.equal(sent.length, 1, "the studio has the request");
});

test("contact: provider failures name a reason on Preview only, never in Production", async () => {
  const { brevoHint } = require("../../api/_lib/brevo");
  const fail = new EmailError("Brevo API error 401 (unauthorized)", { status: 401, code: "unauthorized", hint: brevoHint(401, { message: "We have detected you are using an unrecognised IP address 203.0.113.9" }) });
  const preview = await postJson(contactSetup({ fail, env: { VERCEL_ENV: "preview" } }).handler, valid({ service: "rental" }));
  assert.equal(preview.status, 503);
  assert.deepEqual(preview.json.error.diagnostic, { reason: "brevo_ip_not_authorised", providerStatus: 401 });
  assert.doesNotMatch(preview.body, /203\.0\.113/);
  const prod = await postJson(contactSetup({ fail, env: { VERCEL_ENV: "production" } }).handler, valid({ service: "rental" }));
  assert.equal(prod.status, 503);
  assert.equal(prod.json.error.diagnostic, undefined);
  const missing = createContactHandler({ env: { VERCEL_ENV: "preview" }, getSite: () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) }),
    getEmail: () => require("../../api/_lib/config").getEmailConfig({}) });
  const m = await postJson(missing, valid());
  assert.equal(m.status, 500);
  assert.deepEqual(m.json.error.diagnostic, { reason: "configuration", detail: "Missing environment variable BREVO_API_KEY" });
  for (const [status, message, hint] of [[401, "Key not found", "brevo_key_invalid"], [400, "Sender is not valid", "brevo_sender_not_valid"],
    [403, "Your account is not yet activated", "brevo_account_not_activated"], [500, "", "brevo_unavailable"]]) {
    assert.equal(brevoHint(status, { message }), hint);
  }
});

test("contact: field validation reports the invalid fields", async () => {
  const { handler, sent } = contactSetup();
  const r = await postJson(handler, valid({
    name: "A", email: "nope", phone: "abc", service: "hack", projectType: "Mixtape", preferredDate: "2027-02-30",
    preferredTime: "25:00", message: "short",
  }));
  assert.equal(r.status, 400);
  assert.deepEqual(r.json.error.fields.sort(), ["email", "message", "name", "phone", "preferredDate", "preferredTime", "projectType", "service"]);
  assert.equal(sent.length, 0);
  assert.equal(validateContact(valid({ phone: "", projectType: "", preferredDate: "" })).data.phone, "");
  assert.equal(validateContact(valid({ message: "x".repeat(3001) })).fields[0], "message");
});

test("contact: bots are answered like people but nothing is sent", async () => {
  for (const o of [{ website: "http://spam.example" }, { elapsedMs: 300 }, { elapsedMs: undefined }, { elapsedMs: "abc" }]) {
    const { handler, sent } = contactSetup();
    const r = await postJson(handler, valid(o));
    assert.equal(r.status, 200);
    assert.equal(sent.length, 0, JSON.stringify(o));
  }
});

test("contact: header injection in the subject is neutralised", async () => {
  const { handler, sent } = contactSetup();
  const r = await postJson(handler, valid({ name: "Ana\r\nBcc: victim@example.com" }));
  assert.equal(r.status, 400, "multi-line names are refused");
  assert.deepEqual(r.json.error.fields, ["name"]);
  assert.equal(sent.length, 0);
  // Defence in depth: the template flattens line breaks anyway.
  const { templates } = require("../../api/_lib/emails");
  assert.ok(!/[\r\n]/.test(templates.contact_request({ name: "A\r\nBcc: x", email: "a@b.co", serviceLabel: "Recording", message: "m" }).subject));
});

test("contact: origin, content type, method and provider failures", async () => {
  const { handler } = contactSetup();
  assert.equal((await postJson(handler, valid(), { origin: "https://evil.example" })).status, 403);
  assert.equal((await invoke(handler, { method: "POST", headers: { "content-type": "text/plain", origin: SITE }, body: "x" })).status, 415);
  assert.equal((await invoke(handler, { method: "GET" })).status, 405);
  const down = contactSetup({ fail: new EmailError("Brevo API error 500", { retryable: true, status: 500 }) });
  const r = await postJson(down.handler, valid());
  assert.equal(r.status, 503);
  assert.ok(!r.body.includes("Brevo"));
  const noConfig = createContactHandler({ getSite: () => { throw new Error("Missing SITE_URL"); } });
  const c = await postJson(noConfig, valid());
  assert.equal(c.status, 500);
  assert.ok(!c.body.includes("SITE_URL"));
});

test("contact: the e-mail lists every field, the page is sanitised", async () => {
  const { handler, sent } = contactSetup();
  await postJson(handler, valid({ service: "Recording", page: "javascript:alert(1)" }));
  const t = sent[0].text;
  for (const part of ["Ana García", "ana@example.com", "+34 600 000 000", "Recording", "Single", "2027-01-20", "18:30"]) assert.ok(t.includes(part), part);
  assert.ok(t.includes("Sent from: —"));
  assert.deepEqual(sent[0].tags, ["mrkll-website", "contact-recording"]);
});

test("contact: a 3000-character message in any script fits; larger bodies are refused", async () => {
  const { handler, sent } = contactSetup();
  assert.equal((await postJson(handler, valid({ message: "日本語のメッセージ".repeat(333) }))).status, 200);
  assert.equal(sent.length, 1);
  const big = await invoke(handler, {
    method: "POST", headers: { "content-type": "application/json", origin: SITE }, stream: JSON.stringify(valid({ message: "x".repeat(20000) })),
  });
  assert.equal(big.status, 413);
});

test("contact: rate limited per client and per instance; invalid requests do not count", async () => {
  const { createRateLimiter } = require("../../api/_lib/rate-limit");
  let now = 0;
  const perClient = createRateLimiter({ limit: 2, windowMs: 1000, now: () => now });
  const perInstance = createRateLimiter({ limit: 3, windowMs: 1000, now: () => now });
  const { handler, sent } = contactSetup({ limits: { perClient, perInstance } });
  for (let i = 0; i < 5; i++) assert.equal((await postJson(handler, valid({ email: "bad" }))).status, 400);
  assert.equal((await postJson(handler, valid())).status, 200);
  assert.equal((await postJson(handler, valid())).status, 200);
  const limited = await postJson(handler, valid());
  assert.equal(limited.status, 429);
  assert.equal(limited.json.error.code, "RATE_LIMITED");
  assert.ok(Number(limited.headers["retry-after"]) >= 1);
  assert.equal((await postJson(handler, valid(), { ip: "198.51.100.7" })).status, 200, "another client");
  assert.equal((await postJson(handler, valid(), { ip: "198.51.100.8" })).status, 429, "instance limit");
  now = 1500;
  assert.equal((await postJson(handler, valid())).status, 200, "window over");
  assert.equal(sent.length, 4);
});

test("rate limiter keeps memory bounded", () => {
  const { createRateLimiter } = require("../../api/_lib/rate-limit");
  let now = 0;
  const rl = createRateLimiter({ limit: 1, windowMs: 1000, maxKeys: 3, now: () => now });
  for (const k of ["a", "b", "c", "d", "e"]) rl.take(k);
  assert.ok(rl.size() <= 3);
  assert.equal(rl.take("e").allowed, false);
  now = 2000;
  assert.equal(rl.take("e").allowed, true);
});
