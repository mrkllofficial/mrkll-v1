"use strict";

// Duplicate protection for e-mails sent from a public form, on the table
// email_notifications (migration 3): one row per e-mail, keyed by a hash,
// holding only its kind and delivery status — no name, address or message.
// Used by the contact form (api/contact.js) and the project inquiry form in
// e-mail mode (api/_lib/inquiry.js).
//
// Best effort: every failure of the record turns the protection off for this
// request (createDedup returns null, or a call answers null) instead of
// blocking the request.

const crypto = require("crypto");
const { log } = require("./http");

const DEDUP_TIMEOUT_MS = 3000; // the duplicate check never delays a request for long
const SUBMISSION_ID_RE = /^[A-Za-z0-9-]{16,64}$/;

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// prefix: "contact" (contact form) or "inquiry" (project inquiries).
function createDedup(getRepository, submissionId, service, timeoutMs = DEDUP_TIMEOUT_MS, prefix = "contact") {
  if (!SUBMISSION_ID_RE.test(submissionId)) return null;
  let repository;
  try {
    repository = getRepository();
  } catch (error) {
    log("warn", `${prefix}_dedup_unavailable`, { reason: (error && error.name) || "Error" });
    return null;
  }
  if (!repository || typeof repository.claimNotification !== "function") return null;
  const base = `${prefix}:${crypto.createHash("sha256").update(`${service}:${submissionId}`).digest("hex").slice(0, 40)}`;
  const safe = async (what, fn, fallback) => {
    try {
      return await withTimeout(fn(), timeoutMs);
    } catch (error) {
      log("warn", `${prefix}_dedup_failed`, { what, message: error && error.message, code: error && error.code });
      return fallback;
    }
  };
  return {
    key: (part) => `${base}:${part}`,
    // true: go ahead and send; false: already sent / being sent; null: no record available.
    claim: (part) => safe("claim", () => repository.claimNotification(`${base}:${part}`, null, `${prefix}_${part}`), null),
    status: (part) => safe("status", () => repository.notificationStatus(`${base}:${part}`), null),
    // A failed e-mail is recorded as "failed" (never "abandoned"), so the
    // sender's retry with the same submission can send it once fixed.
    complete: (part, ok, messageId, errorCode) => safe("complete",
      () => repository.completeNotification(`${base}:${part}`, ok ? "sent" : "failed", messageId || null, ok ? null : String(errorCode || "send_failed").slice(0, 80)), null),
  };
}

module.exports = { createDedup, withTimeout, DEDUP_TIMEOUT_MS, SUBMISSION_ID_RE };
