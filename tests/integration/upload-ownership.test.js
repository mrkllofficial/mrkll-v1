"use strict";

// Upload completion ownership (security regression tests), against the real
// SQL of migrations 6 + 7. The browser must never be able to choose which
// Drive file is completed, trashed or overwritten: the server only trusts
// the upload session it created for that file of that order (SHA-256 hash
// in the database) and Google's answer for that session.
// Google Drive: SIMULATED (tests/helpers/fake-drive.js).

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { createPool, createPgRepository } = require("../helpers/pg-repository");
const { createFakeStripe } = require("../helpers/fake-stripe");
const { createFakeDrive } = require("../helpers/fake-drive");
const ev = require("../helpers/stripe-events");
const { invoke, postJson, SITE } = require("../helpers/http");
const { createMixOrderHandler } = require("../../api/_lib/mix-order-create");
const { createMixOrderStatusHandler } = require("../../api/_lib/mix-order-status");
const { createOrderUploadHandler } = require("../../api/_lib/mix-order-upload");
const { createWebhookHandler } = require("../../api/stripe-webhook");

const DB_URL = process.env.TEST_DATABASE_URL;
const LINK_SECRET = "order-link-secret-for-tests-only-0123456789";
const md5 = (b) => crypto.createHash("md5").update(b).digest("hex");

// The website upload portal is off by default (MIX_UPLOAD_PORTAL); these tests cover it switched on.
const PORTAL_ON = { MIX_UPLOAD_PORTAL: "enabled" };

