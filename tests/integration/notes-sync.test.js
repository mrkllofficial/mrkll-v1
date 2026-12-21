"use strict";

// Project notes: the database is the source of truth; Drive's
// 09_NOTES/PROJECT_NOTES.txt must follow every customer change after the
// submission, survive a failed write, and never end up with older text or
// two files. Real SQL (migrations 6 + 7); Google Drive SIMULATED.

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
const portal = require("../../api/_lib/order-portal");

const DB_URL = process.env.TEST_DATABASE_URL;
const LINK_SECRET = "order-link-secret-for-tests-only-0123456789";
const md5 = (b) => crypto.createHash("md5").update(b).digest("hex");

// The website upload portal is off by default (MIX_UPLOAD_PORTAL); these tests cover it switched on.
const PORTAL_ON = { MIX_UPLOAD_PORTAL: "enabled" };

test("project notes stay in sync with the database", { skip: !DB_URL && "TEST_DATABASE_URL not set" }, async (t) => {
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const site = () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) });
  const stripe = createFakeStripe({ prefix: `cs_test_nts${crypto.randomBytes(3).toString("hex")}_` });
  const drive = createFakeDrive();
  const mailer = ev.fakeMailer();
  const created = [];
  t.after(async () => {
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
  const staffPost = (body) => postJson(admin, body, { headers: { cookie: staffCookie } });

  let ip = 0;
  const paidOrder = async () => {
    ip += 1;
    const r = await postJson(createOrder, { serviceId: "mix-bv", name: "Nora", email: "nora@example.com", phone: "",
      trackTitle: "First Title", terms: true, website: "", elapsedMs: 5000 }, { ip: `100.72.0.${ip}` });
    assert.equal(r.status, 200, r.body);
    const call = stripe.calls.create[stripe.calls.create.length - 1];
    const sessionId = [...stripe.sessions.keys()].pop();
    const row = (await pool.query("select * from mix_orders where stripe_checkout_session_id = $1", [sessionId])).rows[0];
    created.push(row.id);
    await ev.deliver(webhook, ev.makeEvent("checkout.session.completed", ev.checkoutSession({
      id: sessionId, amount: row.total_cents, paymentIntent: `pi_${row.id.slice(0, 8)}`, metadata: call.params.metadata,
    })));
    const s = await invoke(status, { query: { session_id: sessionId } });
    return { id: row.id, reference: row.reference, token: s.json.uploadUrl.split("#t=")[1] };
  };
  const call = (o, action, extra = {}) => postJson(upload, { token: o.token, action, ...extra });
  const sendFile = async (o, slot) => {
    const bytes = crypto.randomBytes(1500);
    const s = await call(o, "start", { slot, name: `${slot}.wav`, size: bytes.length, mimeType: "audio/wav", md5: md5(bytes) });
    drive.receive(s.json.uploadUrl, bytes);
    const done = await call(o, "complete", { fileId: s.json.fileId, uploadUrl: s.json.uploadUrl, md5: md5(bytes) });
    assert.equal(done.status, 200, done.body);
    return s.json.fileId;
  };
  const notesFiles = (o) => [...drive.state.texts.entries()].filter(([, v]) => !v.trashed && v.text.includes(o.reference));
  const notesOf = (o) => {
    const files = notesFiles(o);
    assert.equal(files.length, 1, "exactly one PROJECT_NOTES.txt");
    return files[0][1].text;
  };

  const o = await paidOrder();

  await t.test("before the first submission: saved in the database only, no Drive file", async () => {
    assert.equal((await call(o, "notes", { notes: "Draft note" })).status, 200);
    assert.equal(notesFiles(o).length, 0);
  });

  await t.test("submission writes the file; later edits of notes and details update the same file", async () => {
    await sendFile(o, "beat");
    await sendFile(o, "lead_vocals");
    assert.equal((await call(o, "submit")).status, 200);
    assert.match(notesOf(o), /Draft note/);
    const [fileId] = notesFiles(o)[0];
    assert.equal((await call(o, "notes", { notes: "Final: vocals up front" })).status, 200);
    assert.match(notesOf(o), /Final: vocals up front/);
    assert.doesNotMatch(notesOf(o), /Draft note/);
    assert.equal((await call(o, "details", { artistName: "Nora K", trackTitle: "Second Title" })).status, 200);
    assert.match(notesOf(o), /Artist: Nora K/);
    assert.match(notesOf(o), /Track: Second Title/);
    assert.equal(notesFiles(o)[0][0], fileId, "same file, updated in place");
    // clearing the notes clears them on Drive too (no stale text left behind)
    assert.equal((await call(o, "notes", { notes: "" })).status, 200);
    assert.match(notesOf(o), /Customer notes:\n—/);
  });

  await t.test("a failed Drive write loses nothing: the next change or the staff step repairs it", async () => {
    const real = drive.writeTextFile;
    drive.writeTextFile = async () => { throw Object.assign(new Error("Drive down"), { status: 503 }); };
    try {
      const r = await call(o, "notes", { notes: "Written while Drive was down" });
      assert.equal(r.status, 200, "the customer's save succeeds");
      assert.equal(r.json.order.notes, "Written while Drive was down");
    } finally {
      drive.writeTextFile = real;
    }
    assert.doesNotMatch(notesOf(o), /Written while Drive was down/, "(Drive is stale for now)");
    const db = (await pool.query("select customer_notes from mix_orders where id = $1", [o.id])).rows[0];
    assert.equal(db.customer_notes, "Written while Drive was down", "the database has it");
    // the staff closes customer edits: the file is brought up to date
    const files = (await invoke(admin, { method: "GET", query: { id: o.id }, headers: { cookie: staffCookie } })).json.order.files;
    for (const f of files.filter((x) => x.status === "received")) assert.equal((await staffPost({ action: "check_file", fileId: f.id, accept: true })).status, 200);
    const st = await staffPost({ action: "set_status", id: o.id, status: "files_received" });
    assert.equal(st.status, 200, st.body);
    assert.match(notesOf(o), /Written while Drive was down/);
  });

  await t.test("concurrent saves: the file ends with the database's final text; never two files", async () => {
    const o2 = await paidOrder();
    await sendFile(o2, "beat");
    await sendFile(o2, "lead_vocals");
    // two first-time writers at once (submission + a direct sync): one file only
    await Promise.all([call(o2, "submit"), portal.syncNotesFile(repo, drive, o2.id, "always")]);
    assert.equal(notesFiles(o2).length, 1);
    // forced race: two writers that both saw "no file yet" both create one;
    // the database keeps the first id, the other new file is trashed.
    const o3 = await paidOrder();
    const order3 = await repo.mixGetOrder(o3.id);
    const stale = await repo.mixOrderExtras(o3.id);
    const ids = await Promise.all([portal.writeNotesFile(repo, drive, order3, stale), portal.writeNotesFile(repo, drive, order3, stale)]);
    assert.equal(ids[0], ids[1], "both writers end on the same file");
    assert.equal(notesFiles(o3).length, 1);
    assert.equal([...drive.state.texts.values()].filter((v) => v.trashed && v.text.includes(o3.reference)).length, 1, "the loser was trashed");
    const live = drive.state.texts.size;
    await Promise.all(["one", "two", "three", "four"].map((n) => call(o2, "notes", { notes: `note ${n}` })));
    const final = (await pool.query("select customer_notes from mix_orders where id = $1", [o2.id])).rows[0].customer_notes;
    assert.match(notesOf(o2), new RegExp(final));
    assert.equal(drive.state.texts.size, live, "no extra file created");
  });
});
