"use strict";

// Booking and project requests: the endpoint (/api/contact?op=request) that
// registers the request and e-mails it to the MRKLL team and a confirmation
// to the customer, the browser flow (js/whatsapp.js), staff validation for
// confirming requests and manual Mix & Master orders.
// The database side (migrations 9 and 10) is tested in supabase/tests/.

const test = require("node:test");
const assert = require("node:assert/strict");
const { invoke, postJson, SITE } = require("../helpers/http");
const { createRequestHandler, validateRequest, validateContact } = require("../../api/_lib/request-create");
const { createContactRouter, SERVICES } = require("../../api/contact");
const { validateConfirm } = require("../../api/admin/agenda");
const { validateManualOrder } = require("../../api/admin/orders");
const orders = require("../../api/_lib/orders");
const { templates } = require("../../api/_lib/emails");
const wa = require("../../js/whatsapp.js");

const KEY = "WABCDEFGHJKMNPQRS-1234ABCD";
const site = () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) });
const pgError = (code, message) => Object.assign(new Error(message || code), { code });
const EMAIL = { apiKey: "k", sender: { email: "studios@mrkll.test", name: "MRKLL Studios" }, studio: { email: "team@mrkll.test", name: "MRKLL" } };

// A fake register + duplicate record (migration 3) and a fake Brevo.
function setup({ fail = null, salt = "unit-salt-".repeat(4), created = true, mailFail = null, noEmail = false, notesFail = false } = {}) {
  const calls = [];
  const mails = [];
  const notes = new Map();
  const repo = {
    async requestCreate(...args) {
      calls.push(args);
      if (fail) throw fail;
      return { created, reference: "MRK-R-7K3M9Q2X", kind: args[1] };
    },
    async claimNotification(key) {
      if (notesFail) throw new Error("db down");
      const st = notes.get(key);
      if (st === "sent" || st === "sending") return false;
      notes.set(key, "sending");
      return true;
    },
    async notificationStatus(key) { return notes.get(key) || null; },
    async completeNotification(key, status) { notes.set(key, status); },
  };
  const handler = createRequestHandler({
    projectServices: SERVICES, getSite: site, getRepository: () => repo,
    getSalt: () => { if (!salt) throw new Error("BOOKING_IP_SALT missing"); return salt; },
    getEmail: () => { if (noEmail) throw new Error("BREVO_API_KEY missing"); return EMAIL; },
    sendEmail: async (m) => {
      const f = typeof mailFail === "function" ? mailFail(m) : mailFail;
      if (f) throw f;
      mails.push(m);
      return { messageId: `m${mails.length}` };
    },
  });
  return { handler, calls, mails, notes };
}
const CONTACT = { name: "Ana López", email: "ana@example.com", phone: "+34 600 000 000", notes: "Two vocalists. https://evil.example/x" };
const body = (o = {}) => ({ clientRef: KEY, kind: "recording", serviceId: "pro", date: "2027-03-10", time: "12:00", people: "2", ...CONTACT, website: "", elapsedMs: 8000, ...o });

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

test("contact validation: name and e-mail required, phone optional, notes limited; page lines never override the server's", () => {
  const c = validateContact(body({ details: [["Use", "Podcast"], ["Price", "€1"], ["Date", "tomorrow"], ["Track title", "Night"], ["x", ""]] })).contact;
  assert.deepEqual(c.details, [["Use", "Podcast"], ["Track title", "Night"]], "price, date and empty lines from the page are dropped");
  assert.equal(c.email, "ana@example.com");
  const f = (o) => validateContact(body(o)).fields;
  assert.deepEqual(f({ name: "A" }), ["name"]);
  assert.equal(validateContact(body({ name: "Ana\nBcc: x" })).contact.name, "Ana Bcc: x", "line breaks never reach an e-mail header");
  assert.deepEqual(f({ email: "not-an-email" }), ["email"]);
  assert.deepEqual(f({ phone: "call me" }), ["phone"]);
  assert.equal(f({ phone: "" }), undefined, "phone is optional");
  assert.deepEqual(f({ notes: "x".repeat(2001) }), ["notes"]);
  assert.deepEqual(f({ details: "Use: Podcast" }), ["details"]);
  assert.deepEqual(f({ details: [["only one"]] }), ["details"]);
});

test("send: over capacity answers CAPACITY_EXCEEDED before the database and before any e-mail", async () => {
  const { handler, calls, mails } = setup();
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
  assert.deepEqual((await postJson(handler, body({ email: "x" }))).json.error.fields, ["email"]);
  assert.equal(calls.length, 0, "nothing reached the database");
  assert.equal(mails.length, 0, "nothing was e-mailed");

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
  assert.deepEqual(out, { sent: false, reference: null, link: null, code: "CAPACITY_EXCEEDED" }, "no WhatsApp link over the capacity");
});

