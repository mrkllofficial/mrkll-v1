"use strict";

// GET /api/booking-status on the real SQL schema: a real hold created by the
// checkout API, then the states the success page can show.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { createBookingStatusHandler } = require("../../api/booking-status");
const { createCheckoutHandler } = require("../../api/create-checkout-session");
const { createAvailabilityHandler } = require("../../api/availability");
const { createWebhookHandler } = require("../../api/stripe-webhook");
const { createPool, createPgRepository } = require("../helpers/pg-repository");
const { createFakeStripe } = require("../helpers/fake-stripe");
const { invoke, postJson, SITE } = require("../helpers/http");
const ev = require("../helpers/stripe-events");
const time = require("../../api/_lib/time");

const DB_URL = process.env.TEST_DATABASE_URL;

test("booking status against the real database", { skip: !DB_URL && "TEST_DATABASE_URL not set" }, async (t) => {
  const pool = createPool(DB_URL);
  const repo = createPgRepository(pool);
  const created = new Set();
  const site = () => ({ siteUrl: SITE, allowedOrigins: new Set([SITE]) });
  const availability = createAvailabilityHandler({ getRepository: () => repo });

  t.after(async () => {
    if (created.size) {
      await pool.query("delete from email_notifications where booking_id = any($1::uuid[])", [[...created]]);
      await pool.query("delete from stripe_events where booking_id = any($1::uuid[])", [[...created]]);
      await pool.query("delete from bookings where id = any($1::uuid[])", [[...created]]);
    }
    await pool.end();
  });

  const today = time.todayIn("Europe/Madrid");
  let day = null;
  for (let m = today.slice(0, 7); !day && m <= time.addDays(today, 90).slice(0, 7); m = time.addMonths(m, 1)) {
    const r = await invoke(availability, { query: { package: "pro", month: m } });
    day = (r.json.days.find((d) => d.date > time.addDays(today, 3) && d.status === "available" && d.slots.some((s) => s.start === "10:00" && s.available)) || {}).date;
  }
  assert.ok(day, "a free day");

  const stripe = createFakeStripe({ prefix: `cs_test_${crypto.randomBytes(4).toString("hex")}_` });
  const checkout = createCheckoutHandler({ getRepository: () => repo, getStripe: () => stripe, getSite: site, getSalt: () => "s".repeat(40) });
  const r = await postJson(checkout, { packageId: "pro", date: day, startTime: "10:00" }, { ip: "100.64.9.9" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  created.add(r.json.bookingId);
  const sessionId = [...stripe.sessions.keys()][0];
  const params = stripe.calls.create[0].params;
  assert.equal(params.metadata.site, new URL(SITE).host);

  let stripeSession = { payment_status: "unpaid", status: "open" };
  const status = createBookingStatusHandler({
    getRepository: () => repo,
    getStripe: () => ({ checkout: { sessions: { retrieve: async () => stripeSession } } }),
  });
  const get = async () => (await invoke(status, { query: { session_id: sessionId } })).json;

  const pending = await get();
  assert.equal(pending.status, "awaiting_payment");
  assert.equal(pending.reference, r.json.reference);
  assert.equal(pending.date, day);
  assert.equal(pending.startTime, "10:00");
  assert.equal(pending.endTime, "14:00");
  assert.equal(pending.currency, "EUR");
  assert.equal(pending.amountCents, params.line_items[0].price_data.unit_amount);
  assert.equal(pending.testMode, true);

  stripeSession = { payment_status: "paid", status: "complete" };
  assert.equal((await get()).status, "processing", "paid, webhook not arrived yet");

  const { stripe: whStripe } = ev.stripeForWebhook();
  const mailer = ev.fakeMailer();
  const webhook = createWebhookHandler({
    getRepository: () => repo, getStripe: () => whStripe, getSecret: () => ev.WEBHOOK_SECRET,
    getEmail: () => ev.EMAIL_CONFIG, getLivemode: () => false, sendEmail: mailer.send, getSiteHost: () => new URL(SITE).host,
  });
  const paid = ev.makeEvent("checkout.session.completed", ev.checkoutSession({
    id: sessionId, bookingId: r.json.bookingId, paymentIntent: `pi_bs_${crypto.randomBytes(4).toString("hex")}`,
    amount: params.line_items[0].price_data.unit_amount, metadata: params.metadata,
  }));
  assert.equal((await ev.deliver(webhook, paid)).json.result, "confirmed");
  const confirmed = await get();
  assert.equal(confirmed.status, "confirmed");
  for (const secret of ["ana@example.com", "Ana", "pi_bs_"]) assert.ok(!JSON.stringify(confirmed).includes(secret), secret);

  assert.equal((await invoke(status, { query: { session_id: "cs_test_unknown_123456" } })).status, 404);
});
