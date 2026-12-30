"use strict";

// Mixing & Mastering orders end to end against the real SQL (migrations 6 + 7):
// order → Stripe Checkout params → signed webhook → paid → private link →
// uploads (verified size + MD5) → submission → technician steps.
// Stripe: real SDK signature verification, no network. Google Drive:
// SIMULATED (tests/helpers/fake-drive.js) — this does not prove that the
// real Google Drive integration works.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { createPool, createPgRepository } = require("../helpers/pg-repository");
const { createFakeStripe } = require("../helpers/fake-stripe");
const { createFakeDrive } = require("../helpers/fake-drive");
const ev = require("../helpers/stripe-events");
const { invoke, postJson, SITE } = require("../helpers/http");
const { staffEnv, staffCookie: signedInCookie } = require("../helpers/staff");
const { createMixOrderHandler } = require("../../api/_lib/mix-order-create");
const { createMixOrderStatusHandler } = require("../../api/_lib/mix-order-status");
const { createOrderUploadHandler } = require("../../api/_lib/mix-order-upload");
const { createWebhookHandler } = require("../../api/stripe-webhook");
const { createAdminOrdersHandler } = require("../../api/admin/orders");
const orders = require("../../api/_lib/orders");

const DB_URL = process.env.TEST_DATABASE_URL;
const LINK_SECRET = "order-link-secret-for-tests-only-0123456789";
const md5 = (b) => crypto.createHash("md5").update(b).digest("hex");

// The website upload portal is off by default (MIX_UPLOAD_PORTAL); these tests cover it switched on.
const PORTAL_ON = { MIX_UPLOAD_PORTAL: "enabled" };

