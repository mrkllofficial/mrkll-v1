"use strict";

// Mix & Master portal (migration 7) end to end against the real SQL, with
// real (synthetic) WAV files: hashed links, 01_ORIGINALS, header check on
// the bytes stored, product-specific analysis (role validation / stem
// suggestions / mastering validation), technician decisions with audited
// overrides, organised copies, storage-full guard, analysis worker API.
// Google Drive: SIMULATED (tests/helpers/fake-drive.js) — this does not
// prove that the real Google Drive integration works.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { createPool, createPgRepository } = require("../helpers/pg-repository");
const { createFakeStripe } = require("../helpers/fake-stripe");
const { createFakeDrive } = require("../helpers/fake-drive");
const ev = require("../helpers/stripe-events");
const { invoke, postJson, SITE } = require("../helpers/http");
const { staffEnv, staffCookie: signedInCookie } = require("../helpers/staff");
const { wav, signals } = require("../helpers/synth-audio");
const audio = require("../../js/audio-analysis.js");
const { createMixOrderHandler } = require("../../api/_lib/mix-order-create");
const { createOrderUploadHandler } = require("../../api/_lib/mix-order-upload");
const { createWebhookHandler } = require("../../api/stripe-webhook");
const { createAdminOrdersHandler } = require("../../api/admin/orders");
const orders = require("../../api/_lib/orders");

const DB_URL = process.env.TEST_DATABASE_URL;
const LINK_SECRET = "order-link-secret-for-tests-only-0123456789";
const WORKER_TOKEN = "w".repeat(48);
const md5 = (b) => crypto.createHash("md5").update(b).digest("hex");

