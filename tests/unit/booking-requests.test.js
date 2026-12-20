"use strict";

// WhatsApp booking requests: registration endpoint (/api/contact?op=request),
// the two-step browser flow (js/whatsapp.js), staff validation for
// confirming requests and manual Mix & Master orders.
// The database side (migrations 9 and 10) is tested in supabase/tests/.

const test = require("node:test");
const assert = require("node:assert/strict");
const { invoke, postJson, SITE } = require("../helpers/http");
const { createRequestHandler, validateRequest } = require("../../api/_lib/request-create");
const { createContactRouter, SERVICES } = require("../../api/contact");
const { validateConfirm } = require("../../api/admin/agenda");
const { validateManualOrder } = require("../../api/admin/orders");
const orders = require("../../api/_lib/orders");
const { templates } = require("../../api/_lib/emails");
const wa = require("../../js/whatsapp.js");

const KEY = "WABCDEFGHJKMNPQRS-1234ABCD";
const site = () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) });
const pgError = (code, message) => Object.assign(new Error(message || code), { code });

function setup({ fail = null, salt = "unit-salt-".repeat(4), created = true } = {}) {
  const calls = [];
  const repo = {
    async requestCreate(...args) {
      calls.push(args);
      if (fail) throw fail;
      return { created, reference: "MRK-R-7K3M9Q2X", kind: args[1] };
    },
  };
  const handler = createRequestHandler({
    projectServices: SERVICES, getSite: site, getRepository: () => repo,
    getSalt: () => { if (!salt) throw new Error("BOOKING_IP_SALT missing"); return salt; },
  });
  return { handler, calls };
}
const body = (o = {}) => ({ clientRef: KEY, kind: "recording", serviceId: "pro", date: "2027-03-10", time: "12:00", people: "2", website: "", elapsedMs: 8000, ...o });

// ---------------------------------------------------------------------
// validation
// ---------------------------------------------------------------------

test("request validation: price snapshot and duration come from the server catalogue, never from the browser", () => {
  const rec = validateRequest(body({ priceCents: 1, grossCents: 1 }), SERVICES).data;
  assert.equal(rec.kind, "recording");
  assert.equal(rec.duration, 240);
  assert.equal(rec.price.grossCents, 11989);
  assert.equal(rec.price.netCents + rec.price.taxCents, rec.price.grossCents);
  const rental = validateRequest(body({ kind: "rental", serviceId: "day", time: "10:00" }), SERVICES).data;
  assert.equal(rental.serviceLabel, "Studio rental — full day (8 hours)");
  assert.equal(rental.duration, 480);
  assert.equal(rental.price.grossCents, 14989);
  const mix = validateRequest(body({ kind: "mix", serviceId: "mix-bv" }), SERVICES).data;
  assert.equal(mix.date, null, "a mix order has no date");
  assert.equal(mix.time, null);
  assert.equal(mix.price.netCents, 7429);
  const project = validateRequest(body({ kind: "project", serviceId: "content", date: "", time: "" }), SERVICES).data;
  assert.equal(project.price, null, "a project has no fixed price");
  assert.equal(project.date, null);
  assert.equal(validateRequest(body({ kind: "project", serviceId: "other", time: "" }), SERVICES).data.date, "2027-03-10");
});

