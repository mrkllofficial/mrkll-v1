#!/usr/bin/env node
"use strict";

// MRKLL audio analysis worker — runs on a STUDIO machine (not on Vercel).
//
// It takes analysis jobs from the site, reads each file directly from the
// studio's Google Drive (the bytes never pass through Vercel and are never
// sent to any third-party AI service), measures the whole file with
// js/audio-analysis.js and reports the numbers. Optionally a LOCAL model
// (MODEL_MODULE) can add instrument scores; the site applies the same
// decision policy (automatic only for a calibrated model).
//
//   node worker/audio-worker.js --once     one job, then exit
//   node worker/audio-worker.js            keep polling (every POLL_SECONDS)
//
// Environment (never printed):
//   MRKLL_SITE_URL        e.g. https://www.mrkll.com (the site whose API to call)
//   AUDIO_WORKER_TOKEN    same value as in Vercel (≥ 32 characters)
//   WORKER_NAME           e.g. studio-mac (letters, digits, . _ -)
//   GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, GOOGLE_DRIVE_REFRESH_TOKEN,
//   GOOGLE_DRIVE_FOLDER_ID                         same Drive account as the site
//   MODEL_MODULE          optional: path of a JS module exporting
//                         async classify(filePath, { header, features }) ->
//                         { model, calibrated, candidates: [{ category, score }] }
//   POLL_SECONDS          optional, default 60

const fs = require("fs");
const os = require("os");
const path = require("path");
const audio = require("../js/audio-analysis.js");
const { createDriveClient, getDriveConfig } = require("../api/_lib/google-drive");

const FILES_URL = "https://www.googleapis.com/drive/v3/files";

function say(event, fields = {}) {
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`);
}

// Streams one Drive file through the analyzer (and to a temp file when a
// model needs it). Returns { header, features, tempPath? }.
async function measureDriveFile({ fetchImpl, accessToken, fileId, sizeBytes, keepFile }) {
  const token = await accessToken();
  const res = await fetchImpl(`${FILES_URL}/${encodeURIComponent(fileId)}?alt=media`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok || !res.body) throw new Error(`Drive download failed (HTTP ${res.status})`);
  let head = Buffer.alloc(0), header = null, analyzer = null, out = null, tempPath = null;
  if (keepFile) {
    tempPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mrkll-worker-")), "audio");
    out = fs.createWriteStream(tempPath, { mode: 0o600 });
  }
  const pending = [];
  for await (const chunk of res.body) {
    const bytes = Buffer.from(chunk);
    if (out) out.write(bytes);
    if (!header) {
      head = Buffer.concat([head, bytes]);
      pending.push(bytes);
      if (head.length < 65536 && head.length < sizeBytes) continue;
      header = audio.parseHeader(head.subarray(0, 1048576), sizeBytes);
      if (header.sampleRate) {
        analyzer = audio.createAnalyzer(header);
        for (const p of pending) analyzer.push(p);
      }
      pending.length = 0;
      continue;
    }
    if (analyzer && !analyzer.done) analyzer.push(bytes);
  }
  if (!header) {
    header = audio.parseHeader(head, sizeBytes);
    if (header.sampleRate) { analyzer = audio.createAnalyzer(header); analyzer.push(head); }
  }
  if (out) await new Promise((resolve) => out.end(resolve));
  return { header: audio.publicHeader(header), features: analyzer ? analyzer.result() : null, tempPath };
}

async function processJob(job, { fetchImpl, accessToken, model }) {
  const files = [];
  for (const f of job.files || []) {
    const classify = model && job.kind === "stem_classification" && audio.CLASSIFIED_SLOTS[f.slot];
    const m = await measureDriveFile({ fetchImpl, accessToken, fileId: f.driveFileId, sizeBytes: Number(f.sizeBytes), keepFile: Boolean(classify) });
    const item = { fileId: f.id, header: m.header, features: m.features, analyzer: audio.ANALYZER };
    if (classify && m.features) {
      try {
        const r = await model.classify(m.tempPath, { header: m.header, features: m.features });
        if (r && Array.isArray(r.candidates)) Object.assign(item, { candidates: r.candidates, model: r.model, calibrated: r.calibrated === true });
      } finally {
        fs.rmSync(path.dirname(m.tempPath), { recursive: true, force: true });
      }
    } else if (m.tempPath) {
      fs.rmSync(path.dirname(m.tempPath), { recursive: true, force: true });
    }
    files.push(item);
  }
  return files;
}

function createApi({ siteUrl, token, worker, fetchImpl }) {
  return async (body) => {
    const res = await fetchImpl(`${siteUrl.replace(/\/$/, "")}/api/admin/orders`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ worker, ...body }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`site answered ${res.status}${json && json.error ? ` ${json.error.code}` : ""}`);
    return json;
  };
}

async function runOnce({ api, fetchImpl, accessToken, model }) {
  const { job } = await api({ action: "worker_claim" });
  if (!job) return null;
  say("job_claimed", { jobId: job.id, kind: job.kind, files: (job.files || []).length });
  try {
    const files = await processJob(job, { fetchImpl, accessToken, model });
    const r = await api({ action: "worker_finish", jobId: job.id, orderId: job.orderId, ok: true, files });
    say("job_done", { jobId: job.id, status: r.job && r.job.status });
  } catch (error) {
    say("job_failed", { jobId: job.id, message: String(error && error.message).slice(0, 200) });
    await api({ action: "worker_finish", jobId: job.id, orderId: job.orderId, ok: false, error: String(error && error.message).slice(0, 300) })
      .catch((e) => say("job_report_failed", { jobId: job.id, message: String(e && e.message).slice(0, 200) }));
  }
  return job.id;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const siteUrl = String(env.MRKLL_SITE_URL || "");
  const token = String(env.AUDIO_WORKER_TOKEN || "");
  const worker = String(env.WORKER_NAME || "studio");
  if (!/^https:\/\//.test(siteUrl) || token.length < 32 || !/^[A-Za-z0-9_.-]{1,40}$/.test(worker)) {
    say("config_error", { message: "Set MRKLL_SITE_URL (https), AUDIO_WORKER_TOKEN (≥ 32 chars) and WORKER_NAME." });
    process.exitCode = 2;
    return;
  }
  const drive = createDriveClient(getDriveConfig(env));
  const model = env.MODEL_MODULE ? require(path.resolve(env.MODEL_MODULE)) : null;
  const fetchImpl = globalThis.fetch;
  const api = createApi({ siteUrl, token, worker, fetchImpl });
  const poll = Math.max(15, Number(env.POLL_SECONDS) || 60) * 1000;
  for (;;) {
    let id = null;
    try {
      id = await runOnce({ api, fetchImpl, accessToken: drive.accessToken, model });
    } catch (error) {
      say("poll_failed", { message: String(error && error.message).slice(0, 200) });
    }
    if (argv.includes("--once")) return;
    if (!id) await new Promise((r) => setTimeout(r, poll));
  }
}

if (require.main === module) main();

module.exports = { measureDriveFile, processJob, createApi, runOnce, main };
