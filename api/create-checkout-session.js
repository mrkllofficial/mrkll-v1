"use strict";

// POST /api/create-checkout-session
// Body: { "packageId": "pro", "date": "2026-12-03", "startTime": "10:00" }
//
// 1. validates the request (JSON only, same-origin browsers only);
// 2. holds the slot in the database (35 min) — the database guarantees
//    that no overlapping booking can exist;
// 3. creates a Stripe Checkout Session (30 min) with the price read from
//    the database, never from the browser;
// 4. links the session to the hold and returns the Checkout URL.
//
// 200 { url, bookingId, releaseToken, reference, holdExpiresAt }
//     releaseToken lets this browser release its own hold (POST /api/release-hold).
// 400 INVALID_INPUT | INVALID_JSON  403 ORIGIN_NOT_ALLOWED  404 PACKAGE_NOT_FOUND
// 405 METHOD_NOT_ALLOWED  409 SLOT_UNAVAILABLE | SLOT_NOT_BOOKABLE  413  415
// 429 TOO_MANY_HOLDS  500 CONFIG_ERROR  502 PAYMENT_PROVIDER_ERROR  503 SERVICE_UNAVAILABLE
// 403 ONLINE_PAYMENTS_DISABLED  online payments are off (the default: the public
//     site takes booking requests on WhatsApp). On only with ONLINE_PAYMENTS=enabled;
//     nothing is held and Stripe is not called. See api/_lib/payments-gate.js.
// 503 PRICE_CONFIG_MISMATCH  the database price differs from api/_lib/catalog.js:
//     no payment is started and the hold is released.

const { sendJson, sendError, allowMethods, log } = require("./_lib/http");
const { readJsonBody, BodyError } = require("./_lib/body");
const { parsePackageId, parseIsoDate, parseTime } = require("./_lib/validate");
const { mapDbError } = require("./_lib/errors");
const { getSiteConfig, getIpSalt } = require("./_lib/config");
const security = require("./_lib/security");
const db = require("./_lib/db");
const stripeLib = require("./_lib/stripe");
const { previewDetail } = require("./_lib/diagnostics");
const { onlinePaymentsEnabled, refuseWhenPaymentsOff } = require("./_lib/payments-gate");
const catalog = require("./_lib/catalog");

const CHECKOUT_MINUTES = 30; // Stripe minimum; the hold lasts 35 minutes
const EXPIRY_MARGIN_SECONDS = 60; // Stripe needs >= 30 min at reception time
const HOLD_SAFETY_SECONDS = 120; // checkout must end at least 2 min before the hold

// Built from parts so the text is identical on every Node/ICU version.
function dateParts(instant, timeZone) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone, weekday: "long", day: "numeric", month: "long", year: "numeric",
  }).formatToParts(instant);
  const get = (type) => parts.find((p) => p.type === type).value;
  return { weekday: get("weekday"), day: get("day"), month: get("month"), year: get("year") };
}

function formatStudioDate(instant, timeZone) {
  const p = dateParts(instant, timeZone);
  return `${p.weekday} ${p.day} ${p.month} ${p.year}`; // "Thursday 3 December 2026"
}

function formatShortDate(instant, timeZone) {
  const p = dateParts(instant, timeZone);
  return `${p.day} ${p.month} ${p.year}`; // "3 December 2026"
}

function formatStudioTime(instant, timeZone) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(instant);
}