// ---------------------------------------------------------------------
// endpoint
// ---------------------------------------------------------------------

test("send: registered without personal data, then the team e-mail (reply-to the customer) and the customer confirmation", async () => {
  const { handler, calls, mails } = setup();
  const r = await postJson(handler, body({ details: [["Recording engineer", "Included"], ["Availability", "Shown as free"]] }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { sent: true, registered: true, reference: "MRK-R-7K3M9Q2X", duplicate: false, confirmation: "accepted" });
  assert.equal(r.headers["cache-control"], "no-store");
  assert.equal(calls.length, 1);
  const [clientRef, kind, serviceId, label, date, time, duration, gross, net, vat, bps, ipHash] = calls[0];
  assert.deepEqual([clientRef, kind, serviceId, label, date, time, duration], [KEY, "recording", "pro", "Recording Pro", "2027-03-10", "12:00", 240]);
  assert.deepEqual([gross, net + vat, bps], [11989, 11989, 2100]);
  assert.match(ipHash, /^[0-9a-f]{64}$/);
  const stored = JSON.stringify(calls[0]);
  for (const v of ["203.0.113.10", "Ana", "ana@example.com", "+34 600", "vocalists"]) assert.ok(!stored.includes(v), `${v} never reaches the database`);

  assert.equal(mails.length, 2);
  const [team, customer] = mails;
  assert.deepEqual(team.to, EMAIL.studio, "the team inbox");
  assert.deepEqual(team.replyTo, { email: "ana@example.com", name: "Ana López" }, "the team answers with Reply");
  assert.equal(team.subject, "New request MRK-R-7K3M9Q2X — Recording session — Pro — Wed, 10 Mar 2027, 12:00 — Ana López");
  for (const v of ["Ana López", "ana@example.com", "+34 600 000 000", "Recording session with engineer", "Wednesday, 10 March 2027",
    "12:00 – 16:00 (Barcelona time)", "4 hours", "People: 2", "€119.89 (VAT included", "Recording engineer: Included",
    "Availability: Shown as free", "https://evil.example/x", "Received ", "(Barcelona time)"]) {
    assert.ok(team.text.includes(v), `team text: ${v}`);
  }
  assert.match(team.html, /href="mailto:ana@example\.com"/);
  assert.match(team.html, /href="tel:\+34600000000"/);
  assert.match(team.text, /not a booking/);

  assert.deepEqual(customer.to, { email: "ana@example.com", name: "Ana López" });
  assert.deepEqual(customer.replyTo, EMAIL.studio, "a reply reaches the team");
  assert.equal(customer.subject, "Your request to MRKLL Studios has been received");
  for (const v of ["Hello Ana,", "MRK-R-7K3M9Q2X", "Recording session with engineer", "Wednesday, 10 March 2027", "€119.89",
    "contact you personally", "It is not a booking confirmation", "contact@mrkll.com"]) {
    assert.ok(customer.text.includes(v), `customer text: ${v}`);
    assert.ok(customer.html.includes(v.replace(/'/g, "&#039;")), `customer html: ${v}`);
  }
  assert.ok(!customer.text.includes("evil.example") && !customer.html.includes("evil.example"), "no third-party link is relayed to the customer address");
  assert.ok(customer.text.includes("Two vocalists. [link]"));
  assert.ok(!customer.text.includes("Availability"), "the team's availability note is not a promise to the customer");
});

test("send: Studio Rental, Mix & Master and project requests use the matching voice and the server's own lines", async () => {
  const { handler, mails } = setup();
  await postJson(handler, body({ kind: "rental", serviceId: "day", time: "10:00", details: [["Use", "Podcast"]] }));
  assert.match(mails[0].subject, /^New request MRK-R-7K3M9Q2X — Studio rental — Full day — 8 hours — Wed, 10 Mar 2027, 10:00 — Ana López$/);
  assert.match(mails[0].text, /Time: 10:00 – 18:00 \(Barcelona time\)/);
  assert.match(mails[0].text, /€149\.89/);
  assert.equal(mails[1].subject, "Your request to MRKLL Studios has been received");
  await postJson(handler, body({ kind: "mix", serviceId: "mixmaster-stems", clientRef: "WABCDEFGHJKMNPQRS-MIX00001", details: [["Track title", "Night Drive"]] }));
  assert.match(mails[2].subject, /^New request MRK-R-7K3M9Q2X — Mix \+ Master — Full Stems — Ana López$/);
  assert.match(mails[2].text, /€198\.89/);
  assert.match(mails[2].text, /Track title: Night Drive/);
  assert.doesNotMatch(mails[2].text, /^Date:/m, "a mix has no studio date");
  assert.equal(mails[3].subject, "Your mixing and mastering request has been received");
  assert.match(mails[3].text, /not an order confirmation/);
  await postJson(handler, body({ kind: "project", serviceId: "records", clientRef: "WABCDEFGHJKMNPQRS-PRJ00001", date: "", time: "", people: undefined }));
  assert.match(mails[4].text, /Preferred date: Flexible/);
  assert.match(mails[4].text, /Price: Quoted by MRKLL/);
  assert.equal(mails[5].subject, "Your submission to MRKLL Records has been received");
});

test("send: the same request from the same address is e-mailed once; another address is a new e-mail", async () => {
  const { handler, mails } = setup({ created: false });
  assert.equal((await postJson(handler, body())).json.duplicate, false);
  const again = await postJson(handler, body());
  assert.equal(again.status, 200);
  assert.deepEqual(again.json, { sent: true, registered: true, reference: "MRK-R-7K3M9Q2X", duplicate: true, confirmation: "accepted" });
  assert.equal(mails.length, 2, "no second e-mail");
  await postJson(handler, body({ email: "corrected@example.com" }));
  assert.equal(mails.length, 4, "a corrected address is a new request to answer");
});

test("send: a team e-mail that fails is reported as NOT sent (503) and can be sent again; a failed confirmation still succeeds", async () => {
  let down = true;
  const { handler, mails } = setup({ mailFail: (m) => (down ? Object.assign(new Error("brevo"), { status: 502, hint: "brevo_unavailable" }) : null) });
  const r = await postJson(handler, body());
  assert.equal(r.status, 503);
  assert.equal(r.json.error.code, "SERVICE_UNAVAILABLE");
  assert.match(r.json.error.message, /Nothing was sent/);
  down = false;
  const retry = await postJson(handler, body());
  assert.equal(retry.status, 200);
  assert.equal(retry.json.duplicate, false);
  assert.equal(mails.length, 2);

  const onlyAck = setup({ mailFail: (m) => (m.tags.includes("customer_confirmation") ? new Error("bounce") : null) });
  const ok = await postJson(onlyAck.handler, body());
  assert.equal(ok.status, 200);
  assert.equal(ok.json.confirmation, "not_sent");
  assert.equal(onlyAck.mails.length, 1, "the team has it");
});

test("send: without the e-mail service nothing is registered or sent; a register outage does not stop the e-mail", async () => {
  const none = setup({ noEmail: true });
  const r = await postJson(none.handler, body());
  assert.equal(r.status, 503);
  assert.equal(none.calls.length, 0, "nothing registered");

  for (const error of [pgError("42883"), pgError("42P01"), pgError("PGRST202"), new Error("connection refused")]) {
    const { handler, mails } = setup({ fail: error });
    const out = await postJson(handler, body());
    assert.equal(out.status, 200, String(error.code || error.message));
    assert.deepEqual([out.json.sent, out.json.registered, out.json.reference], [true, false, null]);
    assert.equal(mails.length, 2);
    assert.doesNotMatch(mails[0].subject, /MRK-R-/, "no invented reference");
    assert.ok(!out.body.includes("connection refused"), "internal errors are not shown");
  }
  const noDedup = setup({ notesFail: true });
  assert.equal((await postJson(noDedup.handler, body())).status, 200, "the duplicate record being down does not stop the e-mail");
});

test("send: anti-abuse checks (origin, honeypot, minimum time) stop the request before the database and any e-mail", async () => {
  const { handler, calls, mails } = setup();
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
  assert.equal(mails.length, 0, "nothing was e-mailed");
});

test("send: limited per client in memory, then by the database", async () => {
  const { createRateLimiter } = require("../../api/_lib/rate-limit");
  const calls = [];
  const handler = createRequestHandler({
    projectServices: SERVICES, getSite: site, getSalt: () => "s".repeat(32), getEmail: () => EMAIL, sendEmail: async () => ({ messageId: "x" }),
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

test("send: refusals the customer can act on are named, and nothing is e-mailed", async () => {
  const cases = [
    [pgError("P0001", "REQUEST_RATE_LIMITED"), 429, "RATE_LIMITED"],
    [pgError("P0001", "REQUEST_IN_PAST"), 400, "REQUEST_IN_PAST"],
    [pgError("P0001", "REQUEST_TOO_FAR"), 400, "REQUEST_TOO_FAR"],
    [pgError("P0001", "REQUEST_INVALID"), 400, "INVALID_INPUT"],
  ];
  for (const [error, status, code] of cases) {
    const { handler, mails } = setup({ fail: error });
    const r = await postJson(handler, body());
    assert.equal(r.status, status, code);
    assert.equal(r.json.error.code, code);
    assert.equal(mails.length, 0);
  }
});

test("send: without the address salt the request is still registered, with no address hash", async () => {
  const { handler, calls } = setup({ salt: null });
  assert.equal((await postJson(handler, body())).status, 200);
  assert.equal(calls[0][11], null);
});

test("/api/contact router: op=request sends requests, the contact form is unchanged, unknown operations are 404", async () => {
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
// js/whatsapp.js — the browser flow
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
const spec = (ref) => ({
  title: "Recording session", reference: ref,
  details: [["Service", "Recording session with engineer"], ["Package", "Pro"], ["Availability", "Shown as free"], ["Empty", ""]],
  price: [["Total", "€119.89"]],
  contact: [["Name", "Ana"], ["Email", "ana@example.com"], ["Phone", "+34 600 000 000"]],
  notes: "Two vocalists",
});
const req = (o = {}) => ({
  kind: "recording", serviceId: "pro", date: "2027-03-10", time: "12:00",
  spec, compose: (ref) => wa.message(spec(ref)), ...o,
});

test("flow: sent → the server gets the request with the customer's details, and no WhatsApp step follows", async () => {
  const { submit, posts } = flowWith(() => reply(200, { sent: true, registered: true, reference: "MRK-R-7K3M9Q2X", duplicate: false, confirmation: "accepted" }));
  const r = await submit(req());
  assert.deepEqual(r, { sent: true, reference: "MRK-R-7K3M9Q2X", duplicate: false });
  assert.equal(posts[0].url, "/api/contact?op=request");
  const b = posts[0].body;
  assert.deepEqual([b.name, b.email, b.phone, b.notes], ["Ana", "ana@example.com", "+34 600 000 000", "Two vocalists"]);
  assert.deepEqual(b.details, [["Service", "Recording session with engineer"], ["Package", "Pro"], ["Availability", "Shown as free"]]);
  assert.ok(!("price" in b) && !JSON.stringify(b).includes("119.89"), "the browser never sends an amount");
  assert.ok(b.elapsedMs >= 5000);
});

test("flow: a double click while sending is ignored; once sent, the same request is not sent again; a changed one keeps its key", async () => {
  let release;
  const { submit, posts, button } = flowWith(() => new Promise((ok) => { release = () => ok({ status: 200, json: () => Promise.resolve({ sent: true, reference: "MRK-R-7K3M9Q2X", duplicate: posts.length > 1 }) }); }));
  const first = submit(req());
  assert.equal(button.disabled, true, "the button is disabled while sending");
  assert.equal(await submit(req()), null, "second click ignored");
  release();
  await first;
  assert.equal(button.disabled, false);
  // A late second click after the confirmation: nothing is sent, the confirmation stays.
  assert.deepEqual(await submit(req()), { sent: true, reference: "MRK-R-7K3M9Q2X", duplicate: true });
  assert.equal(posts.length, 1, "an unchanged request is not sent again");
  // Changed notes for the same time: sent again with the same key; the server
  // recognises it (no second e-mail) and the page says so.
  const changed = (ref) => ({ ...spec(ref), notes: "Three vocalists" });
  const again = submit(req({ spec: changed, compose: (ref) => wa.message(changed(ref)) }));
  release();
  const r = await again;
  assert.equal(posts.length, 2);
  assert.equal(posts[0].body.clientRef, posts[1].body.clientRef, "same request, same idempotency key");
  assert.equal(r.duplicate, true, "the page says it had already reached MRKLL");
});

test("flow: any failure is reported as NOT sent, with WhatsApp offered as another way and no invented reference", async () => {
  for (const respond of [
    () => reply(503, { error: { code: "SERVICE_UNAVAILABLE", message: "x" } }),
    () => reply(429, { error: { code: "RATE_LIMITED" } }),
    () => reply(200, { registered: true, reference: "MRK-R-7K3M9Q2X" }),
    () => reply(200, null),
    () => Promise.reject(new TypeError("Failed to fetch")),
  ]) {
    const { submit } = flowWith(respond);
    const r = await submit(req());
    assert.equal(r.sent, false);
    assert.equal(r.reference, null);
    const text = new URL(r.link).searchParams.get("text");
    assert.equal(new URL(r.link).host, "wa.me");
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
