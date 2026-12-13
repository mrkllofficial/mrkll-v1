"use strict";

// Mix & Master portal (migration 7): Drive organisation, storage guard,
// file checks and the analysis jobs. Used by the customer upload API, the
// staff API and the studio's analysis worker endpoints.
//
// Drive layout (all created by this app, drive.file scope):
//   <GOOGLE_DRIVE_FOLDER_ID = MRKLL/ORDERS>/MRK-O-XXXXXXXX/
//       01_ORIGINALS   the customer's files, exactly as uploaded (never changed)
//       02_DRUMS … 10_REVIEW, 07_INSTRUMENTAL or 07_FINAL_MIX
//                      COPIES made server-side by Drive (no bytes through Vercel),
//                      created only when a file goes there (no empty folders)
//       09_NOTES/PROJECT_NOTES.txt   the customer's notes
// Nothing here deletes a file. No public sharing link is ever created.

const audio = require("../../js/audio-analysis.js");
const orders = require("./orders");
const { log } = require("./http");

const NOTES_FOLDER = "09_NOTES";
const ORIGINALS = "01_ORIGINALS";
const STORAGE_MARGIN_BYTES = 256 * 1024 * 1024;
const HEADER_BYTES = 256 * 1024;

class StorageFullError extends Error {
  constructor(freeBytes) {
    super("Drive storage full");
    this.name = "StorageFullError";
    this.freeBytes = freeBytes;
  }
}

// --- folders ----------------------------------------------------------------

async function ensureOrderFolder(repository, drive, order) {
  if (order.driveFolderId) return order.driveFolderId;
  const created = await drive.createFolder(order.reference, { mrkll_order: order.id });
  return repository.mixSetFolder(order.id, created);
}

async function ensureOriginalsFolder(repository, drive, order, extras) {
  if (extras && extras.originalsFolderId) return extras.originalsFolderId;
  const parent = await ensureOrderFolder(repository, drive, order);
  const created = await drive.createFolder(ORIGINALS, { mrkll_order: order.id, mrkll_folder: ORIGINALS }, parent);
  return repository.mixSetOriginalsFolder(order.id, created);
}

async function ensureSubfolder(repository, drive, order, extras, key) {
  const known = extras && extras.driveSubfolders && extras.driveSubfolders[key];
  if (known) return known;
  const parent = await ensureOrderFolder(repository, drive, order);
  const created = await drive.createFolder(key, { mrkll_order: order.id, mrkll_folder: key }, parent);
  const id = await repository.mixSetSubfolder(order.id, key, created);
  if (extras) extras.driveSubfolders = { ...(extras.driveSubfolders || {}), [key]: id };
  return id;
}

// --- storage ------------------------------------------------------------------

// Throws StorageFullError when the Drive cannot take `size` more bytes. A
// failed quota check does not block (the upload itself reports a full Drive).
async function assertStorage(drive, size) {
  let q;
  try {
    q = await drive.storageQuota();
  } catch (error) {
    log("warn", "drive_quota_check_failed", { status: error && error.status, reason: error && error.reason });
    return null;
  }
  if (q.limit == null || !Number.isFinite(q.limit)) return null;
  const free = Math.max(0, q.limit - q.usage);
  if (free < size + STORAGE_MARGIN_BYTES) throw new StorageFullError(free);
  return free;
}

function isQuotaError(error) {
  return Boolean(error && /storageQuotaExceeded|quotaExceeded/i.test(String(error.reason || "")));
}

// --- file checks -----------------------------------------------------------------

function expectFor(order, slot) {
  return { finalMix: order.fileProfile === "stereo" && slot === "stereo_mix" };
}

// Warnings of one file from a header (+ measurements when there are some).
function warningsFor(order, slot, fileName, header, features) {
  let w = audio.technicalWarnings(fileName, header, features, expectFor(order, slot));
  if (order.fileProfile === "beat_vocals" && features) w = w.concat(audio.roleWarnings(slot, features, header));
  return [...new Set(w)];
}