// Builds the Stripe Checkout parameters from the database hold.
function buildCheckoutSessionParams({ hold, siteUrl, nowMs }) {
  const timeZone = hold.timezone || "Europe/Madrid";
  const startsAt = new Date(hold.starts_at);
  const endsAt = new Date(hold.ends_at);
  const holdExpiresSec = Math.floor(new Date(hold.hold_expires_at).getTime() / 1000);
  const expiresAt = Math.floor(nowMs / 1000) + CHECKOUT_MINUTES * 60 + EXPIRY_MARGIN_SECONDS;

  if (expiresAt > holdExpiresSec - HOLD_SAFETY_SECONDS) {
    throw new Error("Checkout would outlive the slot hold");
  }

  const dateLabel = formatStudioDate(startsAt, timeZone);
  const startLabel = formatStudioTime(startsAt, timeZone);
  const endLabel = formatStudioTime(endsAt, timeZone);
  const shortDate = formatShortDate(startsAt, timeZone);
  // The amount charged is the database amount (VAT included), checked
  // against the catalogue by the handler; the VAT it contains is recorded.
  const grossCents = Number(hold.price_cents);
  const taxBps = catalog.RECORDING[hold.package_id] ? catalog.RECORDING[hold.package_id].tax.bps : catalog.TAX.ES_IVA_GENERAL.bps;
  const split = catalog.splitGross(grossCents, taxBps);
  const vatText = `incl. ${taxBps / 100}% VAT ${catalog.euros(split.taxCents)}`;

  return {
    mode: "payment",
    // Card (with Apple Pay / Google Pay wallets) only: instant, compatible
    // with a 30-min hold, and enabled on every Stripe account. "link" was
    // removed: Stripe refuses the whole session when Link is not activated.
    payment_method_types: ["card"],
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: String(hold.currency).toLowerCase(),
          unit_amount: Number(hold.price_cents),
          product_data: {
            name: `MRKLL ${hold.package_name}`,
            description: `${dateLabel} · ${startLabel}–${endLabel} (Barcelona time) · ${vatText} · Ref. ${hold.reference}`,
          },
        },
      },
    ],
    expires_at: expiresAt,
    client_reference_id: hold.booking_id,
    phone_number_collection: { enabled: true },
    billing_address_collection: "auto",
    locale: "auto",
    metadata: {
      booking_id: hold.booking_id,
      reference: hold.reference,
      package_id: hold.package_id,
      starts_at: new Date(hold.starts_at).toISOString(),
      // Which site created the session: the webhook of another environment
      // sharing this Stripe account ignores it (no stray e-mails).
      site: new URL(siteUrl).host,
      // Read by the current e-mail webhook (kept for compatibility).
      packageType: hold.package_id,
      date: shortDate,
      time: startLabel,
      // Price breakdown (integer cents): gross = net + tax.
      amount_gross_cents: String(split.grossCents),
      amount_net_cents: String(split.netCents),
      amount_tax_cents: String(split.taxCents),
      tax_rate_bps: String(split.taxBps),
    },
    payment_intent_data: {
      description: `MRKLL ${hold.package_name} — ${hold.reference}`,
      metadata: { booking_id: hold.booking_id, reference: hold.reference, site: new URL(siteUrl).host },
    },
    success_url: `${siteUrl}/booking-success.html?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${siteUrl}/checkout.html?package=${encodeURIComponent(hold.package_id)}&cancelled=1`,
  };
}