test("request validation: unknown kinds, services, keys, dates and times are refused field by field", () => {
  const f = (o) => validateRequest(body(o), SERVICES).fields;
  assert.deepEqual(f({ kind: "gift" }), ["kind"]);
  assert.deepEqual(f({ serviceId: "platinum" }), ["serviceId"]);
  assert.deepEqual(f({ serviceId: "__proto__" }), ["serviceId"]);
  assert.deepEqual(f({ kind: "rental", serviceId: "3" }), ["serviceId"]);
  assert.deepEqual(f({ clientRef: "short" }), ["clientRef"]);
  assert.deepEqual(f({ clientRef: "x".repeat(81) }), ["clientRef"]);
  assert.deepEqual(f({ clientRef: "has spaces in it, sixteen+" }), ["clientRef"]);
  assert.deepEqual(f({ date: "2027-02-30" }), ["date"]);
  assert.deepEqual(f({ time: "24:00" }), ["time"]);
  assert.deepEqual(f({ kind: "rental", serviceId: "4", date: "", time: "" }), ["date", "time"], "rental needs date and time");
  assert.deepEqual(f({ kind: "project", serviceId: "content", date: "", time: "10:00" }), ["time"], "a project time needs a date");
});

test("studio capacity: 1 to 4 people for sessions and rentals; more is refused as over capacity, never stored", () => {
  const catalog = require("../../api/_lib/catalog");
  assert.equal(catalog.STUDIO_MAX_PEOPLE, 4, "approved capacity");
  assert.equal(wa.MAX_PEOPLE, catalog.STUDIO_MAX_PEOPLE, "the browser mirror matches the server");
  const v = (o) => validateRequest(body(o), SERVICES);
  for (const kind of [["recording", "pro"], ["rental", "4"]]) {
    for (const ok of ["1", "4", 3]) assert.ok(v({ kind: kind[0], serviceId: kind[1], people: ok }).data, `${kind[0]}: ${ok} people`);
    for (const over of ["5", 5, "12", "999"]) {
      const r = v({ kind: kind[0], serviceId: kind[1], people: over });
      assert.deepEqual(r.fields, ["people"], `${kind[0]}: ${over} people refused`);
      assert.equal(r.capacity, true, "named as over capacity");
    }
    for (const bad of [undefined, "", "0", "-1", "2.5", "two", "4 people", [], {}, null, "1e1"]) {
      const r = v({ kind: kind[0], serviceId: kind[1], people: bad });
      assert.deepEqual(r.fields, ["people"], `${kind[0]}: people ${JSON.stringify(bad)} refused`);
      assert.equal(r.capacity, undefined, "not a capacity refusal");
    }
  }
  assert.ok(v({ kind: "project", serviceId: "content", people: undefined }).data, "a project may leave the people count out");
  assert.equal(v({ kind: "project", serviceId: "content", people: "6" }).capacity, true, "…but never over the capacity");
  assert.ok(v({ kind: "mix", serviceId: "mix-bv", people: "9" }).data, "mixing: nobody comes to the studio, the count is ignored");
  assert.ok(!("people" in v({ kind: "rental", serviceId: "4", people: "3" }).data), "the count is checked, not stored");
});

test("register: over capacity answers CAPACITY_EXCEEDED before the database; the browser shows no WhatsApp step", async () => {
  const { handler, calls } = setup();
  for (const kind of [["recording", "pro"], ["rental", "day"]]) {
    const r = await postJson(handler, body({ kind: kind[0], serviceId: kind[1], time: "10:00", people: "5" }));
    assert.equal(r.status, 400);
    assert.equal(r.json.error.code, "CAPACITY_EXCEEDED");
    assert.equal(r.json.error.maxPeople, 4);
    assert.match(r.json.error.message, /up to 4 people/);
  }
  const missing = await postJson(handler, body({ people: undefined }));
  assert.equal(missing.json.error.code, "INVALID_INPUT");
  assert.deepEqual(missing.json.error.fields, ["people"]);
  assert.equal(calls.length, 0, "nothing reached the database");

  assert.equal(wa.peopleProblem("4"), null);
  assert.equal(wa.peopleProblem("1"), null);
  assert.match(wa.peopleProblem("5"), /up to 4 people/);
  assert.match(wa.peopleProblem(""), /how many people/);
  assert.match(wa.peopleProblem("0"), /how many people/);
  assert.match(wa.peopleProblem("5+"), /how many people/);

  const sent = [];
  const fetch = async (url, init) => { sent.push(JSON.parse(init.body)); return { status: 400, json: async () => ({ error: { code: "CAPACITY_EXCEEDED", maxPeople: 4 } }) }; };
  const submit = wa.createRequestFlow({ fetch, startedAt: Date.now() - 9000 });
  const out = await submit({ kind: "rental", serviceId: "4", date: "2027-03-10", time: "12:00", people: "5", summary: [], compose: () => "text" });
  assert.equal(sent[0].people, "5", "the count is sent for the server check");
  assert.deepEqual(out, { registered: false, reference: null, link: null, code: "CAPACITY_EXCEEDED" }, "no WhatsApp link over the capacity");
});