// Measurements sent by the browser at "start": informative only.
async function saveBrowserAnalysis(repository, order, fileId, slot, fileName, input) {
  const clean = audio.sanitizeMeasurement(input);
  if (!clean || (!clean.header.sampleRate && !clean.header.error)) return [];
  const header = clean.header.sampleRate ? clean.header : null;
  const warnings = warningsFor(order, slot, fileName, header, header ? clean.features : null);
  await repository.mixSaveFileAnalysis(order.id, fileId, "browser", audio.ANALYZER, { header: clean.header, features: clean.features }, warnings);
  return warnings;
}

// After an upload: the server reads the first bytes back from Drive and
// checks the header itself (the browser's numbers are not trusted).
async function checkHeaderOnDrive(repository, drive, order, row, driveFileId, extras) {
  let bytes;
  try {
    bytes = await drive.readRange(driveFileId, 0, Math.min(HEADER_BYTES, Number(row.sizeBytes)) - 1);
  } catch (error) {
    log("warn", "upload_header_read_failed", { orderId: order.id, status: error && error.status, reason: error && error.reason });
    return null;
  }
  const header = audio.parseHeader(bytes, Number(row.sizeBytes));
  const browser = extras && (extras.analysis || []).find((a) => a.fileId === row.id && a.source === "browser");
  const browserHeader = browser && browser.metadata ? browser.metadata.header : null;
  const features = browser && browser.metadata && header.sampleRate && !audio.headerMismatch(browserHeader, header) ? browser.metadata.features : null;
  const warnings = warningsFor(order, row.slot, row.fileName, header, features);
  if (audio.headerMismatch(browserHeader, header)) warnings.push("header_mismatch");
  await repository.mixSaveFileAnalysis(order.id, row.id, "server_header", audio.ANALYZER, { header: audio.publicHeader(header) }, warnings);
  return { header, warnings };
}

// --- notes ---------------------------------------------------------------------

function notesText(order, extras) {
  return [
    `Order: ${order.reference}`, `Service: ${order.serviceName}`,
    `Artist: ${(extras && extras.artistName) || "—"}`, `Track: ${order.trackTitle || "—"}`, "",
    "Customer notes:", order.customerNotes || "—", "",
    "This file mirrors the database (the source of truth). Re-written after every customer change.", "",
  ].join("\n");
}

// Writes 09_NOTES/PROJECT_NOTES.txt from the given state. One file per
// order: if two requests create it at the same time, the database keeps
// the first id and the other new file (ours, just created) is trashed.
async function writeNotesFile(repository, drive, order, extras) {
  const text = notesText(order, extras);
  const known = extras && extras.driveSubfolders && extras.driveSubfolders.notes_file;
  if (known) return drive.writeTextFile({ fileId: known, text });
  const folder = await ensureSubfolder(repository, drive, order, extras, NOTES_FOLDER);
  const id = await drive.writeTextFile({ name: "PROJECT_NOTES.txt", parentId: folder, text, appProperties: { mrkll_order: order.id } });
  const winner = await repository.mixSetSubfolder(order.id, "notes_file", id);
  if (winner !== id) {
    try { await drive.trashFile(id); } catch (error) { log("warn", "notes_duplicate_trash_failed", { orderId: order.id }); }
    await drive.writeTextFile({ fileId: winner, text });
  }
  return winner;
}

