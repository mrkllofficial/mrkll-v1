"use strict";

// Contact / rental requests: what the customer is told in every e-mail
// situation (missing configuration, refused key, success, timeout,
// temporary failure) and duplicate protection. The Brevo client is the real
// one, with a fake network (no request leaves the machine).

const test = require("node:test");
const assert = require("node:assert/strict");
const { createContactHandler } = require("../../api/contact");
const { getEmailConfig } = require("../../api/_lib/config");
const { sendBrevoEmail } = require("../../api/_lib/brevo");
const { postJson, SITE } = require("../helpers/http");

const KEY = "test-brevo-key-not-real";
const ENV = { BREVO_API_KEY: KEY };

const request = (o = {}) => ({
  name: "Ana García", email: "ana@example.com", phone: "+34 600 000 000", service: "rental",
  preferredDate: "2027-01-20", preferredTime: "12:00", message: "STUDIO RENTAL REQUEST — 4 hours, two people.",
  page: "/studio-rental.html", website: "", elapsedMs: 9000, submissionId: "0b8c3d0e-6f4a-4c1b-9d2e-3a4b5c6d7e8f", ...o,
});

// A fake network for the real Brevo client. `answer(call)` returns
// { status, body } or throws / hangs.
function brevoNetwork(answer) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const call = { url, headers: init.headers, payload: JSON.parse(init.body), signal: init.signal };
    calls.push(call);
    const r = await answer(call, calls.length);
    return { status: r.status, json: async () => r.body };
  };
  return { calls, fetchImpl };
}

// In-memory copy of claim_notification / complete_notification (migration 3).
function memoryRecord() {
  const rows = new Map();
  return {
    rows,
    async claimNotification(key, bookingId, kind) {
      const row = rows.get(key);
      if (!row) { rows.set(key, { kind, status: "sending", attempts: 1 }); return true; }
      if (row.status === "failed") { row.status = "sending"; row.attempts += 1; return true; }
      return false;
    },
    async completeNotification(key, outcome) {
      const row = rows.get(key);
      if (!row || row.status !== "sending") return false;
      row.status = outcome;
      return true;
    },
    async notificationStatus(key) {
      return rows.has(key) ? rows.get(key).status : null;
    },
  };
}

function setup({ env = { VERCEL_ENV: "preview", ...ENV }, network, repository, getRepository, timeoutMs = 200, dedupTimeoutMs } = {}) {
  const net = network || brevoNetwork(() => ({ status: 201, body: { messageId: "<m@brevo>" } }));
  const handler = createContactHandler({
    env,
    getSite: () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) }),
    getEmail: () => getEmailConfig(env),
    sendEmail: (msg) => sendBrevoEmail(msg, { fetchImpl: net.fetchImpl, timeoutMs }),
    getRepository: getRepository || (() => repository || memoryRecord()),
    ...(dedupTimeoutMs ? { dedupTimeoutMs } : {}),
  });
  return { handler, net };
}

const studioCalls = (net) => net.calls.filter((c) => c.payload.to[0].email === "studios@mrkll.com");
const ackCalls = (net) => net.calls.filter((c) => c.payload.to[0].email !== "studios@mrkll.com");

test("missing BREVO_API_KEY: nothing sent, customer told it failed, Preview names the variable, never a value", async () => {
  for (const env of [{ VERCEL_ENV: "preview" }, { VERCEL_ENV: "preview", BREVO_API_KEY: "   " }]) {
    const { handler, net } = setup({ env });
    const r = await postJson(handler, request());
    assert.equal(r.status, 500);
    assert.equal(r.json.sent, undefined, "never reported as sent");
    assert.equal(r.json.error.code, "CONFIG_ERROR");
    assert.deepEqual(r.json.error.diagnostic, { reason: "configuration", detail: "Missing environment variable BREVO_API_KEY" });
    assert.equal(net.calls.length, 0);
  }
  const prod = await postJson(setup({ env: { VERCEL_ENV: "production" } }).handler, request());
  assert.equal(prod.status, 500);
  assert.equal(prod.json.error.diagnostic, undefined, "Production: no diagnostic");
  assert.doesNotMatch(prod.body, /BREVO/);
});

test("invalid Brevo key (401): not sent, customer told so, the key never appears", async () => {
  const network = brevoNetwork(() => ({ status: 401, body: { code: "unauthorized", message: "Key not found" } }));
  const { handler, net } = setup({ network });
  const r = await postJson(handler, request());
  assert.equal(r.status, 503);
  assert.equal(r.json.error.code, "SERVICE_UNAVAILABLE");
  assert.match(r.json.error.message, /could not be sent/);
  assert.deepEqual(r.json.error.diagnostic, { reason: "brevo_key_invalid", providerStatus: 401 });
  assert.equal(net.calls.length, 1, "no acknowledgement for a request that was not sent");
  assert.equal(net.calls[0].headers["api-key"], KEY, "the configured key is the one used");
  assert.doesNotMatch(r.body, new RegExp(KEY));
});

test("success: studio e-mail with reply-to the customer, then the acknowledgement", async () => {
  const { handler, net } = setup();
  const r = await postJson(handler, request());
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { sent: true, confirmation: true });
  assert.equal(studioCalls(net).length, 1);
  assert.deepEqual(studioCalls(net)[0].payload.replyTo, { email: "ana@example.com", name: "Ana García" });
  assert.equal(ackCalls(net).length, 1);
  assert.equal(ackCalls(net)[0].payload.to[0].email, "ana@example.com");
});

