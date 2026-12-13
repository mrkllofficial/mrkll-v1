"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const audio = require("../../js/audio-analysis.js");
const { wav, signals } = require("../helpers/synth-audio.js");
const worker = require("../../worker/audio-worker.js");

// A fake Drive download that streams the file in small, odd-sized chunks.
function fakeFetch(files, calls) {
  return async (url, init) => {
    calls.push([url, init && init.method, init && init.headers && init.headers.Authorization ? "auth" : "none"]);
    const m = /files\/([^?]+)\?alt=media/.exec(url);
    const bytes = m && files[decodeURIComponent(m[1])];
    if (!bytes) return { ok: false, status: 404 };
    return { ok: true, status: 200, body: (async function* () { for (let o = 0; o < bytes.length; o += 7777) yield bytes.subarray(o, o + 7777); })() };
  };
}

test("worker: streams each file from Drive and measures the WHOLE file like the browser", async () => {
  const kick = wav(signals.kick(4), { bits: 24 });
  const calls = [];
  const out = await worker.measureDriveFile({ fetchImpl: fakeFetch({ K1: kick }, calls), accessToken: async () => "tok", fileId: "K1", sizeBytes: kick.length });
  const local = audio.analyzeBytes(kick);
  assert.deepEqual(out.features, local.features);
  assert.equal(out.header.sampleRate, 44100);
  assert.equal(out.header.bitDepth, 24);
  assert.equal(out.tempPath, null, "no copy on disk without a model");
  assert.deepEqual(calls, [["https://www.googleapis.com/drive/v3/files/K1?alt=media", undefined, "auth"]]);
});

test("worker: a local model adds scores for Full Stems only; temp copies are removed", async () => {
  const files = { A: wav(signals.kick(2)), B: wav(signals.vocal(3)) };
  const seen = [];
  const model = {
    async classify(filePath, m) {
      seen.push([fs.existsSync(filePath), fs.statSync(filePath).size, m.header.sampleRate]);
      return { model: "local-test", calibrated: false, candidates: [{ category: "kick", score: 0.9 }] };
    },
  };
  const job = { kind: "stem_classification", files: [
    { id: "f1", slot: "instrument_stems", driveFileId: "A", sizeBytes: files.A.length },
    { id: "f2", slot: "reference_mix", driveFileId: "B", sizeBytes: files.B.length },
  ] };
  const out = await worker.processJob(job, { fetchImpl: fakeFetch(files, []), accessToken: async () => "t", model });
  assert.deepEqual(seen, [[true, files.A.length, 44100]], "only the stem went to the model, as a complete local file");
  assert.equal(out[0].model, "local-test");
  assert.equal(out[1].candidates, undefined, "reference files are not classified");
  const roles = await worker.processJob({ ...job, kind: "role_validation" }, { fetchImpl: fakeFetch(files, []), accessToken: async () => "t", model });
  assert.ok(roles.every((f) => !f.candidates), "Beat + Vocals: no instrument classification");
});

test("worker: claim → measure → finish; a failure is reported for retry", async () => {
  const files = { A: wav(signals.kick(2)) };
  const sent = [];
  let claims = 0;
  const api = async (body) => {
    sent.push(body);
    if (body.action === "worker_claim") return { job: claims++ ? null : { id: 7, orderId: "o", kind: "master_validation", files: [{ id: "f1", slot: "stereo_mix", driveFileId: "A", sizeBytes: files.A.length }] } };
    return { job: { status: "done" } };
  };
  const log = process.stdout.write;
  process.stdout.write = () => true;
  try {
    assert.equal(await worker.runOnce({ api, fetchImpl: fakeFetch(files, []), accessToken: async () => "t" }), 7);
    assert.equal(await worker.runOnce({ api, fetchImpl: fakeFetch(files, []), accessToken: async () => "t" }), null);
    const fin = sent.find((b) => b.action === "worker_finish");
    assert.equal(fin.ok, true);
    assert.equal(fin.files[0].fileId, "f1");
    assert.ok(fin.files[0].features.peakDbfs < 0);
    // Drive down: the job is reported as failed (the site retries it later)
    claims = 0;
    sent.length = 0;
    await worker.runOnce({ api, fetchImpl: fakeFetch({}, []), accessToken: async () => "t" });
    const failed = sent.find((b) => b.action === "worker_finish");
    assert.equal(failed.ok, false);
    assert.match(failed.error, /Drive download failed/);
  } finally {
    process.stdout.write = log;
  }
});

test("worker: refuses to start without https site, token and name", async () => {
  const log = process.stdout.write;
  let out = "";
  process.stdout.write = (s) => { out += s; return true; };
  try {
    await worker.main(["--once"], { MRKLL_SITE_URL: "http://x", AUDIO_WORKER_TOKEN: "short" });
  } finally {
    process.stdout.write = log;
  }
  assert.match(out, /config_error/);
  assert.doesNotMatch(out, /short/, "secrets are never printed");
  process.exitCode = 0;
});
