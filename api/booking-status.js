"use strict";

// GET /api/booking-status?session_id=cs_...
//
// Used by booking-success.html (Stripe adds the session id to the success
// URL) to show the REAL state of the booking. Only the Stripe webhook can
// confirm a booking; this endpoint only reads.
//
// 200 { status, reference, packageId, packageName, date, startTime, endTime, timezone,
//       amountCents, currency, testMode }
//     status: confirmed | processing | awaiting_payment | review | conflict
//             | refunded | expired
// 400 INVALID_INPUT  404 NOT_FOUND  405  500 CONFIG_ERROR  503 SERVICE_UNAVAILABLE
//
// No personal data (name, e-mail, phone, Stripe ids) is ever returned: the
// session id is a long random value only the paying browser receives.

const { sendJson, sendError, allowMethods, getQuery, log } = require("./_lib/http");
const db = require("./_lib/db");
const stripeLib = require("./_lib/stripe");

const SESSION_ID_RE = /^cs_(test|live)_[A-Za-z0-9_]{8,250}$/;

// Database states that are final for the customer.
const FINAL = {
  confirmed: "confirmed",
  needs_review: "review",
  payment_conflict: "conflict",
  refunded: "refunded",
};

function localParts(instant, timeZone) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(instant));
  const get = (type) => parts.find((p) => p.type === type).value;
  return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}` };
}

// pending_payment / expired / cancelled: ask Stripe whether the customer paid
// (the webhook may simply not have arrived yet).
async function pendingStatus(stripe, booking, sessionId) {
  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId);
  } catch (error) {
    log("error", "booking_status_stripe_failed", { bookingId: booking.id, message: error && error.message });
    return booking.status === "pending_payment" ? "processing" : "expired";
  }
  if (session && session.payment_status === "paid") return "processing"; // the webhook settles it
  if (booking.status === "pending_payment" && session && session.status === "open") return "awaiting_payment";
  return "expired";
}

function publicView(booking, status, sessionId) {
  const tz = booking.timezone || "Europe/Madrid";
  const start = localParts(booking.starts_at, tz);
  const end = localParts(booking.ends_at, tz);
  const paid = booking.amount_paid_cents;
  return {
    status,
    reference: booking.reference,
    packageId: booking.package_id,
    packageName: booking.package_name,
    date: start.date,
    startTime: start.time,
    endTime: end.time,
    timezone: tz,
    amountCents: Number(paid !== null && paid !== undefined ? paid : booking.price_cents),
    currency: String(booking.currency || "eur").toUpperCase(),
    testMode: sessionId.startsWith("cs_test_"),
  };
}

function createBookingStatusHandler({ getRepository = db.getRepository, getStripe = stripeLib.getStripe } = {}) {
  return async function bookingStatus(req, res) {
    if (!allowMethods(req, res, ["GET"])) return;

    const sessionId = getQuery(req).session_id;
    if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
      return sendError(res, 400, "INVALID_INPUT", "Invalid booking link.");
    }

    let repository, stripe;
    try {
      repository = getRepository();
      stripe = getStripe();
    } catch (error) {
      log("error", "booking_status_config_error", { message: error && error.message });
      return sendError(res, 500, "CONFIG_ERROR", "Booking status is temporarily unavailable.");
    }

    let booking;
    try {
      booking = await repository.findBookingBySession(sessionId);
    } catch (error) {
      log("error", "booking_status_db_failed", { message: error && error.message });
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Booking status is temporarily unavailable. Please try again.");
    }
    if (!booking) {
      return sendError(res, 404, "NOT_FOUND", "No booking found for this link.");
    }

    const status = FINAL[booking.status] || (await pendingStatus(stripe, booking, sessionId));
    return sendJson(res, 200, publicView(booking, status, sessionId));
  };
}

module.exports = createBookingStatusHandler();
module.exports.createBookingStatusHandler = createBookingStatusHandler;
module.exports.SESSION_ID_RE = SESSION_ID_RE;