test("Mixing & Mastering orders against the real database", { skip: !DB_URL && "TEST_DATABASE_URL not set" }, async (t) => {
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const site = () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) });
  const stripe = createFakeStripe({ prefix: `cs_test_ord${crypto.randomBytes(3).toString("hex")}_` });
  const drive = createFakeDrive();
  const mailer = ev.fakeMailer();
  const created = [];
  t.after(async () => {
    // The API role cannot delete orders (by design): clean up as the owner.
    const owner = new (require("pg").Pool)({ connectionString: DB_URL, max: 1 });
    if (created.length) await owner.query("delete from mix_orders where id = any($1::uuid[])", [created]);
    await owner.end();
    await pool.end();
  });

  const createOrder = createMixOrderHandler({ getRepository: () => repo, getStripe: () => stripe, getSite: site, getSalt: () => "s".repeat(40), env: {} });
  const status = createMixOrderStatusHandler({ getRepository: () => repo, getStripe: () => stripe, getSite: site, getSecret: () => LINK_SECRET });
  const upload = createOrderUploadHandler({
    getRepository: () => repo, getDrive: () => drive, getSite: site, getSecret: () => LINK_SECRET,
    getEmail: () => ev.EMAIL_CONFIG, sendEmail: mailer.send, env: PORTAL_ON,
  });
  const { stripe: sdk } = ev.stripeForWebhook();
  const webhook = createWebhookHandler({
    getRepository: () => repo, getStripe: () => sdk, getSecret: () => ev.WEBHOOK_SECRET, getEmail: () => ev.EMAIL_CONFIG,
    getLivemode: () => false, sendEmail: mailer.send, getSiteHost: () => new URL(SITE).host,
    getOrderLinkSecret: () => LINK_SECRET, getSiteUrl: () => SITE,
  });
  const adminCfg = await staffEnv("staff password", { secret: "a".repeat(40) });
  const admin = createAdminOrdersHandler({
    env: { ...adminCfg, ...PORTAL_ON }, getSite: site, getRepository: () => repo, getSecret: () => LINK_SECRET,
    getEmail: () => ev.EMAIL_CONFIG, sendEmail: mailer.send, getDrive: () => drive,
  });
  const staffCookie = signedInCookie(adminCfg);
  const staffGet = (query) => invoke(admin, { method: "GET", query, headers: { cookie: staffCookie } });
  const staffPost = (body) => postJson(admin, body, { headers: { cookie: staffCookie } });

  let ip = 0;
  const order = async (serviceId, extra = {}) => {
    ip += 1;
    const r = await postJson(createOrder, { serviceId, name: "Ana García", email: "Ana@Example.com", phone: "+34 600 000 000",
      trackTitle: "Night Drive", terms: true, website: "", elapsedMs: 5000, ...extra }, { ip: `100.70.0.${ip}` });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const call = stripe.calls.create[stripe.calls.create.length - 1];
    const sessionId = [...stripe.sessions.keys()].pop();
    const row = (await pool.query("select * from mix_orders where stripe_checkout_session_id = $1", [sessionId])).rows[0];
    created.push(row.id);
    return { ...r.json, sessionId, params: call.params, options: call.options, id: row.id, row };
  };
  const pay = (o, amount = o.row.total_cents, extra = {}) => ev.deliver(webhook, ev.makeEvent("checkout.session.completed", ev.checkoutSession({
    id: o.sessionId, amount, paymentIntent: `pi_${o.id.slice(0, 8)}`, metadata: o.params.metadata, ...extra,
  })));
  const tokenOf = async (o) => {
    const r = await invoke(status, { query: { session_id: o.sessionId } });
    return r.json.uploadUrl ? r.json.uploadUrl.split("#t=")[1] : null;
  };
  const call = (token, action, extra = {}) => postJson(upload, { token, action, ...extra });

  // Simulates the browser: start → bytes to "Google" → complete.
  const sendFile = async (token, slot, bytes, { wrongMd5 = false } = {}) => {
    const s = await call(token, "start", { slot, name: `${slot}.wav`, size: bytes.length, mimeType: "audio/wav", md5: md5(bytes) });
    assert.equal(s.status, 200, JSON.stringify(s.json));
    const file = drive.receive(s.json.uploadUrl, wrongMd5 ? Buffer.alloc(bytes.length, 7) : bytes);
    return { start: s.json, file, done: await call(token, "complete", { fileId: s.json.fileId, uploadUrl: s.json.uploadUrl, md5: md5(bytes) }) };
  };

  let bv;
  await t.test("order: one Stripe line at the final price (no tax wording), unpaid until the webhook", async () => {
    bv = await order("mix-bv");
    assert.match(bv.reference, /^MRK-O-[0-9A-F]{8}$/);
    const items = bv.params.line_items.map((l) => [l.price_data.unit_amount, l.price_data.product_data.name]);
    assert.deepEqual(items, [[8900, "MRKLL Mix — Beat + Vocals"]], "one line, final price, nothing added on top");
    assert.match(bv.params.line_items[0].price_data.product_data.description, new RegExp(`^One track — Night Drive · Ref\\. ${bv.reference}$`));
    assert.doesNotMatch(JSON.stringify(bv.params), /\bVAT\b|\bIVA\b/i, "no tax wording sent to Stripe");
    assert.equal(bv.params.payment_method_types.join(), "card");
    assert.equal(bv.params.customer_email, "ana@example.com");
    assert.deepEqual(bv.params.metadata, { kind: "mix_order", order_id: bv.id, reference: bv.reference, service_id: "mix-bv", site: new URL(SITE).host });
    assert.equal(bv.params.success_url, `${SITE}/order-success.html?session_id={CHECKOUT_SESSION_ID}`);
    assert.equal(bv.options.idempotencyKey, `mix-order-${bv.id}`);
    assert.equal(bv.row.status, "pending_payment");
    assert.equal(bv.row.total_cents, 8900);
    for (const [service, total] of [["mix-stems", 14900], ["master", 4900], ["mixmaster-bv", 11900], ["mixmaster-stems", 17900]]) {
      const o = await order(service);
      assert.equal(o.row.total_cents, total, service);
      assert.equal(o.params.line_items.reduce((a, l) => a + l.price_data.unit_amount, 0), total, `${service}: Stripe total = order total`);
    }
  });

  await t.test("order: invalid input is refused before anything is created", async () => {
    const before = stripe.calls.create.length;
    const r = await postJson(createOrder, { serviceId: "mix-free", name: "A", email: "nope", terms: false, website: "", elapsedMs: 5000 }, { ip: "100.70.1.1" });
    assert.equal(r.status, 400);
    assert.deepEqual(r.json.error.fields.sort(), ["email", "name", "serviceId", "terms"]);
    assert.equal(stripe.calls.create.length, before);
  });

  await t.test("success page: never 'paid' before the webhook; then paid with the private link", async () => {
    assert.equal((await invoke(status, { query: { session_id: bv.sessionId } })).json.status, "awaiting_payment");
    stripe.sessions.get(bv.sessionId).payment_status = "paid"; // the customer paid, webhook not yet delivered
    const processing = await invoke(status, { query: { session_id: bv.sessionId } });
    assert.equal(processing.json.status, "processing");
    assert.equal(processing.json.uploadUrl, undefined);
    // an unpaid order cannot upload, even with an authentic link
    const early = await call(await orders.issueUploadToken(repo, bv.id, LINK_SECRET), "get");
    assert.equal(early.status, 403);
    assert.equal(early.json.error.code, "ORDER_NOT_PAID");

    const r = await pay(bv);
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json.result, "order_paid");
    const paid = await invoke(status, { query: { session_id: bv.sessionId } });
    assert.equal(paid.json.status, "paid");
    assert.match(paid.json.uploadUrl, new RegExp(`^${SITE}/upload\\.html#t=[A-Za-z0-9_-]{43}$`));
    const row = (await pool.query("select status, production_status from mix_orders where id = $1", [bv.id])).rows[0];
    assert.deepEqual(row, { status: "paid", production_status: "awaiting_files" }, "payment does not start production");
  });

  await t.test("e-mails: customer gets confirmation + link, studio gets the order; once only", async () => {
    const kinds = mailer.kinds();
    assert.ok(kinds.includes("order_paid_customer") && kinds.includes("order_paid_studio"));
    const customer = mailer.sent.find((m) => m.tags[1] === "order_paid_customer");
    assert.equal(customer.to.email, "ana@example.com");
    assert.match(customer.text, /upload\.html#t=/);
    assert.match(customer.text, /Total paid: €89\b/);
    assert.doesNotMatch(customer.text + customer.html, /\bVAT\b|\bIVA\b|Net amount/i, "no tax wording in the e-mail");
    assert.match(customer.text, /Instrumental \/ beat \(required\)/);
    const count = mailer.sent.length;
    const again = await pay(bv);
    assert.equal(again.status, 200);
    assert.equal(mailer.sent.length, count, "a repeated webhook sends nothing new");
  });

  let token, goodBeat;
  await t.test("portal: required and optional file types for Beat + Vocals", async () => {
    token = await tokenOf(bv);
    const r = await call(token, "get");
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.order.slots.map((s) => [s.slot, s.required, s.received]), [
      ["beat", true, false], ["lead_vocals", true, false], ["backing_vocals", false, false], ["doubles", false, false], ["adlibs", false, false],
      ["reference_mix", false, false],
    ]);
    assert.equal(r.json.order.totalCents, 8900);
    assert.doesNotMatch(r.body, /driveFolderId|checkoutSession|customerEmail|pi_|ip_hash/i, "no internal ids or e-mail in the portal");
  });

  await t.test("upload: size + MD5 checked on Drive; a corrupted file is refused and trashed", async () => {
    const bad = await sendFile(token, "beat", crypto.randomBytes(3000), { wrongMd5: true });
    assert.equal(bad.done.status, 409);
    assert.equal(bad.done.json.error.code, "UPLOAD_VERIFY_FAILED");
    assert.equal(bad.done.json.error.checks.md5, false);
    assert.ok(drive.state.trashed.includes(bad.file.id), "the corrupted copy is moved to the trash");
    const good = await sendFile(token, "beat", crypto.randomBytes(5000));
    assert.equal(good.done.status, 200, good.done.body);
    goodBeat = good.file.id;
    assert.deepEqual(good.done.json.order.slots.find((s) => s.slot === "beat").received, true);
    const session = drive.state.sessions.get(good.start.uploadUrl);
    assert.equal(session.origin, SITE, "the server passed the site Origin to Google (CORS)");
    const folders = (await pool.query("select drive_folder_id, originals_folder_id from mix_orders where id = $1", [bv.id])).rows[0];
    assert.equal(session.parentId, folders.originals_folder_id, "file goes to the order's 01_ORIGINALS folder");
    assert.equal(drive.state.folders.get(folders.originals_folder_id).name, "01_ORIGINALS");
    assert.equal(drive.state.folders.get(folders.originals_folder_id).parentId, folders.drive_folder_id);
    assert.equal(drive.state.folders.get(folders.drive_folder_id).name, bv.reference, "order folder named by reference");
    assert.equal(session.name, "beat.wav", "the original keeps the customer's file name");
  });

  await t.test("upload: a browser-supplied Drive id is ignored; a received file is never trashed", async () => {
    const bytes = crypto.randomBytes(1200);
    const s = await call(token, "start", { slot: "backing_vocals", name: "bv.wav", size: bytes.length, mimeType: "audio/wav", md5: md5(bytes) });
    assert.equal(s.status, 200);
    const trashedBefore = drive.state.trashed.length;
    // no session URL, only somebody's Drive id: refused before any Drive call
    const r = await call(token, "complete", { fileId: s.json.fileId, driveFileId: goodBeat, md5: md5(bytes) });
    assert.equal(r.status, 400);
    assert.equal(drive.state.trashed.length, trashedBefore, "nothing trashed");
    assert.equal(drive.state.files.get(goodBeat).trashed, false, "the received beat is intact");
    assert.equal((await call(token, "get")).json.order.slots.find((x) => x.slot === "beat").received, true);
    // a removed upload can no longer be completed
    assert.equal((await call(token, "remove", { fileId: s.json.fileId })).status, 200);
    const gone = await call(token, "complete", { fileId: s.json.fileId, uploadUrl: s.json.uploadUrl, md5: md5(bytes) });
    assert.equal(gone.status, 400);
    assert.equal(drive.state.trashed.length, trashedBefore);
  });

  await t.test("resume: the offset of an interrupted upload, only for this order's sessions", async () => {
    const bytes = crypto.randomBytes(4000);
    const s = await call(token, "start", { slot: "adlibs", name: "adlibs.wav", size: bytes.length, mimeType: "audio/wav", md5: md5(bytes) });
    drive.receive(s.json.uploadUrl, bytes.subarray(0, 1500)); // interrupted
    const off = await call(token, "offset", { uploadUrl: s.json.uploadUrl, size: bytes.length });
    assert.deepEqual(off.json, { complete: false, offset: 1500 });
    const foreign = await call(token, "offset", { uploadUrl: "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=SOMEONEELSE123", size: 4000 });
    assert.equal(foreign.status, 404);
    const ssrf = await call(token, "offset", { uploadUrl: "http://169.254.169.254/latest", size: 4000 });
    assert.equal(ssrf.status, 400);
    drive.receive(s.json.uploadUrl, bytes.subarray(1500)); // resumed
    const done = await call(token, "complete", { fileId: s.json.fileId, uploadUrl: s.json.uploadUrl, md5: md5(bytes) });
    assert.equal(done.status, 200);
  });

  await t.test("submission: refused while a required file is missing; then confirmed and e-mailed", async () => {
    const missing = await call(token, "submit");
    assert.equal(missing.status, 409);
    assert.deepEqual(missing.json.error.missing, ["lead_vocals"]);
    await sendFile(token, "lead_vocals", crypto.randomBytes(2000));
    const notes = await call(token, "notes", { notes: "Vocals up front.\nReference: track 3." });
    assert.equal(notes.json.order.notes, "Vocals up front.\nReference: track 3.");
    const before = mailer.sent.length;
    const ok = await call(token, "submit");
    assert.equal(ok.status, 200, ok.body);
    assert.equal(ok.json.changed, true);
    assert.equal(ok.json.order.productionStatus, "files_submitted");
    assert.deepEqual(mailer.kinds().slice(before), ["order_files_studio", "order_files_customer"]);
    assert.match(mailer.sent[before].text, /Lead vocals: lead_vocals\.wav/);
  });

  await t.test("security: another customer's link cannot touch this order; tampered, revoked and expired links refused", async () => {
    const other = await order("master");
    await pay(other);
    const otherToken = await tokenOf(other);
    const fileId = (await call(token, "get")).json.order.files[0].id;
    const cross = await call(otherToken, "remove", { fileId });
    assert.equal(cross.status, 404, "a file id of another order is unknown here");
    assert.equal((await call(token, "get")).json.order.files.some((f) => f.id === fileId), true, "nothing removed");
    const tampered = token.slice(0, -2) + (token.endsWith("A") ? "BB" : "AA");
    assert.equal((await call(tampered, "get")).status, 403);
    assert.equal((await call("x".repeat(50), "get")).json.error.code, "LINK_INVALID");

    const revoked = await staffPost({ action: "link", id: other.id, mode: "revoke" });
    assert.equal(revoked.status, 200);
    assert.equal((await call(otherToken, "get")).json.error.code, "LINK_INVALID", "the old version no longer matches");
    const renewed = await staffPost({ action: "link", id: other.id, mode: "renew", days: 5 });
    const newToken = renewed.json.uploadUrl.split("#t=")[1];
    assert.equal((await call(newToken, "get")).status, 200);
    assert.equal(await tokenOf(other), null, "the success page (Checkout session id) never reveals a renewed link");
    assert.equal((await call(otherToken, "get")).status, 403, "older links stay invalid after renewal");
    await pool.query("update mix_orders set link_expires_at = now() - interval '1 minute' where id = $1", [other.id]);
    const expired = await call(newToken, "get");
    assert.equal(expired.status, 410);
    assert.equal(expired.json.error.code, "LINK_EXPIRED");
  });

  await t.test("payment of a wrong amount: needs review, studio alerted, no link to the customer", async () => {
    const o = await order("mix-stems");
    const before = mailer.sent.length;
    const r = await pay(o, 100);
    assert.equal(r.json.result, "order_needs_review");
    assert.deepEqual(mailer.kinds().slice(before), ["order_review_studio"]);
    assert.equal((await invoke(status, { query: { session_id: o.sessionId } })).json.status, "review");
    assert.equal((await call(await orders.issueUploadToken(repo, o.id, LINK_SECRET), "get")).json.error.code, "ORDER_UNDER_REVIEW");
  });

  await t.test("technician: check files, received, in production, completed with delivery e-mail", async () => {
    const list = await staffGet();
    assert.equal(list.status, 200);
    assert.ok(list.json.orders.some((o) => o.id === bv.id && o.productionStatus === "files_submitted" && o.missingRequired === 0));
    const detail = await staffGet({ id: bv.id });
    assert.ok(detail.json.events.some((e) => e.action === "files_submitted"));
    assert.match(detail.json.driveFolderUrl, /^https:\/\/drive\.google\.com\/drive\/folders\//);
    const early = await staffPost({ action: "set_status", id: bv.id, status: "in_production" });
    assert.equal(early.status, 409, "production cannot start before the files are received");
    const received = detail.json.order.files.filter((f) => f.status === "received");
    const reject = await staffPost({ action: "check_file", fileId: received[0].id, accept: false });
    assert.equal(reject.status, 400, "a rejection needs a note for the customer");
    // A real rejection: the customer gets the note and a working link; uploads reopen.
    const mails = mailer.sent.length;
    const rejected = await staffPost({ action: "check_file", fileId: received[0].id, accept: false, note: "Clipping at 1:12, please export with headroom" });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.json.emailed, "sent");
    assert.equal(rejected.json.order.productionStatus, "awaiting_files");
    const rejectMail = mailer.sent[mails];
    assert.equal(rejectMail.tags[1], "order_file_rejected_customer");
    assert.match(rejectMail.text, /Clipping at 1:12/);
    assert.ok(rejectMail.text.includes(`/upload.html#t=${token}`), "the e-mail carries the current private link");
    assert.equal((await call(token, "get")).json.order.files.find((f) => f.id === received[0].id).checkNote, "Clipping at 1:12, please export with headroom");
    assert.equal((await call(token, "submit")).status, 409, "a rejected required file must be replaced first");
    for (const f of received) assert.equal((await staffPost({ action: "check_file", fileId: f.id, accept: true })).status, 200);
    assert.equal((await staffPost({ action: "set_status", id: bv.id, status: "files_received" })).status, 409, "the customer confirms again first");
    assert.equal((await call(token, "submit")).json.order.productionStatus, "files_submitted");
    assert.equal((await staffPost({ action: "set_status", id: bv.id, status: "files_received" })).json.order.productionStatus, "files_received");
    assert.equal((await call(token, "start", { slot: "adlibs", name: "late.wav", size: 10, mimeType: "audio/wav", md5: md5("x") })).status, 409,
      "uploads closed once the files are received");
    const prodMails = mailer.sent.length;
    const prod = await staffPost({ action: "set_status", id: bv.id, status: "in_production" });
    assert.equal(prod.json.order.productionStatus, "in_production");
    assert.equal(prod.json.emailed, "sent");
    assert.equal(mailer.sent[prodMails].tags[1], "order_production_customer");
    const noUrl = await staffPost({ action: "set_status", id: bv.id, status: "completed", deliveryUrl: "" });
    assert.equal(noUrl.status, 400);
    const before = mailer.sent.length;
    const done = await staffPost({ action: "set_status", id: bv.id, status: "completed", deliveryUrl: "https://drive.google.com/drive/folders/DELIVERY" });
    assert.equal(done.status, 200);
    assert.equal(done.json.emailed, "sent");
    assert.match(mailer.sent[before].text, /https:\/\/drive\.google\.com\/drive\/folders\/DELIVERY/);
    const portal = await call(token, "get");
    assert.equal(portal.json.order.deliveryUrl, "https://drive.google.com/drive/folders/DELIVERY");
    const late = await staffPost({ action: "check_file", fileId: received[0].id, accept: false, note: "too late now" });
    assert.equal(late.status, 409, "files of a completed order cannot be re-checked");
    assert.equal(late.json.error.code, "ORDER_FILES_LOCKED");
    const audit = (await staffGet({ id: bv.id })).json.events.filter((e) => e.actor === "admin").map((e) => e.action);
    assert.deepEqual(audit.slice(-3), ["status_files_received", "status_in_production", "status_completed"]);
  });

  await t.test("staff area needs a session; customers' links do not open it", async () => {
    assert.equal((await invoke(admin, { method: "GET" })).status, 401);
    assert.equal((await postJson(admin, { action: "set_status", id: bv.id, status: "completed" })).status, 401);
  });

  await t.test("refund: order refunded and its link closed", async () => {
    const o = await order("master");
    await pay(o);
    const tk = await tokenOf(o);
    const r = await ev.deliver(webhook, ev.makeEvent("charge.refunded", ev.charge({ paymentIntent: `pi_${o.id.slice(0, 8)}`, amount: 4900 })));
    assert.equal(r.json.result, "order_refunded");
    assert.equal((await call(tk, "get")).json.error.code, "ORDER_REFUNDED");
  });

  await t.test("success page: the upload link only during the first 24 hours", async () => {
    const o = await order("master");
    await pay(o);
    assert.ok(await tokenOf(o));
    await pool.query("update mix_orders set paid_at = now() - interval '25 hours' where id = $1", [o.id]);
    const later = await invoke(status, { query: { session_id: o.sessionId } });
    assert.equal(later.json.status, "paid");
    assert.equal(later.json.uploadUrl, null, "after 24 h the customer uses the e-mailed link");
  });

  await t.test("refund delivered BEFORE the payment confirmation: order refunded, no link, no paid e-mails", async () => {
    const o = await order("master");
    const pi = `pi_${o.id.slice(0, 8)}`;
    const early = await ev.deliver(webhook, ev.makeEvent("charge.refunded", ev.charge({ paymentIntent: pi, amount: 4900 })));
    assert.equal(early.status, 200);
    const before = mailer.sent.length;
    const r = await pay(o);
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json.result, "order_refunded");
    assert.equal(mailer.sent.length, before, "no confirmation or upload link e-mailed");
    assert.equal((await invoke(status, { query: { session_id: o.sessionId } })).json.status, "refunded");
    assert.equal((await call(await orders.issueUploadToken(repo, o.id, LINK_SECRET), "get")).json.error.code, "ORDER_REFUNDED");
  });

  await t.test("refund: a temporary database error is retried (500), never skipped", async () => {
    const o = await order("master");
    await pay(o);
    const failing = Object.create(repo);
    failing.mixRecordRefund = async () => { throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" }); };
    const flaky = createWebhookHandler({
      getRepository: () => failing, getStripe: () => sdk, getSecret: () => ev.WEBHOOK_SECRET, getEmail: () => ev.EMAIL_CONFIG,
      getLivemode: () => false, sendEmail: mailer.send, getSiteHost: () => new URL(SITE).host,
      getOrderLinkSecret: () => LINK_SECRET, getSiteUrl: () => SITE,
    });
    const event = ev.makeEvent("charge.refunded", ev.charge({ paymentIntent: `pi_${o.id.slice(0, 8)}`, amount: 4900 }));
    assert.equal((await ev.deliver(flaky, event)).status, 500, "Stripe will retry");
    assert.equal((await pool.query("select status from mix_orders where id = $1", [o.id])).rows[0].status, "paid", "nothing recorded wrongly");
    const retry = await ev.deliver(webhook, event);
    assert.equal(retry.json.result, "order_refunded", "the retry applies the refund");
  });

  await t.test("checkout expired: unpaid order closed, no e-mail", async () => {
    const o = await order("master");
    const before = mailer.sent.length;
    const r = await ev.deliver(webhook, ev.makeEvent("checkout.session.expired", { ...ev.checkoutSession({ id: o.sessionId, paymentStatus: "unpaid", metadata: o.params.metadata }) }));
    assert.equal(r.json.result, "order_expired");
    assert.equal((await invoke(status, { query: { session_id: o.sessionId } })).json.status, "expired");
    assert.equal(mailer.sent.length, before);
  });
});