test("timeout / unreachable provider: not sent, customer told so (never a false success)", async () => {
  // A server that never answers; only the client's own timeout ends the call.
  // (AbortSignal.timeout does not keep Node's event loop alive: hold it here.)
  const hang = brevoNetwork((call) => new Promise((_, reject) => {
    const alive = setTimeout(() => {}, 5000);
    call.signal.addEventListener("abort", () => {
      clearTimeout(alive);
      reject(Object.assign(new Error("aborted"), { name: "TimeoutError" }));
    });
  }));
  const r = await postJson(setup({ network: hang, timeoutMs: 30 }).handler, request());
  assert.equal(r.status, 503);
  assert.equal(r.json.sent, undefined);
  assert.equal(r.json.error.diagnostic.reason, "brevo_unreachable");

  const down = brevoNetwork(() => { throw new TypeError("fetch failed"); });
  const r2 = await postJson(setup({ network: down }).handler, request());
  assert.equal(r2.status, 503);
  assert.equal(r2.json.error.diagnostic.reason, "brevo_unreachable");
});

test("temporary provider failure, then the customer's retry is sent exactly once", async () => {
  const repository = memoryRecord();
  const network = brevoNetwork((call, n) => (n === 1 ? { status: 503, body: { code: "unavailable" } } : { status: 201, body: { messageId: `<m${n}>` } }));
  const { handler, net } = setup({ network, repository });
  const first = await postJson(handler, request());
  assert.equal(first.status, 503);
  const retry = await postJson(handler, request());
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.json, { sent: true, confirmation: true });
  assert.equal(studioCalls(net).length, 2, "the failed attempt and the retry");
  const again = await postJson(handler, request());
  assert.deepEqual(again.json, { sent: true, confirmation: true, duplicate: true });
  assert.equal(net.calls.length, 3, "nothing sent for the repeat");
});

test("duplicates: the same submission is e-mailed once, a new submission again", async () => {
  const repository = memoryRecord();
  const { handler, net } = setup({ repository });
  const a = await postJson(handler, request());
  const b = await postJson(handler, request());
  assert.deepEqual(a.json, { sent: true, confirmation: true });
  assert.deepEqual(b.json, { sent: true, confirmation: true, duplicate: true });
  assert.equal(studioCalls(net).length, 1);
  assert.equal(ackCalls(net).length, 1);
  // Nothing personal in the record: hashed keys, kind and status only.
  for (const [key, row] of repository.rows) {
    assert.match(key, /^contact:[0-9a-f]{40}:(studio|ack)$/);
    assert.doesNotMatch(JSON.stringify(row) + key, /ana|García|0b8c3d0e/i);
  }
  const c = await postJson(handler, request({ submissionId: "1c9d4e1f-7a5b-4d2c-8e3f-4b5c6d7e8f90" }));
  assert.deepEqual(c.json, { sent: true, confirmation: true });
  assert.equal(studioCalls(net).length, 2);
});

test("duplicates: a double click while the first is sending never sends twice", async () => {
  const repository = memoryRecord();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const network = brevoNetwork(async () => { await gate; return { status: 201, body: { messageId: "<m>" } }; });
  const { handler, net } = setup({ network, repository });
  const first = postJson(handler, request());
  await new Promise((r) => setTimeout(r, 20));
  const second = await postJson(handler, request());
  assert.equal(second.status, 409);
  assert.equal(second.json.error.code, "REQUEST_IN_PROGRESS");
  release();
  assert.equal((await first).status, 200);
  assert.equal(studioCalls(net).length, 1);
});

test("a failed acknowledgement is reported to the customer (confirmation false), the request stays sent", async () => {
  const network = brevoNetwork((call) => (call.payload.to[0].email === "studios@mrkll.com"
    ? { status: 201, body: { messageId: "<m>" } } : { status: 400, body: { code: "invalid_parameter" } }));
  const repository = memoryRecord();
  const { handler } = setup({ network, repository });
  const r = await postJson(handler, request());
  assert.deepEqual(r.json, { sent: true, confirmation: false });
  const again = await postJson(handler, request());
  assert.equal(again.json.duplicate, true);
});

test("duplicate record unavailable (no database, error, slow): the request is still sent", async () => {
  for (const getRepository of [
    () => { throw Object.assign(new Error("Missing environment variable SUPABASE_URL"), { name: "ConfigError" }); },
    () => ({ claimNotification: async () => { throw new Error("relation does not exist"); } }),
    () => ({ claimNotification: () => new Promise(() => {}) }),
  ]) {
    const { handler, net } = setup({ getRepository, dedupTimeoutMs: 30 });
    const r = await postJson(handler, request());
    assert.equal(r.status, 200);
    assert.equal(r.json.sent, true);
    assert.equal(studioCalls(net).length, 1);
  }
});

test("requests without a submission id (older page) are sent as before", async () => {
  let touched = false;
  const { handler, net } = setup({ getRepository: () => { touched = true; return memoryRecord(); } });
  for (const submissionId of [undefined, "", "short", "x".repeat(65), "../../etc"]) {
    const r = await postJson(handler, request({ submissionId }));
    assert.equal(r.status, 200);
  }
  assert.equal(touched, false, "no record without a valid id");
  assert.equal(studioCalls(net).length, 5);
});
