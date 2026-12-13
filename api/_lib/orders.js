"use strict";

// Mixing & Mastering orders: catalogue (mirror of migration 6, checked by
// tests), file types, private upload links and their verification.
//
// Upload link: https://<site>/upload.html#t=<token>. The token is NOT
// stored anywhere: it is base64url(order uuid ‖ link version ‖ HMAC-SHA256
// (ORDER_LINK_SECRET, order id + version)[0..20]). The fragment (#) is never
// sent to a server, so it does not appear in access logs or Referer headers;
// the page sends it in the body of POST /api/mix-orders?op=upload. Revoking or
// renewing a link bumps link_version: every older link stops working.

const crypto = require("crypto");
const { ConfigError, requireEnv } = require("./config");

const SERVICES = {
  "mix-bv": { name: "Mix — Beat + Vocals", netCents: 8900, profile: "beat_vocals", mastering: false, page: "mixing-beat-vocals.html" },
  "mix-stems": { name: "Mix — Full Stems", netCents: 11900, profile: "stems", mastering: false, page: "mixing-full-stems.html" },
  master: { name: "Mastering", netCents: 4900, profile: "stereo", mastering: true, page: "mastering.html" },
  "mixmaster-bv": { name: "Mix + Master — Beat + Vocals", netCents: 13800, profile: "beat_vocals", mastering: true, page: "mixing-beat-vocals.html" },
  "mixmaster-stems": { name: "Mix + Master — Full Stems", netCents: 16800, profile: "stems", mastering: true, page: "mixing-full-stems.html" },
};
const VAT_BPS = 2100;

// File types per profile, in display order (required first).
const SLOTS = {
  beat_vocals: [
    ["beat", true], ["lead_vocals", true], ["backing_vocals", false], ["adlibs", false], ["reference_mix", false],
  ],
  stems: [["instrument_stems", true], ["vocal_stems", true], ["reference_mix", false]],
  stereo: [["stereo_mix", true], ["reference_track", false]],
};
const SLOT_LABELS = {
  beat: "Instrumental / beat",
  lead_vocals: "Lead vocals",
  backing_vocals: "Backing vocals",
  adlibs: "Adlibs",
  reference_mix: "Reference mix",
  instrument_stems: "Instrumental stems",
  vocal_stems: "Vocal tracks",
  stereo_mix: "Final stereo mix",
  reference_track: "Reference track",
};

function vatOf(netCents, bps = VAT_BPS) {
  return Math.round((netCents * bps) / 10000);
}

function priceOf(serviceId) {
  const s = SERVICES[serviceId];
  if (!s) return null;
  const vatCents = vatOf(s.netCents);
  return { netCents: s.netCents, vatBps: VAT_BPS, vatCents, totalCents: s.netCents + vatCents, currency: "eur" };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function getLinkSecret(env = process.env) {
  const secret = requireEnv("ORDER_LINK_SECRET", env);
  if (secret.length < 32) throw new ConfigError("ORDER_LINK_SECRET must be at least 32 characters");
  return secret;
}

function mac(secret, orderId, version) {
  return crypto.createHmac("sha256", secret).update(`mrkll-upload-link:${orderId}:${version}`).digest().subarray(0, 20);
}

function signUploadToken(orderId, version, secret) {
  if (!UUID_RE.test(orderId) || !Number.isInteger(version) || version < 1 || version > 65535) throw new Error("bad token input");
  const id = Buffer.from(orderId.replace(/-/g, ""), "hex");
  const v = Buffer.alloc(2);
  v.writeUInt16BE(version);
  return Buffer.concat([id, v, mac(secret, orderId, version)]).toString("base64url");
}

// { orderId, version } when the token is authentic (signature only: the
// caller still checks version, revocation, expiry and payment in the DB).
function readUploadToken(token, secret) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{51}$/.test(token)) return null;
  const buf = Buffer.from(token, "base64url");
  if (buf.length !== 38) return null;
  const hex = buf.subarray(0, 16).toString("hex");
  const orderId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  const version = buf.readUInt16BE(16);
  const expected = mac(secret, orderId, version);
  if (!crypto.timingSafeEqual(expected, buf.subarray(18))) return null;
  return { orderId, version };
}

function uploadUrl(siteUrl, token) {
  return `${siteUrl}/upload.html#t=${token}`;
}

// Why a link cannot be used now, or null. Same answer shape for "unknown
// order" and "wrong version" so a guess learns nothing.
function linkProblem(order, version, now = Date.now()) {
  if (!order || order.linkVersion !== version) return "LINK_INVALID";
  if (order.linkRevokedAt) return order.status === "refunded" ? "ORDER_REFUNDED" : "LINK_REVOKED";
  if (order.status !== "paid") return order.status === "needs_review" ? "ORDER_UNDER_REVIEW" : "ORDER_NOT_PAID";
  if (!order.linkExpiresAt || new Date(order.linkExpiresAt).getTime() <= now) return "LINK_EXPIRED";
  return null;
}

// What the customer may see of their own order (no Drive ids, no history,
// no payment ids).
function publicOrder(o) {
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
    linkExpiresAt: o.linkExpiresAt,
    notes: o.customerNotes || "",
    filesSubmittedAt: o.filesSubmittedAt,
    deliveryUrl: o.productionStatus === "completed" ? o.deliveryUrl : null,
    slots: (o.slots || []).map((s) => ({ slot: s.slot, label: SLOT_LABELS[s.slot] || s.slot, required: s.required, received: s.received })),
    files: (o.files || []).map((f) => ({
      id: f.id, slot: f.slot, fileName: f.fileName, sizeBytes: Number(f.sizeBytes), status: f.status,
      checkNote: f.status === "rejected" ? f.checkNote || "" : "",
    })),
  };
}

function missingRequired(order) {
  return (order.slots || []).filter((s) => s.required && !s.received).map((s) => s.slot);
}

module.exports = {
  SERVICES, VAT_BPS, SLOTS, SLOT_LABELS, UUID_RE,
  vatOf, priceOf, getLinkSecret, signUploadToken, readUploadToken, uploadUrl, linkProblem, publicOrder, missingRequired,
};
