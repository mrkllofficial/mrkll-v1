"use strict";

// Mixing & Mastering orders: catalogue (mirror of migration 6, checked by
// tests), file types, private upload links and their verification.
//
// Upload link: https://<site>/upload.html#t=<token> (43 characters).
//   token = base64url(HMAC-SHA256(ORDER_LINK_SECRET, order id ‖ link version ‖ nonce))
// The nonce is 256 random bits stored per link version (migration 7); the
// database stores only SHA-256(token) and finds the order by that hash. The
// token itself is never stored: a copy of the database alone, or the secret
// alone, cannot rebuild a link, and the same version always gives the same
// link (e-mails can be re-sent). The fragment (#) is never sent to a
// server, so it does not appear in access logs or Referer headers; the page
// sends it in the body of POST /api/mix-orders?op=upload. Revoking or
// renewing a link bumps link_version: every older link stops working.

const crypto = require("crypto");
const { ConfigError, requireEnv } = require("./config");

const catalog = require("./catalog");

// Order details per service; the price (VAT included) comes from the one
// catalogue (api/_lib/catalog.js), which tests keep equal to migration 11.
const SERVICE_DETAILS = {
  "mix-bv": { profile: "beat_vocals", mastering: false, page: "mixing-beat-vocals.html" },
  "mix-stems": { profile: "stems", mastering: false, page: "mixing-full-stems.html" },
  master: { profile: "stereo", mastering: true, page: "mastering.html" },
  "mixmaster-bv": { profile: "beat_vocals", mastering: true, page: "mixing-beat-vocals.html" },
  "mixmaster-stems": { profile: "stems", mastering: true, page: "mixing-full-stems.html" },
};
const SERVICES = Object.fromEntries(Object.entries(SERVICE_DETAILS).map(([id, d]) =>
  [id, { name: catalog.MIX[id].name, grossCents: catalog.MIX[id].grossCents, ...d }]));
const VAT_BPS = catalog.TAX.ES_IVA_GENERAL.bps;

// File types per profile, in display order (required first).
const SLOTS = {
  beat_vocals: [
    ["beat", true], ["lead_vocals", true], ["backing_vocals", false], ["doubles", false], ["adlibs", false], ["reference_mix", false],
  ],
  stems: [["instrument_stems", true], ["vocal_stems", true], ["reference_mix", false]],
  stereo: [["stereo_mix", true], ["reference_track", false]],
};
const SLOT_LABELS = {
  beat: "Instrumental / beat",
  lead_vocals: "Lead vocals",
  backing_vocals: "Backing vocals",
  doubles: "Doubles",
  adlibs: "Adlibs",
  reference_mix: "Reference mix",
  instrument_stems: "Instrumental stems",
  vocal_stems: "Vocal tracks",
  stereo_mix: "Final stereo mix",
  reference_track: "Reference track",
};

// The VAT contained in a VAT-inclusive price (never added on top).
function vatIncluded(grossCents, bps = VAT_BPS) {
  return catalog.splitGross(grossCents, bps).taxCents;
}