// ---------------------------------------------------------------------
// endpoint
// ---------------------------------------------------------------------

test("register: answers the server reference; the database gets the snapshot and a keyed address hash, never the address or personal data", async () => {
  const { handler, calls } = setup();
  const r = await postJson(handler, body({ name: "Ana", email: "ana@example.com", phone: "+34 600", notes: "hello" }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { registered: true, reference: "MRK-R-7K3M9Q2X", duplicate: false });
  assert.equal(r.headers["cache-control"], "no-store");
  assert.equal(calls.length, 1);
  const [clientRef, kind, serviceId, label, date, time, duration, gross, net, vat, bps, ipHash] = calls[0];
  assert.deepEqual([clientRef, kind, serviceId, label, date, time, duration], [KEY, "recording", "pro", "Recording Pro", "2027-03-10", "12:00", 240]);
  assert.deepEqual([gross, net + vat, bps], [11989, 11989, 2100]);
  assert.match(ipHash, /^[0-9a-f]{64}$/);
  const sent = JSON.stringify(calls[0]);
  for (const s of ["203.0.113.10", "Ana", "ana@example.com", "+34 600", "hello"]) assert.ok(!sent.includes(s), `${s} never reaches the database`);
});

test("register: a repeated request reports the same reference as a duplicate", async () => {
  const { handler } = setup({ created: false });
  const r = await postJson(handler, body());
  assert.equal(r.status, 200);
  assert.equal(r.json.duplicate, true);
  assert.equal(r.json.reference, "MRK-R-7K3M9Q2X");
});

test("register: anti-abuse checks from /api/contact (origin, honeypot, minimum time) stop the request before the database", async () => {
  const { handler, calls } = setup();
  assert.equal((await postJson(handler, body(), { origin: "https://evil.example" })).status, 403);
  const bot = await postJson(handler, body({ website: "http://spam" }));
  assert.equal(bot.status, 400);
  assert.equal(bot.json.error.code, "REQUEST_NOT_ACCEPTED");
  assert.equal((await postJson(handler, body({ elapsedMs: 300 }))).json.error.code, "REQUEST_NOT_ACCEPTED");
  assert.equal((await postJson(handler, body({ elapsedMs: "soon" }))).json.error.code, "REQUEST_NOT_ACCEPTED");
  const bad = await postJson(handler, body({ kind: "rental", serviceId: "9" }));
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.json.error.fields, ["serviceId"]);
  assert.equal((await invoke(handler, { method: "GET" })).status, 405);
  assert.equal(calls.length, 0, "nothing reached the database");
});

test("register: limited per client in memory, then by the database", async () => {
  const { createRateLimiter } = require("../../api/_lib/rate-limit");
  const calls = [];
  const handler = createRequestHandler({
    projectServices: SERVICES, getSite: site, getSalt: () => "s".repeat(32),
    getRepository: () => ({ async requestCreate(...a) { calls.push(a); return { created: true, reference: "MRK-R-7K3M9Q2X" }; } }),
    perClient: createRateLimiter({ limit: 2, windowMs: 60000 }),
  });
  assert.equal((await postJson(handler, body())).status, 200);
  assert.equal((await postJson(handler, body())).status, 200);
  const third = await postJson(handler, body());
  assert.equal(third.status, 429);
  assert.ok(Number(third.headers["retry-after"]) > 0);
  assert.equal((await postJson(handler, body(), { ip: "198.51.100.7" })).status, 200, "another address is not affected");
  assert.equal(calls.length, 3);
});