test("Mix & Master portal against the real database", { skip: !DB_URL && "TEST_DATABASE_URL not set" }, async (t) => {
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const site = () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) });
  const stripe = createFakeStripe({ prefix: `cs_test_prt${crypto.randomBytes(3).toString("hex")}_` });
  const drive = createFakeDrive();
  const mailer = ev.fakeMailer();
  const created = [];
  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => { logs.push(a.join(" ")); };
  console.error = (...a) => { logs.push(a.join(" ")); };
  t.after(async () => {
    console.log = origLog;
    console.error = origErr;
    const owner = new (require("pg").Pool)({ connectionString: DB_URL, max: 1 });
    if (created.length) await owner.query("delete from mix_orders where id = any($1::uuid[])", [created]);
    await owner.end();
    await pool.end();
  });

  const createOrder = createMixOrderHandler({ getRepository: () => repo, getStripe: () => stripe, getSite: site, getSalt: () => "s".repeat(40), env: {} });
  // The website upload portal is off by default (MIX_UPLOAD_PORTAL); these tests cover it switched on.
  const uploadWith = (env) => createOrderUploadHandler({
    getRepository: () => repo, getDrive: () => drive, getSite: site, getSecret: () => LINK_SECRET,
    getEmail: () => ev.EMAIL_CONFIG, sendEmail: mailer.send, env: { MIX_UPLOAD_PORTAL: "enabled", ...env },
  });
  const upload = uploadWith({});
  const { stripe: sdk } = ev.stripeForWebhook();
  const webhook = createWebhookHandler({
    getRepository: () => repo, getStripe: () => sdk, getSecret: () => ev.WEBHOOK_SECRET, getEmail: () => ev.EMAIL_CONFIG,
    getLivemode: () => false, sendEmail: mailer.send, getSiteHost: () => new URL(SITE).host,
    getOrderLinkSecret: () => LINK_SECRET, getSiteUrl: () => SITE,
  });
  const adminEnv = await staffEnv("staff password", { secret: "a".repeat(40) });
  const adminWith = (env) => createAdminOrdersHandler({
    env: { MIX_UPLOAD_PORTAL: "enabled", ...env }, getSite: site, getRepository: () => repo, getSecret: () => LINK_SECRET,
    getEmail: () => ev.EMAIL_CONFIG, sendEmail: mailer.send, getDrive: () => drive,
  });
  const admin = adminWith(adminEnv);
  const staffCookie = signedInCookie(adminEnv);
  const staffGet = (query) => invoke(admin, { method: "GET", query, headers: { cookie: staffCookie } });
  const staffPost = (body) => postJson(admin, body, { headers: { cookie: staffCookie } });

  let ip = 0;
  const paidOrder = async (serviceId, extra = {}) => {
    ip += 1;
    const r = await postJson(createOrder, { serviceId, name: "Ana García", email: "ana@example.com", trackTitle: "Night Drive",
      terms: true, website: "", elapsedMs: 5000, ...extra }, { ip: `100.71.0.${ip}` });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const sessionId = [...stripe.sessions.keys()].pop();
    const params = stripe.calls.create[stripe.calls.create.length - 1].params;
    const row = (await pool.query("select * from mix_orders where stripe_checkout_session_id = $1", [sessionId])).rows[0];
    created.push(row.id);
    const paid = await ev.deliver(webhook, ev.makeEvent("checkout.session.completed", ev.checkoutSession({
      id: sessionId, amount: row.total_cents, paymentIntent: `pi_${row.id.slice(0, 8)}`, metadata: params.metadata,
    })));
    assert.equal(paid.json.result, "order_paid");
    const mail = mailer.sent.filter((m) => m.tags[1] === "order_paid_customer").pop();
    const token = /upload\.html#t=([A-Za-z0-9_-]+)/.exec(mail.text)[1];
    return { id: row.id, reference: row.reference, token };
  };
  const call = (token, action, extra = {}, handler = upload) => postJson(handler, { token, action, ...extra });
  // The browser: measure, start (with measurements), bytes to "Google", complete.
  const sendWav = async (token, slot, name, bytes, handler = upload) => {
    const local = audio.analyzeBytes(bytes);
    const s = await call(token, "start", { slot, name, size: bytes.length, mimeType: "audio/wav", md5: md5(bytes),
      analysis: { header: local.header, features: local.features } }, handler);
    assert.equal(s.status, 200, s.body);
    const file = drive.receive(s.json.uploadUrl, bytes);
    const done = await call(token, "complete", { fileId: s.json.fileId, uploadUrl: s.json.uploadUrl, md5: md5(bytes) }, handler);
    assert.equal(done.status, 200, done.body);
    return { fileId: s.json.fileId, driveFileId: file.id, startWarnings: s.json.warnings, order: done.json.order };
  };

  await t.test("links: 43-character token, only its SHA-256 in the database, artist name from the order form", async () => {
    const o = await paidOrder("mix-bv", { artistName: "Lil Test" });
    assert.match(o.token, orders.TOKEN_RE);
    const rows = (await pool.query("select token_hash, nonce from mix_access_tokens where order_id = $1", [o.id])).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].token_hash, orders.hashToken(o.token));
    const dump = JSON.stringify((await pool.query("select * from mix_access_tokens")).rows) + JSON.stringify((await pool.query("select * from mix_orders where id = $1", [o.id])).rows);
    assert.ok(!dump.includes(o.token), "the token itself is stored nowhere");
    const r = await call(o.token, "get");
    assert.equal(r.status, 200);
    assert.equal(r.json.order.artistName, "Lil Test");
    assert.equal(r.json.order.customerStatus, "awaiting_files");
    assert.equal(r.json.order.lifecycle, "paid_awaiting_files");
  });

  let bv;
  await t.test("Beat + Vocals: header checked on Drive, role validation only, no instrument classification", async () => {
    bv = await paidOrder("mix-bv");
    const beat = await sendWav(bv.token, "beat", "My Beat.wav", wav(signals.instrumental(65), { bits: 24 }));
    assert.deepEqual(beat.startWarnings, []);
    // the customer picks the wrong type for the vocal: the analysis flags it
    const vocal = await sendWav(bv.token, "beat", "vox take 3.wav", wav(signals.vocal(), { bits: 24 }));
    assert.deepEqual(vocal.startWarnings, ["looks_like_vocal"]);
    const f = vocal.order.files.find((x) => x.id === vocal.fileId);
    assert.ok(f.warnings.includes("looks_like_vocal"));
    assert.deepEqual(f.format, { sampleRate: 44100, bitDepth: 24, channels: 1, durationSec: 12 });
    const header = (await pool.query("select metadata, warnings from mix_file_analysis where file_id = $1 and source = 'server_header'", [vocal.fileId])).rows[0];
    assert.equal(header.metadata.header.sampleRate, 44100, "the server read the header from the stored bytes");
    assert.ok(drive.state.calls.some((c) => c[0] === "readRange" && c[1] === vocal.driveFileId && c[3] < 262144), "only the first 256 KB are read");
    // customer fixes the type
    const fixed = await call(bv.token, "role", { fileId: vocal.fileId, slot: "lead_vocals" });
    assert.equal(fixed.status, 200, fixed.body);
    assert.equal(fixed.json.order.files.find((x) => x.id === vocal.fileId).slot, "lead_vocals");
    assert.equal((await call(bv.token, "role", { fileId: vocal.fileId, slot: "vocal_stems" })).status, 400, "stem types do not exist here");
    const details = await call(bv.token, "details", { artistName: "Ana G", trackTitle: "Night Drive (v2)" });
    assert.equal(details.json.order.artistName, "Ana G");
    assert.equal(details.json.order.trackTitle, "Night Drive (v2)");
    await call(bv.token, "notes", { notes: "Vocals up front." });
    const sub = await call(bv.token, "submit");
    assert.equal(sub.status, 200, sub.body);
    assert.equal(sub.json.order.lifecycle, "files_received", "analysed at once (no worker configured), nothing to review");
    assert.equal(sub.json.order.customerStatus, "awaiting_technical_review");
    const job = (await pool.query("select kind, status, result from mix_analysis_jobs where order_id = (select id from mix_orders where reference = $1)", [bv.reference])).rows[0];
    assert.equal(job.kind, "role_validation");
    assert.equal(job.status, "done");
    assert.equal((await pool.query("select count(*)::int n from mix_classifications c join mix_order_files f on f.id = c.file_id where f.order_id = $1", [bv.id])).rows[0].n, 0,
      "Beat + Vocals: no instrument classification");
    const notes = [...drive.state.texts.values()].find((x) => x.text.includes(bv.reference));
    assert.ok(notes && notes.name === "PROJECT_NOTES.txt" && notes.text.includes("Vocals up front.") && notes.text.includes("Artist: Ana G"));
    assert.equal(drive.state.folders.get(notes.parentId).name, "09_NOTES");
  });

  await t.test("Beat + Vocals: accepted files get INSTRUMENTAL_01 / LEAD_VOCAL_01 copies; originals untouched", async () => {
    const detail = await staffGet({ id: bv.id });
    for (const f of detail.json.order.files) {
      const r = await staffPost({ action: "check_file", fileId: f.id, accept: true });
      assert.equal(r.status, 200, r.body);
      assert.equal(r.json.organized, "done");
    }
    const again = await staffPost({ action: "organize", id: bv.id, fileId: detail.json.order.files[0].id });
    assert.equal(again.status, 200);
    const copies = (await staffGet({ id: bv.id })).json.extras.copies;
    assert.deepEqual(copies.map((c) => [c.folderKey, c.destName]).sort(), [["05_VOCALS", "LEAD_VOCAL_01.wav"], ["07_INSTRUMENTAL", "INSTRUMENTAL_01.wav"]],
      "one copy per file, no duplicate on retry");
    for (const c of copies) {
      assert.match(c.url, /^https:\/\/drive\.google\.com\/file\/d\//);
      const copy = drive.state.files.get(c.driveFileId);
      assert.notEqual(copy.copyOf, undefined, "a copy, not the original");
      const original = drive.state.files.get(copy.copyOf);
      assert.equal(drive.state.folders.get(original.parents[0]).name, "01_ORIGINALS");
      assert.ok(["My Beat.wav", "vox take 3.wav"].includes(original.name), "original name kept");
    }
  });

  let st;
  const ids = {};
  await t.test("Full Stems: suggestions for review, never automatic; ambiguous guitar/synth and loops not forced", async () => {
    st = await paidOrder("mix-stems");
    ids.kick = (await sendWav(st.token, "instrument_stems", "Kick.wav", wav(signals.kick()))).fileId;
    ids.hat = (await sendWav(st.token, "instrument_stems", "hh.wav", wav(signals.hihat()))).fileId;
    ids.sub = (await sendWav(st.token, "instrument_stems", "808.wav", wav(signals.sub()))).fileId;
    ids.gtr = (await sendWav(st.token, "instrument_stems", "lead 2.wav", wav(signals.harmonic()))).fileId;
    ids.loop = (await sendWav(st.token, "instrument_stems", "loop 90bpm.wav", wav(signals.loop()))).fileId;
    ids.vox = (await sendWav(st.token, "vocal_stems", "vox.wav", wav(signals.vocal()))).fileId;
    const sub = await call(st.token, "submit");
    assert.equal(sub.status, 200, sub.body);
    assert.equal(sub.json.order.lifecycle, "awaiting_technician_review");
    assert.doesNotMatch(sub.body, /closed_hihat|sub_bass|"category"|confidence/, "suggestions are staff-only");
    const detail = await staffGet({ id: st.id });
    const byFile = Object.fromEntries(detail.json.extras.classifications.map((c) => [c.fileId, c]));
    assert.equal(byFile[ids.kick].category, "kick");
    assert.equal(byFile[ids.hat].category, "closed_hihat");
    assert.equal(byFile[ids.sub].category, "sub_bass");
    assert.equal(byFile[ids.vox].category, "lead_vocal");
    assert.equal(byFile[ids.loop].category, "drum_loop");
    for (const c of Object.values(byFile)) {
      assert.notEqual(c.decision, "auto", "uncalibrated: nothing automatic");
      assert.equal(c.calibrated, false);
      assert.equal(c.status, "pending");
    }
    assert.ok(byFile[ids.gtr].reasons.includes("ambiguous"));
    assert.ok([byFile[ids.gtr].category, ...byFile[ids.gtr].alternatives.map((a) => a.category)].includes("synth_lead"));
    const folderNames = [...drive.state.folders.values()].filter((f) => f.appProperties && f.appProperties.mrkll_order === st.id).map((f) => f.name);
    assert.deepEqual(folderNames.sort(), ["01_ORIGINALS", "09_NOTES", st.reference].sort(), "no empty classification folders before decisions");
    const notesFolder = [...drive.state.folders.entries()].find(([, f]) => f.name === "09_NOTES" && f.appProperties && f.appProperties.mrkll_order === st.id)[0];
    assert.ok([...drive.state.texts.values()].some((x) => x.parentId === notesFolder && !x.trashed), "09_NOTES holds PROJECT_NOTES.txt (not empty)");
    const list = (await staffGet()).json.orders.find((o) => o.id === st.id);
    assert.equal(list.lifecycle, "awaiting_technician_review");
    assert.equal(list.toReview, 6);
  });

  await t.test("Full Stems: approve, correct (manual override), rename, reprocess keeps decisions; all audited", async () => {
    let detail = await staffGet({ id: st.id });
    const cOf = (fid) => detail.json.extras.classifications.find((c) => c.fileId === fid);
    const ok = await staffPost({ action: "classify", classificationId: cOf(ids.kick).id, decision: "approve" });
    assert.equal(ok.status, 200, ok.body);
    assert.equal(ok.json.organized, "done");
    let copies = ok.json.extras.copies;
    assert.deepEqual(copies.map((c) => [c.folderKey, c.destName]), [["02_DRUMS", "KICK_01.wav"]]);
    assert.equal((await staffPost({ action: "classify", classificationId: cOf(ids.gtr).id, decision: "correct", category: "theremin" })).status, 400);
    const fix = await staffPost({ action: "classify", classificationId: cOf(ids.gtr).id, decision: "correct", category: "synth_lead" });
    assert.equal(fix.json.organized, "done");
    assert.ok(fix.json.extras.copies.some((c) => c.folderKey === "04_MELODIC" && c.destName === "SYNTH_LEAD_01.wav"));
    // the technician changes their mind: the copy moves (never deleted, never duplicated)
    detail = await staffGet({ id: st.id });
    const redo = await staffPost({ action: "classify", classificationId: cOf(ids.gtr).id, decision: "correct", category: "electric_guitar" });
    assert.equal(redo.status, 200, redo.body);
    const gtrCopies = redo.json.extras.copies.filter((c) => c.fileId === ids.gtr);
    assert.deepEqual(gtrCopies.map((c) => [c.folderKey, c.destName]), [["04_MELODIC", "GUITAR_ELECTRIC_01.wav"]]);
    assert.equal(drive.state.files.get(gtrCopies[0].driveFileId).name, "GUITAR_ELECTRIC_01.wav");
    detail = await staffGet({ id: st.id });
    const sub = await staffPost({ action: "classify", classificationId: cOf(ids.sub).id, decision: "correct", category: "riser" });
    const moved = sub.json.extras.copies.find((c) => c.fileId === ids.sub);
    assert.equal(moved.folderKey, "06_FX");
    detail = await staffGet({ id: st.id });
    const back = await staffPost({ action: "classify", classificationId: cOf(ids.sub).id, decision: "correct", category: "sub_bass" });
    const subCopy = back.json.extras.copies.filter((c) => c.fileId === ids.sub);
    assert.deepEqual(subCopy.map((c) => [c.folderKey, c.destName]), [["03_BASS", "SUB_BASS_01.wav"]]);
    const driveCopy = drive.state.files.get(subCopy[0].driveFileId);
    assert.equal(drive.state.folders.get(driveCopy.parents[0]).name, "03_BASS", "moved on Drive too");
    // rename
    const renamed = await staffPost({ action: "rename_copy", copyId: subCopy[0].id, name: "808_MAIN.wav" });
    assert.equal(renamed.json.renamedOnDrive, true);
    assert.equal(drive.state.files.get(subCopy[0].driveFileId).name, "808_MAIN.wav");
    assert.equal((await staffPost({ action: "rename_copy", copyId: subCopy[0].id, name: "../../x" })).status, 400);
    // reprocess: decided files keep the technician's decision
    const rp = await staffPost({ action: "reprocess", id: st.id });
    assert.equal(rp.status, 200, rp.body);
    assert.equal(rp.json.ran, true);
    const after = Object.fromEntries(rp.json.extras.classifications.map((c) => [c.fileId, c]));
    assert.equal(after[ids.gtr].finalCategory, "electric_guitar");
    assert.equal(after[ids.gtr].status, "corrected");
    assert.equal(after[ids.kick].status, "approved");
    const decisions = rp.json.extras.decisions.map((d) => d.action);
    for (const a of ["approve", "correct", "rename", "reprocess"]) assert.ok(decisions.includes(a), a);
    assert.ok(rp.json.extras.decisions.every((d) => d.actor === "admin" || d.actor === "customer"));
    // the originals were never renamed or moved
    for (const id of Object.values(ids)) {
      const f = (await pool.query("select drive_file_id, file_name from mix_order_files where id = $1", [id])).rows[0];
      const original = drive.state.files.get(f.drive_file_id);
      assert.equal(original.name, f.file_name);
      assert.equal(drive.state.folders.get(original.parents[0]).name, "01_ORIGINALS");
    }
  });

  await t.test("Mastering: one stereo final mix validated, no splitting, warnings for mono / clipping", async () => {
    const ma = await paidOrder("master");
    const mono = await sendWav(ma.token, "stereo_mix", "final.wav", wav(signals.dualMono(), { bits: 24 }));
    assert.ok(mono.startWarnings.includes("mono_content"));
    const sub = await call(ma.token, "submit");
    assert.equal(sub.json.order.lifecycle, "awaiting_technician_review", "a mono final mix goes to the technician");
    const job = (await pool.query("select kind, result from mix_analysis_jobs where order_id = $1", [ma.id])).rows[0];
    assert.equal(job.kind, "master_validation");
    assert.deepEqual(job.result.summary, { auto: 0, review: 0, unclassified: 0 }, "no classification for mastering");
    const fileRow = (await staffGet({ id: ma.id })).json.order.files[0];
    const acc = await staffPost({ action: "check_file", fileId: fileRow.id, accept: true });
    assert.deepEqual(acc.json.extras.copies.map((c) => [c.folderKey, c.destName]), [["07_FINAL_MIX", "FINAL_MIX_01.wav"]]);
    assert.equal((await call(ma.token, "start", { slot: "instrument_stems", name: "x.wav", size: 10, mimeType: "audio/wav", md5: md5("x") })).status, 400);
  });

  await t.test("packages reuse their mixing requirements and the right pipeline", async () => {
    const mm = await paidOrder("mixmaster-stems");
    const get = await call(mm.token, "get");
    assert.deepEqual(get.json.order.slots.map((s) => s.slot), ["instrument_stems", "vocal_stems", "reference_mix"]);
    await sendWav(mm.token, "instrument_stems", "k.wav", wav(signals.kick(2)));
    await sendWav(mm.token, "vocal_stems", "v.wav", wav(signals.vocal(4)));
    await call(mm.token, "submit");
    assert.equal((await pool.query("select kind from mix_analysis_jobs where order_id = $1", [mm.id])).rows[0].kind, "stem_classification");
  });

  await t.test("storage full: upload blocked gracefully, studio alerted once a day, nothing bought", async () => {
    const o = await paidOrder("master");
    // the alert key is per day: forget an alert left by an earlier run of this test
    const owner = new (require("pg").Pool)({ connectionString: DB_URL, max: 1 });
    await owner.query("delete from email_notifications where key like 'drive_quota:%'");
    await owner.end();
    drive.state.quota = { limit: 15 * 1024 ** 3, usage: 15 * 1024 ** 3 - 10 * 1024 ** 2 };
    t.after(() => { drive.state.quota = { limit: null, usage: 0 }; });
    const before = mailer.sent.length;
    const r = await call(o.token, "start", { slot: "stereo_mix", name: "big.wav", size: 50 * 1024 ** 2, mimeType: "audio/wav", md5: md5("x") });
    assert.equal(r.status, 507);
    assert.equal(r.json.error.code, "STORAGE_FULL");
    const r2 = await call(o.token, "start", { slot: "stereo_mix", name: "big.wav", size: 50 * 1024 ** 2, mimeType: "audio/wav", md5: md5("x") });
    assert.equal(r2.status, 507);
    assert.deepEqual(mailer.kinds().slice(before), ["drive_quota_studio"], "one alert, not one per attempt");
    assert.equal((await pool.query("select count(*)::int n from mix_order_files where order_id = $1", [o.id])).rows[0].n, 0);
    // a failing quota check does not block uploads
    drive.state.quota = Object.assign(new Error("about failed"), { status: 500 });
    const ok = await call(o.token, "start", { slot: "stereo_mix", name: "ok.wav", size: 1000, mimeType: "audio/wav", md5: md5("x") });
    assert.equal(ok.status, 200);
    drive.state.quota = { limit: null, usage: 0 };
  });

  await t.test("analysis worker: queue waits for it; bearer token; claim, lease, measurements, finish", async () => {
    const workerEnv = { ...adminEnv, AUDIO_WORKER_TOKEN: WORKER_TOKEN };
    const adminW = adminWith(workerEnv);
    const uploadW = uploadWith({ AUDIO_WORKER_TOKEN: WORKER_TOKEN });
    const o = await paidOrder("mix-stems");
    const k = await sendWav(o.token, "instrument_stems", "k.wav", wav(signals.kick(3)), uploadW);
    await sendWav(o.token, "vocal_stems", "v.wav", wav(signals.vocal(4)), uploadW);
    const sub = await call(o.token, "submit", {}, uploadW);
    assert.equal(sub.json.order.lifecycle, "awaiting_analysis", "with a worker configured the job waits for it");
    const w = (body, token = WORKER_TOKEN) => postJson(adminW, body, { headers: { authorization: `Bearer ${token}` } });
    assert.equal((await w({ action: "worker_claim", worker: "studio-mac" }, "x".repeat(48))).status, 401);
    assert.equal((await postJson(admin, { action: "worker_claim", worker: "studio-mac" }, { headers: { authorization: `Bearer ${WORKER_TOKEN}` } })).status, 401,
      "disabled without AUDIO_WORKER_TOKEN");
    assert.equal((await w({ action: "set_status", worker: "studio-mac", id: o.id, status: "completed" })).status, 400, "the worker token opens nothing else");
    let claim;
    for (;;) { // other tests may have left jobs in the queue: take ours
      claim = await w({ action: "worker_claim", worker: "studio-mac" });
      assert.equal(claim.status, 200);
      assert.ok(claim.json.job, "a job for the worker");
      if (claim.json.job.orderId === o.id) break;
      await w({ action: "worker_finish", worker: "studio-mac", jobId: claim.json.job.id, orderId: claim.json.job.orderId, ok: false, error: "skipped by test" });
    }
    assert.equal(claim.json.job.kind, "stem_classification");
    assert.equal(claim.json.job.files.length, 2);
    assert.ok(claim.json.job.files.every((f) => f.driveFileId), "the worker reads the files from Drive itself");
    const lc = (await call(o.token, "get", {}, uploadW)).json.order.lifecycle;
    assert.equal(lc, "analysis_in_progress");
    // a model with calibration could decide alone; this one claims it with clear margins
    const kick = audio.analyzeBytes(wav(signals.kick(3)));
    const fin = await w({ action: "worker_finish", worker: "studio-mac", jobId: claim.json.job.id, orderId: o.id, ok: true, files: [
      { fileId: k.fileId, header: kick.header, features: kick.features, analyzer: "panns-test", model: "panns-cnn14-mrkll-v0", calibrated: true,
        candidates: [{ category: "kick", score: 0.97 }, { category: "toms", score: 0.02 }] },
    ] });
    assert.equal(fin.status, 200, fin.body);
    assert.equal(fin.json.job.status, "done");
    const ex = (await staffGet({ id: o.id })).json.extras;
    const kc = ex.classifications.find((c) => c.fileId === k.fileId);
    assert.equal(kc.decision, "auto");
    assert.equal(kc.model, "panns-cnn14-mrkll-v0");
    assert.ok(ex.analysis.some((a) => a.fileId === k.fileId && a.source === "worker"));
    assert.equal((await w({ action: "worker_finish", worker: "studio-mac", jobId: claim.json.job.id, orderId: o.id, ok: true, files: [] })).status, 409,
      "a finished job cannot be reported twice");
  });

  await t.test("archive: only finished orders; nothing deleted", async () => {
    assert.equal((await staffPost({ action: "archive", id: st.id })).status, 409);
  });

  await t.test("logs carry no tokens, session URLs or Drive file ids", async () => {
    const all = logs.join("\n");
    assert.doesNotMatch(all, /upload_id=|#t=/);
    for (const o of [bv, st]) assert.ok(!all.includes(o.token));
    for (const f of drive.state.files.keys()) assert.ok(!all.includes(f), "no Drive file id in logs");
  });
});