function createCheckoutHandler({
  // Online payments: off on the public site unless ONLINE_PAYMENTS=enabled
  // (see api/_lib/payments-gate.js). Tests of the Stripe internals pass () => true.
  paymentsOpen = () => true,
  getRepository = db.getRepository,
  getStripe = stripeLib.getStripe,
  getSite = getSiteConfig,
  getSalt = getIpSalt,
  now = () => Date.now(),
  env = process.env,
} = {}) {
  return async function createCheckoutSession(req, res) {
    if (!allowMethods(req, res, ["POST"])) return;
    if (refuseWhenPaymentsOff(res, paymentsOpen)) return;

    let site, salt, repository, stripe;
    try {
      site = getSite();
      salt = getSalt();
      repository = getRepository();
      stripe = getStripe();
    } catch (error) {
      log("error", "checkout_config_error", { message: error && error.message });
      return sendError(res, 500, "CONFIG_ERROR", "Booking is temporarily unavailable.",
        previewDetail({ reason: "configuration", detail: error && error.name === "ConfigError" ? error.message : undefined }, env));
    }

    if (!security.isAllowedOrigin(req, site.allowedOrigins)) {
      return sendError(res, 403, "ORIGIN_NOT_ALLOWED", "Request not allowed.",
        previewDetail({ reason: "origin_not_allowed", hint: "SITE_URL host differs from this deployment" }, env));
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      if (error instanceof BodyError) return sendError(res, error.status, error.code, error.message);
      return sendError(res, 400, "INVALID_JSON", "Invalid JSON body.");
    }

    // "packageType" is the field name used by the current checkout page.
    const packageId = parsePackageId(body.packageId !== undefined ? body.packageId : body.packageType);
    const date = parseIsoDate(body.date);
    const startTime = parseTime(body.startTime);
    if (!packageId || !date || !startTime) {
      return sendError(res, 400, "INVALID_INPUT", "Please choose a package, a date and a time.");
    }

    const releaseToken = security.generateReleaseToken();
    const releaseTokenHash = security.hashToken(releaseToken);
    const ipHash = security.hashIp(security.getClientIp(req), salt);

    // 1. Hold the slot.
    let hold;
    try {
      hold = await repository.createHold({ packageId, date, startTime, ipHash, releaseTokenHash });
    } catch (error) {
      const known = mapDbError(error);
      if (known) return sendError(res, known.status, known.code, known.message);
      log("error", "checkout_hold_failed", { message: error && error.message, code: error && error.code, packageId, date, startTime });
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Booking is temporarily unavailable. Please try again.");
    }

    const releaseQuietly = async (why) => {
      try {
        await repository.releaseHold(hold.booking_id, "cancelled", { releaseTokenHash });
      } catch (error) {
        // The hold expires by itself after 35 minutes anyway.
        log("error", "checkout_release_failed", { why, bookingId: hold.booking_id, message: error && error.message });
      }
    };

    // 1b. Never charge an amount the site does not show.
    const mismatch = catalog.recordingMismatch({
      id: hold.package_id,
      price_cents: hold.price_cents,
      currency: hold.currency,
      duration_minutes: hold.starts_at && hold.ends_at
        ? Math.round((new Date(hold.ends_at) - new Date(hold.starts_at)) / 60000) : undefined,
    });
    if (mismatch) {
      log("error", "checkout_price_mismatch", { bookingId: hold.booking_id, packageId: hold.package_id, reason: mismatch });
      await releaseQuietly("price_mismatch");
      return sendError(res, 503, "PRICE_CONFIG_MISMATCH", "Online booking is not available right now.",
        previewDetail({ reason: "price_config_mismatch", detail: `Package ${hold.package_id}: ${mismatch.replace(/_/g, " ")} (apply migrations 20261220000000_vat_inclusive_89.sql, 20261221000000_final_catalogue.sql and 20261222000000_recording_progressive_prices.sql)` }, env));
    }

    // 2. Create the Stripe Checkout Session.
    let session;
    try {
      const params = buildCheckoutSessionParams({ hold, siteUrl: site.siteUrl, nowMs: now() });
      session = await stripe.checkout.sessions.create(params, { idempotencyKey: `checkout-${hold.booking_id}` });
    } catch (error) {
      log("error", "checkout_stripe_failed", {
        bookingId: hold.booking_id, type: error && error.type, code: error && error.code, message: error && error.message,
      });
      await releaseQuietly("stripe_failed");
      return sendError(res, 502, "PAYMENT_PROVIDER_ERROR", "The payment service is not available right now. Please try again.",
        previewDetail({ reason: "stripe_" + String((error && (error.code || error.type)) || "error").replace(/[^a-z_]/gi, "").toLowerCase(),
          providerStatus: error && error.statusCode, detail: error && error.param ? `param ${String(error.param).slice(0, 80)}` : undefined }, env));
    }

    // 3. Link the session to the hold.
    let attached = false;
    try {
      attached = await repository.attachCheckoutSession(hold.booking_id, session.id);
    } catch (error) {
      log("error", "checkout_attach_failed", { bookingId: hold.booking_id, message: error && error.message });
    }
    if (!attached) {
      try {
        await stripe.checkout.sessions.expire(session.id);
      } catch (error) {
        log("error", "checkout_expire_failed", { bookingId: hold.booking_id, message: error && error.message });
      }
      await releaseQuietly("attach_failed");
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Booking is temporarily unavailable. Please try again.");
    }

    log("info", "checkout_created", { bookingId: hold.booking_id, reference: hold.reference, packageId });
    return sendJson(res, 200, {
      url: session.url,
      bookingId: hold.booking_id,
      releaseToken,
      reference: hold.reference,
      holdExpiresAt: new Date(hold.hold_expires_at).toISOString(),
    });
  };
}

module.exports = createCheckoutHandler({ paymentsOpen: () => onlinePaymentsEnabled(process.env) });
module.exports.createCheckoutHandler = createCheckoutHandler;
module.exports.buildCheckoutSessionParams = buildCheckoutSessionParams;