test("register: database refusals and outages are named; the page always gets an honest failure", async () => {
  const cases = [
    [pgError("P0001", "REQUEST_RATE_LIMITED"), 429, "RATE_LIMITED"],
    [pgError("P0001", "REQUEST_IN_PAST"), 400, "REQUEST_IN_PAST"],
    [pgError("P0001", "REQUEST_TOO_FAR"), 400, "REQUEST_TOO_FAR"],
    [pgError("P0001", "REQUEST_INVALID"), 400, "INVALID_INPUT"],
    [pgError("42883"), 503, "REQUESTS_NOT_INSTALLED"],
    [pgError("42P01"), 503, "REQUESTS_NOT_INSTALLED"],
    [pgError("PGRST202"), 503, "REQUESTS_NOT_INSTALLED"],
    [new Error("connection refused"), 503, "SERVICE_UNAVAILABLE"],
  ];
  for (const [error, status, code] of cases) {
    const { handler } = setup({ fail: error });
    const r = await postJson(handler, body());
    assert.equal(r.status, status, code);
    assert.equal(r.json.error.code, code);
    assert.ok(!r.body.includes("connection refused"), "internal errors are not shown");
  }
});

test("register: without the address salt the request is still registered, with no address hash", async () => {
  const { handler, calls } = setup({ salt: null });
  assert.equal((await postJson(handler, body())).status, 200);
  assert.equal(calls[0][11], null);
});

test("/api/contact router: op=request registers, the contact form is unchanged, unknown operations are 404", async () => {
  const seen = [];
  const router = createContactRouter({
    contact: async (req, res) => { seen.push("contact"); res.statusCode = 204; res.end(); },
    request: async (req, res) => { seen.push("request"); res.statusCode = 204; res.end(); },
  });
  await invoke(router, { method: "POST", url: "/api/contact?op=request", query: { op: "request" } });
  await invoke(router, { method: "POST", url: "/api/contact", query: {} });
  const other = await invoke(router, { method: "POST", url: "/api/contact?op=admin", query: { op: "admin" } });
  assert.deepEqual(seen, ["request", "contact"]);
  assert.equal(other.status, 404);
});

// ---------------------------------------------------------------------
// js/whatsapp.js — two steps
// ---------------------------------------------------------------------

test("request key: the same request keeps its key; any change of service, date or time gives a new one; notes never enter it", () => {
  const s = "ABCDEFGHJKMNPQRS";
  const k = wa.requestKey(s, "rental", "4", "2027-03-10", "12:00");
  assert.match(k, /^[A-Za-z0-9-]{16,80}$/);
  assert.equal(wa.requestKey(s, "rental", "4", "2027-03-10", "12:00"), k);
  assert.notEqual(wa.requestKey(s, "rental", "4", "2027-03-10", "13:00"), k);
  assert.notEqual(wa.requestKey(s, "rental", "6", "2027-03-10", "12:00"), k);
  assert.notEqual(wa.requestKey("ZZZZZZZZZZZZZZZZ", "rental", "4", "2027-03-10", "12:00"), k, "another browser session, another key");
  assert.notEqual(wa.requestKey(s, "mix", "mix-bv", "", "", "track a"), wa.requestKey(s, "mix", "mix-bv", "", "", "track b"), "two tracks are two orders");
  assert.equal(wa.requestKey.length, 6, "no parameter for notes or contact details");
});