// Brings the Drive notes file in line with the DATABASE (never with the
// request that triggered it), so the newest saved text always wins. If the
// customer saved again while we were writing, write once more.
// mode "always": submission / staff; "if_exists_or_submitted": customer edits
// (before the first submission there is no file: it is written at submit).
async function syncNotesFile(repository, drive, orderId, mode = "always") {
  const stateOf = (o, ex) => JSON.stringify([o.customerNotes || "", o.trackTitle || "", (ex && ex.artistName) || ""]);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const order = await repository.mixGetOrder(orderId);
    const extras = await repository.mixOrderExtras(orderId);
    if (!order || !extras) return null;
    const exists = Boolean(extras.driveSubfolders && extras.driveSubfolders.notes_file);
    if (mode !== "always" && !exists && order.productionStatus !== "files_submitted") return null;
    await writeNotesFile(repository, drive, order, extras);
    const after = await repository.mixGetOrder(orderId);
    const afterExtras = await repository.mixOrderExtras(orderId);
    if (stateOf(after, afterExtras) === stateOf(order, extras)) return true;
  }
  log("warn", "notes_sync_unsettled", { orderId });
  return false;
}

// --- organised copies ----------------------------------------------------------------

const CLASSIFICATION_FOLDERS = new Set(["02_DRUMS", "03_BASS", "04_MELODIC", "05_VOCALS", "06_FX", "07_INSTRUMENTAL", "10_REVIEW"]);

// Target of a file: [folderKey, prefix] from its type (Beat + Vocals,
// Mastering, references) or its decided category (Full Stems).
function targetOf(file, category) {
  if (category) {
    const t = audio.TAXONOMY[category];
    return t ? [audio.folderFor(category), t[2]] : ["10_REVIEW", "UNCLASSIFIED"];
  }
  return audio.ROLE_COPIES[file.slot] || null;
}

// One copy per file and folder. Never touches the original. Returns the
// copy row ({ created, id, destName, driveFileId }) or null.
async function organizeCopy(repository, drive, order, extras, file, target, actor) {
  if (!target || !file.driveFileId) return null;
  const [folderKey, prefix] = target;
  const existing = await repository.mixFindCopy(file.id, folderKey);
  if (existing) return { created: false, ...existing };
  const parentId = await ensureSubfolder(repository, drive, order, extras, folderKey);
  const index = await repository.mixNextCopyIndex(order.id, prefix);
  const name = audio.copyName(prefix, index, file.fileName);
  const copy = await drive.copyFile(file.driveFileId, { name, parentId, appProperties: { mrkll_order: order.id, mrkll_copy_of: file.id } });
  const r = await repository.mixRegisterCopy(order.id, file.id, folderKey, name, copy.id, actor);
  if (!r.created) {
    // Another request made the same copy first: ours is redundant (trash, recoverable).
    try { await drive.trashFile(copy.id); } catch (error) { log("warn", "copy_duplicate_trash_failed", { orderId: order.id }); }
  }
  return r;
}

// Full Stems: after a technician decision the classification copy follows
// the category (moved and renamed, never deleted).
async function placeClassifiedCopy(repository, drive, order, extras, file, category, actor) {
  const target = targetOf(file, category);
  const current = (extras.copies || []).find((c) => c.fileId === file.id && CLASSIFICATION_FOLDERS.has(c.folderKey));
  if (!current) return organizeCopy(repository, drive, order, extras, file, target, actor);
  const [folderKey, prefix] = target;
  if (current.folderKey === folderKey && current.destName.startsWith(`${prefix}_`)) return { created: false, ...current };
  const index = await repository.mixNextCopyIndex(order.id, prefix);
  const name = audio.copyName(prefix, index, file.fileName);
  const parentId = await ensureSubfolder(repository, drive, order, extras, folderKey);
  const oldParent = current.folderKey === folderKey ? null : extras.driveSubfolders[current.folderKey];
  await drive.updateFile(current.driveFileId, { name, addParent: oldParent ? parentId : null, removeParent: oldParent });
  return repository.mixRelocateCopy(current.id, folderKey, name, actor);
}

// --- analysis jobs ---------------------------------------------------------------

function pickMeasurements(f) {
  const a = f.analysis || {};
  const meta = (src) => (a[src] && a[src].metadata) || null;
  const header = (meta("worker") && meta("worker").header) || (meta("server_header") && meta("server_header").header)
    || (meta("browser") && meta("browser").header) || null;
  let features = (meta("worker") && meta("worker").features) || null;
  if (!features && meta("browser") && !audio.headerMismatch(meta("browser").header, header)) features = meta("browser").features || null;
  return { header, features };
}

