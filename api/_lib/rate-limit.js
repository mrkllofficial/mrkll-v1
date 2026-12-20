"use strict";

// Best-effort, in-memory rate limit (fixed window per key).
//
// Each Vercel Function instance keeps its own counters, and instances come
// and go, so this only stops simple loops hitting a warm instance. It is a
// first line of defence, not a guarantee: the real limit belongs in the
// Vercel Firewall (see docs/launch-checklist.md). Keys should be hashed
// (never store raw IP addresses).

function createRateLimiter({ limit, windowMs, maxKeys = 5000, now = () => Date.now() }) {
  const hits = new Map(); // key -> { count, resetAt }

  function sweep(t) {
    for (const [key, entry] of hits) {
      if (entry.resetAt <= t) hits.delete(key);
    }
  }

  // Returns { allowed, retryAfterSeconds }.
  function take(key) {
    const t = now();
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= t) {
      if (hits.size >= maxKeys) sweep(t);
      if (hits.size >= maxKeys) hits.delete(hits.keys().next().value); // bounded memory
      entry = { count: 0, resetAt: t + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > limit) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - t) / 1000)) };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  // Same answer as take() would give, without counting an attempt.
  function check(key) {
    const t = now();
    const entry = hits.get(key);
    if (entry && entry.resetAt > t && entry.count >= limit) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - t) / 1000)) };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  return { take, check, size: () => hits.size };
}

module.exports = { createRateLimiter };
