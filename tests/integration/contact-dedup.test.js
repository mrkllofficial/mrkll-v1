"use strict";

// Contact / rental requests with duplicate protection on the real schema
// (email_notifications, claim_notification, complete_notification from
// migration 3). Brevo is faked: no e-mail leaves the machine.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { createContactHandler } = require("../../api/contact");
const { EmailError } = require("../../api/_lib/brevo");
const { createPool, createPgRepository } = require("../helpers/pg-repository");
const { postJson, SITE } = require("../helpers/http");

const DB_URL = process.env.TEST_DATABASE_URL;
const EMAIL = {
  apiKey: "test-key",
  sender: { email: "studios@mrkll.com", name: "MRKLL Studios" },
  studio: { email: "studios@mrkll.com", name: "MRKLL Studios" },
};

test("contact requests: at most one e-mail per submission (real database)", { skip: !DB_URL && "TEST_DATABASE_URL not set" }, async (t) => {
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const make = (send) => createContactHandler({
    env: { VERCEL_ENV: "preview" },
    getSite: () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) }),
    getEmail: () => EMAIL,
    sendEmail: send,
    getRepository: () => repo,
  });
  const body = (submissionId) => ({
    name: "Ana García", email: "ana@example.com", service: "rental", preferredDate: "2027-02-10", preferredTime: "12:00",
    message: "STUDIO RENTAL REQUEST — 2 hours.", page: "/studio-rental.html", website: "", elapsedMs: 8000, submissionId,
  });
  const rows = async (id) => (await pool.query(
    "select key, kind, status, attempts, booking_id, last_error from email_notifications where key like $1 order by key",
    [`contact:${crypto.createHash("sha256").update(`rental:${id}`).digest("hex").slice(0, 40)}:%`])).rows;

  try {
    await t.test("sent once; a repeat is answered from the record", async () => {
      const sent = [];
      const handler = make(async (m) => { sent.push(m); return { messageId: `<${sent.length}@brevo>` }; });
      const id = crypto.randomUUID();
      const a = await postJson(handler, body(id));
      const b = await postJson(handler, body(id));
      assert.deepEqual(a.json, { sent: true, confirmation: true });
      assert.deepEqual(b.json, { sent: true, confirmation: true, duplicate: true });
      assert.equal(sent.length, 2, "studio + acknowledgement, once");
      const r = await rows(id);
      assert.deepEqual(r.map((x) => [x.kind, x.status, x.booking_id]), [["contact_ack", "sent", null], ["contact_studio", "sent", null]]);
      assert.doesNotMatch(JSON.stringify(r), /ana|García|example\.com|RENTAL REQUEST/i, "nothing personal stored");
    });

    await t.test("concurrent double submit: one e-mail", async () => {
      const sent = [];
      const handler = make(async (m) => { await new Promise((r) => setTimeout(r, 50)); sent.push(m); return { messageId: "<x>" }; });
      const id = crypto.randomUUID();
      const results = await Promise.all([postJson(handler, body(id)), postJson(handler, body(id))]);
      const statuses = results.map((r) => r.status).sort();
      assert.deepEqual(statuses, [200, 409]);
      assert.equal(sent.filter((m) => m.to === EMAIL.studio).length, 1);
    });

    await t.test("failure (even a permanent one) can be retried with the same submission once fixed", async () => {
      let broken = true;
      const sent = [];
      const handler = make(async (m) => {
        if (broken) throw new EmailError("Brevo API error 401 (unauthorized)", { retryable: true, status: 401, hint: "brevo_key_invalid" });
        sent.push(m);
        return { messageId: "<ok>" };
      });
      const id = crypto.randomUUID();
      const first = await postJson(handler, body(id));
      assert.equal(first.status, 503);
      assert.equal(first.json.error.diagnostic.reason, "brevo_key_invalid");
      assert.deepEqual((await rows(id)).map((x) => [x.kind, x.status, x.last_error]), [["contact_studio", "failed", "brevo_key_invalid"]]);
      broken = false;
      const retry = await postJson(handler, body(id));
      assert.deepEqual(retry.json, { sent: true, confirmation: true });
      assert.equal(sent.length, 2);
      const r = await rows(id);
      assert.deepEqual(r.map((x) => [x.kind, x.status, x.attempts]), [["contact_ack", "sent", 1], ["contact_studio", "sent", 2]]);
    });
  } finally {
    await pool.end();
  }
});