// Runs the rules on a claimed job and records the outcome. `overrides`
// (from the studio worker) carries per-file measurements and model scores.
async function completeJob(repository, job, workerName, overrides = {}) {
  const profile = job.fileProfile;
  const files = (job.files || []).map((f) => {
    const m = overrides[f.id] && overrides[f.id].header ? overrides[f.id] : pickMeasurements(f);
    return { id: f.id, slot: f.slot, fileName: f.fileName, header: m.header, features: m.features };
  });
  const out = audio.analyseOrder(profile, files, { calibrated: false });
  // A worker with a model sends candidates: the same policy decides.
  for (const entry of out.files) {
    const o = overrides[entry.fileId];
    if (entry.classification && o && Array.isArray(o.candidates) && o.candidates.length) {
      entry.classification = audio.decide(o.candidates.filter((c) => audio.TAXONOMY[c.category] && c.score >= 0 && c.score <= 1)
        .sort((a, b) => b.score - a.score), { calibrated: o.calibrated === true, model: o.model, quality: entry.warnings.includes("clipping") ? "clipping" : "ok" });
    }
  }
  let needsReview = out.needsReview;
  for (const entry of out.files) {
    const c = entry.classification;
    if (!c) continue;
    const r = await repository.mixRecordClassification(entry.fileId, job.id, c.category, c.family, c.confidence, c.margin,
      c.alternatives, String(c.model).slice(0, 60), c.calibrated, c.decision, c.reasons);
    if (c.decision !== "auto" && r && r.recorded) needsReview = true;
  }
  const summary = { auto: 0, review: 0, unclassified: 0 };
  out.files.forEach((e) => { if (e.classification) summary[e.classification.decision]++; });
  const result = {
    kind: out.kind, source: workerName, analyzer: audio.ANALYZER, model: audio.MODEL, needsReview, summary,
    files: out.files.map((e) => ({ fileId: e.fileId, slot: e.slot, warnings: e.warnings, role: e.role ? e.role.likely : undefined })),
  };
  return repository.mixFinishJob(job.id, workerName, true, result, null);
}

// Queue the analysis of a submitted order. Without a studio worker
// (AUDIO_WORKER_TOKEN unset) the light rules run at once on the stored
// measurements; with one, the job waits for it.
async function enqueueAnalysis(repository, orderId, actor, env = process.env) {
  const job = await repository.mixEnqueueAnalysis(orderId, actor);
  if (workerEnabled(env)) return { job, ran: false };
  return { job, ran: await runInline(repository, job.id) };
}

async function runInline(repository, jobId) {
  try {
    const job = await repository.mixClaimJob("inline", 120, jobId);
    if (!job) return false;
    try {
      await completeJob(repository, job, "inline");
    } catch (error) {
      log("error", "analysis_inline_failed", { jobId, message: error && error.message });
      await repository.mixFinishJob(job.id, "inline", false, null, String((error && error.message) || "error").slice(0, 300));
      return false;
    }
    return true;
  } catch (error) {
    log("error", "analysis_inline_claim_failed", { jobId, message: error && error.message });
    return false;
  }
}

function workerEnabled(env = process.env) {
  return String(env.AUDIO_WORKER_TOKEN || "").length >= 32;
}

module.exports = {
  ORIGINALS, NOTES_FOLDER, StorageFullError, CLASSIFICATION_FOLDERS,
  ensureOrderFolder, ensureOriginalsFolder, ensureSubfolder, assertStorage, isQuotaError,
  warningsFor, saveBrowserAnalysis, checkHeaderOnDrive, writeNotesFile, syncNotesFile, notesText,
  targetOf, organizeCopy, placeClassifiedCopy,
  pickMeasurements, completeJob, enqueueAnalysis, runInline, workerEnabled,
};