function flowWith(respond) {
  const posts = [];
  const button = { disabled: false, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; } };
  const submit = wa.createRequestFlow({
    button, status: null, startedAt: Date.now() - 5000,
    fetch: (url, init) => { posts.push({ url, body: JSON.parse(init.body) }); return respond(posts.length); },
  });
  return { submit, posts, button };
}
const reply = (status, json) => Promise.resolve({ status, json: () => Promise.resolve(json) });
const req = (o = {}) => ({
  kind: "recording", serviceId: "pro", date: "2027-03-10", time: "12:00",
  compose: (ref) => `Hello\nReference: ${ref}\nName: Ana`, ...o,
});

test("flow: registered → the WhatsApp link carries the server reference; only service, date and time are sent", async () => {
  const { submit, posts } = flowWith(() => reply(200, { registered: true, reference: "MRK-R-7K3M9Q2X", duplicate: false }));
  const r = await submit(req());
  assert.equal(r.registered, true);
  assert.equal(r.reference, "MRK-R-7K3M9Q2X");
  const text = new URL(r.link).searchParams.get("text");
  assert.match(text, /Reference: MRK-R-7K3M9Q2X/);
  assert.equal(new URL(r.link).host, "wa.me");
  assert.equal(posts[0].url, "/api/contact?op=request");
  assert.deepEqual(Object.keys(posts[0].body).sort(), ["clientRef", "date", "elapsedMs", "kind", "serviceId", "time", "website"]);
  assert.ok(!JSON.stringify(posts[0].body).includes("Ana"), "the message (with personal data) is never sent to the server");
  assert.ok(posts[0].body.elapsedMs >= 5000);
});

test("flow: a retry sends the same key; a double click while registering is ignored", async () => {
  let release;
  const { submit, posts, button } = flowWith(() => new Promise((ok) => { release = () => ok({ status: 200, json: () => Promise.resolve({ registered: true, reference: "MRK-R-7K3M9Q2X" }) }); }));
  const first = submit(req());
  assert.equal(button.disabled, true, "the button is disabled while registering");
  assert.equal(await submit(req()), null, "second click ignored");
  release();
  await first;
  assert.equal(button.disabled, false);
  const again = submit(req());
  release();
  const r = await again;
  assert.equal(posts.length, 2);
  assert.equal(posts[0].body.clientRef, posts[1].body.clientRef, "same request, same idempotency key");
  assert.equal(r.duplicate, true, "the page says it is the same request");
});

test("flow: any failure is reported as NOT registered, and WhatsApp is still offered with no invented reference", async () => {
  for (const respond of [
    () => reply(503, { error: { code: "REQUESTS_NOT_INSTALLED", message: "x" } }),
    () => reply(429, { error: { code: "RATE_LIMITED" } }),
    () => reply(200, { registered: true, reference: "MRK-NOT-SERVER" }),
    () => reply(200, null),
    () => Promise.reject(new TypeError("Failed to fetch")),
  ]) {
    const { submit } = flowWith(respond);
    const r = await submit(req());
    assert.equal(r.registered, false);
    assert.equal(r.reference, null);
    const text = new URL(r.link).searchParams.get("text");
    assert.match(text, new RegExp("Reference: " + wa.UNREGISTERED_REF));
    assert.doesNotMatch(text, /MRK-R-/);
  }
});

// ---------------------------------------------------------------------
// staff: confirming requests, manual orders
// ---------------------------------------------------------------------

const ID = "3f2b9c1e-8d4a-4b6f-9a1c-2e5d7f8a9b0c";