test("upload completion: ownership is decided by the server only", { skip: !DB_URL && "TEST_DATABASE_URL not set" }, async (t) => {
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const site = () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) });
  const stripe = createFakeStripe({ prefix: `cs_test_own${crypto.randomBytes(3).toString("hex")}_` });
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

  let ip = 0;
  const paidOrder = async (name) => {
    ip += 1;
    const r = await postJson(createOrder, { serviceId: "mix-bv", name, email: `${name.toLowerCase()}@example.com`, phone: "",
      trackTitle: "Song", terms: true, website: "", elapsedMs: 5000 }, { ip: `100.71.0.${ip}` });
    assert.equal(r.status, 200, r.body);
    const call = stripe.calls.create[stripe.calls.create.length - 1];
    const sessionId = [...stripe.sessions.keys()].pop();
    const row = (await pool.query("select * from mix_orders where stripe_checkout_session_id = $1", [sessionId])).rows[0];
    created.push(row.id);
    await ev.deliver(webhook, ev.makeEvent("checkout.session.completed", ev.checkoutSession({
      id: sessionId, amount: row.total_cents, paymentIntent: `pi_${row.id.slice(0, 8)}`, metadata: call.params.metadata,
    })));
    const s = await invoke(status, { query: { session_id: sessionId } });
    const token = s.json.uploadUrl.split("#t=")[1];
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    return { id: row.id, token };
  };
  const call = (token, action, extra = {}) => postJson(upload, { token, action, ...extra });
  const start = async (o, slot, bytes) => {
    const s = await call(o.token, "start", { slot, name: `${slot}.wav`, size: bytes.length, mimeType: "audio/wav", md5: md5(bytes) });
    assert.equal(s.status, 200, s.body);
    return { fileId: s.json.fileId, uploadUrl: s.json.uploadUrl, bytes };
  };
  const complete = (o, u, extra = {}) => call(o.token, "complete", { fileId: u.fileId, uploadUrl: u.uploadUrl, md5: md5(u.bytes), ...extra });
  const fileRow = async (fileId) => (await pool.query("select status, drive_file_id, session_hash from mix_order_files where id = $1", [fileId])).rows[0];
  const driveCalls = (kind, id) => drive.state.calls.filter((c) => c[0] === kind && (id === undefined || c[1] === id)).length;
  const received = async (orderId) =>
    Number((await pool.query("select count(*) from mix_order_events where order_id = $1 and action = 'file_received'", [orderId])).rows[0].count);

  const A = await paidOrder("Alice");
  const B = await paidOrder("Bruno");

  // Bruno: one received beat, one unfinished lead vocal.
  const bBeat = await start(B, "beat", crypto.randomBytes(3000));
  const bBeatFile = drive.receive(bBeat.uploadUrl, bBeat.bytes);
  assert.equal((await complete(B, bBeat)).status, 200);
  const bVocal = await start(B, "lead_vocals", crypto.randomBytes(4000));
  drive.receive(bVocal.uploadUrl, bVocal.bytes.subarray(0, 1000));

  const assertBrunoIntact = async () => {
    assert.equal(drive.state.files.get(bBeatFile.id).trashed, false, "Bruno's received file is not trashed");
    assert.equal(driveCalls("trashFile", bBeatFile.id), 0);
    assert.equal(driveCalls("updateFile", bBeatFile.id), 0, "never moved or renamed");
    assert.deepEqual(await fileRow(bBeat.fileId), { status: "received", drive_file_id: bBeatFile.id, session_hash: null });
    const v = await fileRow(bVocal.fileId);
    assert.equal(v.status, "uploading", "Bruno's unfinished upload is still running");
    assert.equal(drive.stored(bVocal.uploadUrl), 1000, "its bytes are untouched");
  };

  await t.test("cross-order Drive id substitution: the browser's Drive id is never used", async () => {
    const a = await start(A, "beat", crypto.randomBytes(2000));
    // Alice's own session is not finished yet: naming Bruno's file changes nothing
    const r1 = await complete(A, a, { driveFileId: bBeatFile.id });
    assert.equal(r1.status, 409);
    assert.equal(r1.json.error.code, "UPLOAD_INCOMPLETE");
    assert.equal(driveCalls("getFile", bBeatFile.id), 1, "Bruno's file was only read once, by Bruno's own completion");
    // without a session URL at all: refused before any Drive call
    const r2 = await call(A.token, "complete", { fileId: a.fileId, driveFileId: bBeatFile.id, md5: md5(a.bytes) });
    assert.equal(r2.status, 400);
    // Alice finishes; a Drive id she adds is ignored, her own session decides
    const aFile = drive.receive(a.uploadUrl, a.bytes);
    const r3 = await complete(A, a, { driveFileId: bBeatFile.id });
    assert.equal(r3.status, 200, r3.body);
    assert.equal((await fileRow(a.fileId)).drive_file_id, aFile.id);
    assert.ok(!JSON.stringify(r3.json).includes(aFile.id), "no Drive id is returned to the customer");
    await assertBrunoIntact();
  });

  await t.test("another customer's unfinished upload: its session cannot be completed, resumed or trashed", async () => {
    const a = await start(A, "lead_vocals", crypto.randomBytes(1500));
    const r1 = await call(A.token, "complete", { fileId: a.fileId, uploadUrl: bVocal.uploadUrl, md5: md5(a.bytes) });
    assert.equal(r1.status, 404);
    assert.equal(r1.json.error.code, "UPLOAD_NOT_FOUND");
    const r2 = await call(A.token, "offset", { uploadUrl: bVocal.uploadUrl, size: bVocal.bytes.length });
    assert.equal(r2.status, 404);
    // Bruno's file row through Alice's link: not found in her order
    const r3 = await call(A.token, "complete", { fileId: bVocal.fileId, uploadUrl: bVocal.uploadUrl, md5: md5(bVocal.bytes) });
    assert.equal(r3.status, 400);
    // Same order, two uploads (the case found in the earlier review): one
    // upload cannot be completed with the other one's session.
    const a2 = await start(A, "adlibs", crypto.randomBytes(1700));
    drive.receive(a2.uploadUrl, a2.bytes.subarray(0, 500));
    drive.receive(a.uploadUrl, a.bytes);
    const r4 = await call(A.token, "complete", { fileId: a2.fileId, uploadUrl: a.uploadUrl, md5: md5(a2.bytes) });
    assert.equal(r4.status, 404);
    assert.equal((await fileRow(a2.fileId)).status, "uploading");
    assert.equal(drive.stored(a2.uploadUrl), 500);
    assert.equal((await complete(A, a)).status, 200, "the right session still completes its own file");
    assert.equal(drive.state.trashed.length, 0, "nothing was trashed");
    await assertBrunoIntact();
    assert.equal((await call(A.token, "remove", { fileId: a2.fileId })).status, 200);
  });

  await t.test("replayed completion: answered from the database, no Drive call, nothing changes", async () => {
    const a = await start(A, "backing_vocals", crypto.randomBytes(1800));
    const f = drive.receive(a.uploadUrl, a.bytes);
    assert.equal((await complete(A, a)).status, 200);
    const before = drive.state.calls.length;
    const events = await received(A.id);
    for (let i = 0; i < 3; i++) {
      const again = await complete(A, a);
      assert.equal(again.status, 200);
    }
    // even replayed with another customer's session or a stranger's id
    assert.equal((await complete(A, { ...a, uploadUrl: bVocal.uploadUrl }, { driveFileId: bBeatFile.id })).status, 200);
    assert.equal(drive.state.calls.length, before, "no Drive call for a replay");
    assert.equal(await received(A.id), events, "no second 'file received'");
    assert.equal((await fileRow(a.fileId)).drive_file_id, f.id);
    // replay after the file was removed: refused
    assert.equal((await call(A.token, "remove", { fileId: a.fileId })).status, 200);
    assert.equal((await complete(A, a)).status, 400);
    await assertBrunoIntact();
  });

  await t.test("duplicate concurrent completions: one file received once, never trashed", async () => {
    const a = await start(A, "doubles", crypto.randomBytes(2200));
    const f = drive.receive(a.uploadUrl, a.bytes);
    const events = await received(A.id);
    const results = await Promise.all([complete(A, a), complete(A, a), complete(A, a)]);
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200], results.map((r) => r.body).join("\n"));
    assert.equal(await received(A.id), events + 1, "received exactly once");
    assert.equal((await fileRow(a.fileId)).drive_file_id, f.id);
    assert.equal(f.trashed, false);
    assert.equal(driveCalls("trashFile", f.id), 0);
  });

  await t.test("a duplicate completion that finishes first, between the two reads: answered like a replay", async () => {
    // Deterministic version of the race above: request 2 has already read
    // the order (file "uploading") when request 1 completes the file.
    const a = await start(A, "reference_mix", crypto.randomBytes(1600));
    const f = drive.receive(a.uploadUrl, a.bytes);
    const events = await received(A.id);
    let raced = false;
    const racingRepo = {
      ...repo,
      mixFileBySession: async (...args) => {
        if (!raced) {
          raced = true;
          const first = await complete(A, a);
          assert.equal(first.status, 200, first.body);
        }
        return repo.mixFileBySession(...args);
      },
    };
    const racingUpload = createOrderUploadHandler({
      getRepository: () => racingRepo, getDrive: () => drive, getSite: site, getSecret: () => LINK_SECRET,
      getEmail: () => ev.EMAIL_CONFIG, sendEmail: mailer.send, env: PORTAL_ON,
    });
    const second = await postJson(racingUpload, { token: A.token, action: "complete", fileId: a.fileId, uploadUrl: a.uploadUrl, md5: md5(a.bytes) });
    assert.ok(raced, "the race was exercised");
    assert.equal(second.status, 200, second.body);
    assert.equal(second.json.order.files.find((x) => x.id === a.fileId).status, "received");
    assert.equal(await received(A.id), events + 1, "received exactly once");
    assert.equal((await fileRow(a.fileId)).drive_file_id, f.id);
    assert.equal(f.trashed, false);
    assert.equal(driveCalls("trashFile", f.id), 0);
    assert.equal((await call(A.token, "remove", { fileId: a.fileId })).status, 200);
  });

  await t.test("invalid or expired upload sessions", async () => {
    const trashedBefore = drive.state.trashed.length;
    const a = await start(A, "adlibs", crypto.randomBytes(2400));
    for (const bad of ["", "http://169.254.169.254/latest", "https://evil.example/upload/drive/v3/files?uploadType=resumable&upload_id=X1234567890",
      "https://www.googleapis.com/drive/v3/files/abc"]) {
      const r = await complete(A, { ...a, uploadUrl: bad });
      assert.equal(r.status, 400, `refused: ${bad}`);
    }
    const unknown = await complete(A, { ...a, uploadUrl: "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=NOBODY1234567" });
    assert.equal(unknown.status, 404);
    drive.receive(a.uploadUrl, a.bytes.subarray(0, 100));
    const partial = await complete(A, a);
    assert.equal(partial.status, 409);
    assert.equal(partial.json.error.code, "UPLOAD_INCOMPLETE");
    drive.expire(a.uploadUrl);
    const expired = await complete(A, a);
    assert.equal(expired.status, 410);
    assert.equal(expired.json.error.code, "UPLOAD_EXPIRED");
    assert.equal((await fileRow(a.fileId)).status, "uploading", "the row is left for the customer to remove or restart");
    assert.equal(drive.state.trashed.length, trashedBefore);
    // wrong md5 from the browser (not what it declared at start): refused, own file only
    const b = await start(A, "adlibs", crypto.randomBytes(900));
    const bf = drive.receive(b.uploadUrl, b.bytes);
    const r = await call(A.token, "complete", { fileId: b.fileId, uploadUrl: b.uploadUrl, md5: "0".repeat(32) });
    assert.equal(r.status, 409);
    assert.deepEqual(drive.state.trashed.slice(trashedBefore), [bf.id], "only the file of this very session was trashed");
    assert.equal((await call(A.token, "remove", { fileId: a.fileId })).status, 200);
    await assertBrunoIntact();
  });

  await t.test("a Drive file already stored for another order can never be attached (UNIQUE in the database)", async () => {
    const a = await start(A, "adlibs", crypto.randomBytes(1300));
    drive.receive(a.uploadUrl, a.bytes);
    // Worst case: Google answered this session with Bruno's file id.
    const s = drive.state.sessions.get(a.uploadUrl);
    const ownFile = s.fileId;
    s.fileId = bBeatFile.id;
    const r1 = await complete(A, a);
    assert.equal(r1.status, 409, "not in Alice's folder, not tagged with her order");
    assert.equal(drive.state.files.get(bBeatFile.id).trashed, false, "a file outside the order is never trashed");
    // Even if that file looked exactly like Alice's upload, the database refuses it.
    const b = await start(A, "adlibs", crypto.randomBytes(1300));
    const bFile = drive.receive(b.uploadUrl, b.bytes);
    const bs = drive.state.sessions.get(b.uploadUrl);
    const real = drive.state.files.get(bBeatFile.id);
    const saved = { ...real };
    Object.assign(real, { parents: bFile.parents, appProperties: bFile.appProperties, size: bFile.size, md5Checksum: bFile.md5Checksum });
    bs.fileId = bBeatFile.id;
    try {
      const r2 = await complete(A, b);
      assert.equal(r2.status, 409, r2.body);
      assert.equal(r2.json.error.code, "UPLOAD_VERIFY_FAILED");
      assert.equal((await fileRow(b.fileId)).status, "uploading", "Alice's row was not completed");
      assert.equal(driveCalls("trashFile", bBeatFile.id), 0);
    } finally {
      Object.assign(real, saved);
      s.fileId = ownFile;
      bs.fileId = bFile.id;
    }
    await assert.rejects(repo.mixCompleteFile(A.id, b.fileId, bBeatFile.id, md5(b.bytes)), (e) => e.code === "23505");
    assert.equal((await call(A.token, "remove", { fileId: b.fileId })).status, 200);
    await assertBrunoIntact();
  });

  await t.test("files outside the current order cannot be removed, retyped, moved or trashed", async () => {
    const before = drive.state.calls.length;
    const rm = await call(A.token, "remove", { fileId: bBeat.fileId });
    assert.equal(rm.status, 404);
    const rmUnfinished = await call(A.token, "remove", { fileId: bVocal.fileId });
    assert.equal(rmUnfinished.status, 404);
    const role = await call(A.token, "role", { fileId: bBeat.fileId, slot: "lead_vocals" });
    assert.equal(role.status, 404);
    assert.equal(drive.state.calls.length, before, "no Drive call at all");
    // Bruno's link cannot reach Alice's files either
    const aliceFile = (await pool.query("select id from mix_order_files where order_id = $1 and status = 'received' limit 1", [A.id])).rows[0].id;
    assert.equal((await call(B.token, "remove", { fileId: aliceFile })).status, 404);
    assert.equal((await fileRow(aliceFile)).status, "received");
    await assertBrunoIntact();
    // a forged or old link gets nothing
    const forged = await call("A".repeat(43), "remove", { fileId: bBeat.fileId });
    assert.equal(forged.status, 403);
  });
});