function priceOf(serviceId) {
  const p = Object.prototype.hasOwnProperty.call(SERVICES, serviceId) ? catalog.mixPrice(serviceId) : null;
  if (!p) return null;
  return { netCents: p.netCents, vatBps: p.taxBps, vatCents: p.taxCents, totalCents: p.grossCents, currency: p.currency };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function getLinkSecret(env = process.env) {
  const secret = requireEnv("ORDER_LINK_SECRET", env);
  if (secret.length < 32) throw new ConfigError("ORDER_LINK_SECRET must be at least 32 characters");
  return secret;
}

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

function deriveUploadToken(secret, orderId, version, nonce) {
  if (!UUID_RE.test(orderId) || !Number.isInteger(version) || version < 1 || !/^[0-9a-f]{64}$/.test(String(nonce))) {
    throw new Error("bad token input");
  }
  return crypto.createHmac("sha256", secret).update(`mrkll-upload-link:v2:${orderId}:${version}:${nonce}`).digest("base64url");
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

// Token of the CURRENT link version of an order (database: nonce + hash).
async function issueUploadToken(repository, orderId, secret) {
  const { version, nonce } = await repository.mixLinkNonce(orderId);
  const token = deriveUploadToken(secret, orderId, Number(version), nonce);
  await repository.mixRegisterToken(orderId, Number(version), hashToken(token));
  return token;
}

async function issueUploadUrl(repository, siteUrl, orderId, secret) {
  return uploadUrl(siteUrl, await issueUploadToken(repository, orderId, secret));
}

// The order of a token (current link version only), or null. The caller
// still checks payment, revocation and expiry with linkProblem().
async function orderByToken(repository, token) {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
  return repository.mixOrderByToken(hashToken(token));
}

function uploadUrl(siteUrl, token) {
  return `${siteUrl}/upload.html#t=${token}`;
}

// An order whose portal may open: paid online (verified Stripe webhook) or
// confirmed by staff after a WhatsApp request (migration 10, no payment).
// Same rule as mix_order_active() in the database.
function isActive(status) {
  return status === "paid" || status === "confirmed";
}

// Why a link cannot be used now, or null. Same answer shape for "unknown
// order" and "wrong version" so a guess learns nothing.
function linkProblem(order, version, now = Date.now()) {
  if (!order || order.linkVersion !== version) return "LINK_INVALID";
  if (order.linkRevokedAt) return order.status === "refunded" ? "ORDER_REFUNDED" : "LINK_REVOKED";
  if (!isActive(order.status)) return order.status === "needs_review" ? "ORDER_UNDER_REVIEW" : "ORDER_NOT_PAID";
  if (!order.linkExpiresAt || new Date(order.linkExpiresAt).getTime() <= now) return "LINK_EXPIRED";
  return null;
}

// What the customer sees of the order lifecycle (migration 7).
const CUSTOMER_STATUS = {
  pending_payment: "awaiting_payment",
  payment_review: "payment_review",
  paid_awaiting_files: "awaiting_files",
  upload_in_progress: "uploading",
  awaiting_analysis: "awaiting_technical_review",
  analysis_in_progress: "awaiting_technical_review",
  awaiting_technician_review: "awaiting_technical_review",
  files_received: "awaiting_technical_review",
  ready_for_production: "ready_for_production",
  in_production: "in_production",
  completed: "completed",
  cancelled: "cancelled",
  refunded: "refunded",
  archived: "completed",
};

// Warnings of a file for the customer: the latest technical source, plus
// the role check of the latest analysis job. Only codes, never metadata.
function fileWarnings(extras, fileId) {
  if (!extras) return [];
  const rows = (extras.analysis || []).filter((a) => a.fileId === fileId);
  const pick = ["worker", "server_header", "browser"].map((src) => rows.find((a) => a.source === src)).find(Boolean);
  const out = new Set(pick ? pick.warnings || [] : []);
  const job = (extras.jobs || []).find((j) => j.status === "done" && j.result);
  const entry = job && Array.isArray(job.result.files) ? job.result.files.find((f) => f.fileId === fileId) : null;
  if (entry) for (const w of entry.warnings || []) if (/^looks_like_/.test(w)) out.add(w);
  return [...out].filter((w) => /^[a-z_]{2,40}$/.test(w));
}

function fileFormat(extras, fileId) {
  if (!extras) return null;
  const rows = (extras.analysis || []).filter((a) => a.fileId === fileId);
  const pick = ["worker", "server_header", "browser"].map((src) => rows.find((a) => a.source === src)).find(Boolean);
  const h = pick && pick.metadata && pick.metadata.header;
  if (!h || !h.sampleRate) return null;
  return { sampleRate: h.sampleRate, bitDepth: h.bitDepth, channels: h.channels, durationSec: h.durationSec == null ? null : h.durationSec };
}

// What the customer may see of their own order (no Drive ids, no history,
// no payment ids, no analysis internals).
function publicOrder(o, extras = null) {
  const lifecycle = extras && extras.lifecycle ? extras.lifecycle : null;
  return {
    reference: o.reference,
    serviceId: o.serviceId,
    serviceName: o.serviceName,
    trackTitle: o.trackTitle || "",
    customerName: o.customerName,
    fileProfile: o.fileProfile,
    netCents: o.netCents,
    vatCents: o.vatCents,
    totalCents: o.totalCents,
    currency: o.currency,
    productionStatus: o.productionStatus,
    lifecycle,
    customerStatus: lifecycle ? CUSTOMER_STATUS[lifecycle] || null : null,
    artistName: extras && extras.artistName ? extras.artistName : "",
    linkExpiresAt: o.linkExpiresAt,
    notes: o.customerNotes || "",
    filesSubmittedAt: o.filesSubmittedAt,
    deliveryUrl: o.productionStatus === "completed" ? o.deliveryUrl : null,
    slots: (o.slots || []).map((s) => ({ slot: s.slot, label: SLOT_LABELS[s.slot] || s.slot, required: s.required, received: s.received })),
    files: (o.files || []).map((f) => ({
      id: f.id, slot: f.slot, fileName: f.fileName, sizeBytes: Number(f.sizeBytes), status: f.status,
      checkNote: f.status === "rejected" ? f.checkNote || "" : "",
      warnings: fileWarnings(extras, f.id),
      format: fileFormat(extras, f.id),
    })),
  };
}

function missingRequired(order) {
  return (order.slots || []).filter((s) => s.required && !s.received).map((s) => s.slot);
}

module.exports = {
  SERVICES, VAT_BPS, SLOTS, SLOT_LABELS, UUID_RE,
  TOKEN_RE, CUSTOMER_STATUS,
  vatIncluded, priceOf, getLinkSecret, deriveUploadToken, hashToken, issueUploadToken, issueUploadUrl, orderByToken, uploadUrl,
  linkProblem, isActive, publicOrder, missingRequired, fileWarnings,
};