test("staff confirmation: name required, times all-or-none, explicit short-notice choice, valid kind and amount", () => {
  const ok = validateConfirm({ id: ID, name: "Ana", shortNotice: false });
  assert.equal(ok.data.startDate, null, "no times: the requested time is kept");
  assert.equal(ok.data.priceCents, null, "no amount: the request's snapshot is used");
  assert.match(validateConfirm({ id: "x", name: "Ana", shortNotice: false }).problem, /Unknown/);
  assert.match(validateConfirm({ id: ID, name: " ", shortNotice: false }).problem, /name/);
  assert.match(validateConfirm({ id: ID, name: "Ana" }).problem, /short-notice/, "the exception is never implied");
  assert.match(validateConfirm({ id: ID, name: "Ana", shortNotice: "yes" }).problem, /short-notice/);
  assert.match(validateConfirm({ id: ID, name: "Ana", shortNotice: false, startDate: "2027-03-10" }).problem, /all four/);
  assert.match(validateConfirm({ id: ID, name: "Ana", shortNotice: false, bookingKind: "maintenance" }).problem, /Choose/);
  assert.match(validateConfirm({ id: ID, name: "Ana", shortNotice: false, priceCents: 12.5 }).problem, /amount/);
  const full = validateConfirm({ id: ID, name: "Ana", shortNotice: true, bookingKind: "recording", startDate: "2027-03-10", startTime: "12:00", endDate: "2027-03-10", endTime: "16:00", priceCents: 11989 }).data;
  assert.deepEqual([full.bookingKind, full.startTime, full.endTime, full.priceCents, full.shortNotice], ["recording", "12:00", "16:00", 11989, true]);
});

test("manual order: customer name and e-mail required, known service, whole-cent total, link 1–365 days", () => {
  const base = { requestId: ID, name: "Ana", email: "Ana@Example.com", totalCents: 8989, serviceId: "mix-bv" };
  const d = validateManualOrder(base).data;
  assert.equal(d.email, "ana@example.com");
  assert.equal(d.linkDays, 60);
  assert.equal(d.sendEmail, false, "e-mail only when asked");
  assert.match(validateManualOrder({ ...base, requestId: "x" }).problem, /Unknown request/);
  assert.match(validateManualOrder({ ...base, name: "A" }).problem, /name/);
  assert.match(validateManualOrder({ ...base, email: "nope" }).problem, /e-mail/);
  assert.match(validateManualOrder({ ...base, serviceId: "gold" }).problem, /service/);
  assert.match(validateManualOrder({ ...base, totalCents: 0 }).problem, /total/);
  assert.match(validateManualOrder({ ...base, linkDays: 400 }).problem, /365/);
  assert.match(validateManualOrder({ ...base, phone: "call me" }).problem, /phone/);
});

test("manual order: a staff-confirmed order is active (uploads open) without being paid", () => {
  assert.equal(orders.isActive("paid"), true);
  assert.equal(orders.isActive("confirmed"), true);
  for (const s of ["pending_payment", "needs_review", "expired", "cancelled", "refunded", undefined]) assert.equal(orders.isActive(s), false, s);
  const order = { status: "confirmed", linkVersion: 1, linkExpiresAt: new Date(Date.now() + 86400000).toISOString(), linkRevokedAt: null };
  assert.equal(orders.linkProblem(order, 1, Date.now()), null);
  assert.equal(orders.linkProblem({ ...order, status: "cancelled" }, 1, Date.now()) !== null, true);
});

test("manual order e-mail: 'Order confirmed — awaiting files', the private link, and no payment-success wording", () => {
  const m = templates.order_confirmed_customer(
    { reference: "MRK-M-ABCD1234", customerName: "Ana", serviceName: "Mix — Beat + Vocals", totalCents: 8989, currency: "eur", trackTitle: "Song" },
    { link: "https://mrkll.test/order-upload.html#t=secret", slotLines: ["- Beat"], expires: "1 March 2027" });
  const all = m.subject + m.html + m.text;
  assert.match(all, /Order confirmed — awaiting files/);
  assert.match(all, /order-upload\.html#t=secret/);
  assert.match(all, /Nothing is charged through this link/);
  assert.doesNotMatch(all.replace(/Nothing is charged through this link: payment is arranged directly with MRKLL Studios\./g, ""),
    /\bpaid\b|payment (received|confirmed|successful)|thank you for your payment|receipt/i);
});
