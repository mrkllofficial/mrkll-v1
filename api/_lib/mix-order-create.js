"use strict";

const crypto = require("crypto");

// POST /api/mix-orders?op=create — buy one Mixing & Mastering service.
// Body: { serviceId, name, email, phone?, trackTitle?, artistName?, terms: true, website (honeypot), elapsedMs }
//
// 1. validates the customer data;
// 2. creates an UNPAID order in the database with the current price
//    (VAT-exclusive price + 21 % VAT = total, all from the database);
// 3. creates a Stripe Checkout Session for exactly that total (two lines:
//    the service, and the VAT), tagged kind=mix_order;
// 4. returns { url } — the browser goes to Stripe.
// The order becomes paid ONLY when the Stripe webhook confirms the payment
// (api/stripe-webhook.js); the success page never decides it.
//
// 200 { url, reference }  400 INVALID_INPUT { fields }  403  405  413  415
// 429 RATE_LIMITED  500 CONFIG_ERROR  502 PAYMENT_PROVIDER_ERROR  503

const { sendJson, sendError, allowMethods, log } = require("./http");
const { readJsonBody, BodyError } = require("./body");
const { getSiteConfig, getIpSalt, EMAIL_RE } = require("./config");
const security = require("./security");
const db = require("./db");
const stripeLib = require("./stripe");
const { onlinePaymentsEnabled, refuseWhenPaymentsOff } = require("./payments-gate");
const { previewDetail } = require("./diagnostics");
const { SERVICES } = require("./orders");

const CHECKOUT_MINUTES = 60;
const MIN_FILL_MS = 1500;

const str = (v) => (typeof v === "string" ? v.trim() : "");
const singleLine = (v) => !/[\u0000-\u001f\u007f]/.test(v);

// Postgres / PostgREST codes for "function or table does not exist".
const NOT_INSTALLED_CODES = new Set(["42883", "42P01", "PGRST202", "PGRST205"]);

function validateOrder(body) {
  const data = {
    serviceId: str(body.serviceId),
    name: str(body.name).replace(/\s+/g, " "),
    email: str(body.email).toLowerCase(),
    phone: str(body.phone),
    trackTitle: str(body.trackTitle).replace(/\s+/g, " "),
    artistName: str(body.artistName).replace(/\s+/g, " "),
  };
  const fields = [];
  if (!Object.prototype.hasOwnProperty.call(SERVICES, data.serviceId)) fields.push("serviceId");
  if (data.name.length < 2 || data.name.length > 100 || !singleLine(data.name)) fields.push("name");
  if (data.email.length > 254 || !EMAIL_RE.test(data.email)) fields.push("email");
  if (data.phone && !/^[+()0-9 .-]{6,30}$/.test(data.phone)) fields.push("phone");
  if (data.trackTitle.length > 120 || !singleLine(data.trackTitle)) fields.push("trackTitle");
  if (data.artistName.length > 100 || !singleLine(data.artistName) || /[<>]/.test(data.artistName)) fields.push("artistName");
  if (body.terms !== true) fields.push("terms");
  return fields.length ? { fields } : { data };
}

function buildOrderSessionParams({ order, siteUrl, nowMs }) {
  const site = new URL(siteUrl).host;
  const metadata = { kind: "mix_order", order_id: order.id, reference: order.reference, service_id: order.serviceId, site };
  return {
    mode: "payment",
    payment_method_types: ["card"],
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: order.currency,
          unit_amount: order.netCents,
          product_data: {
            name: `MRKLL ${order.serviceName}`,
            description: `One track${order.trackTitle ? ` — ${order.trackTitle}` : ""} · Ref. ${order.reference} · price excl. VAT`,
          },
        },
      },
      {
        quantity: 1,
        price_data: {
          currency: order.currency,
          unit_amount: order.vatCents,
          product_data: { name: `VAT (IVA) ${order.vatBps / 100} %` },
        },
      },
    ],
    customer_email: order.customerEmail,
    client_reference_id: order.id,
    billing_address_collection: "auto",
    locale: "auto",
    expires_at: Math.floor(nowMs / 1000) + CHECKOUT_MINUTES * 60,
    metadata,
    payment_intent_data: { description: `MRKLL ${order.serviceName} — ${order.reference}`, metadata },
    success_url: `${siteUrl}/order-success.html?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${siteUrl}/order.html?service=${encodeURIComponent(order.serviceId)}&cancelled=1`,
  };
}

const KNOWN_DB_ERRORS = {
  ORDER_SERVICE_NOT_FOUND: [400, "INVALID_INPUT", "This service is not available."],
  ORDER_RATE_LIMITED: [429, "RATE_LIMITED", "Too many orders from this connection. Please try again later or e-mail us."],
};

function createMixOrderHandler({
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
  return async function createMixOrder(req, res) {
    if (!allowMethods(req, res, ["POST"])) return;
    if (refuseWhenPaymentsOff(res, paymentsOpen)) return;

    let site, salt, repository, stripe;
    try {
      site = getSite();
      salt = getSalt();
      repository = getRepository();
      stripe = getStripe();
    } catch (error) {
      log("error", "order_config_error", { message: error && error.message });
      return sendError(res, 500, "CONFIG_ERROR", "Ordering is temporarily unavailable. Please e-mail us.",
        previewDetail({ reason: "configuration", detail: error && error.name === "ConfigError" ? error.message : undefined }, env));
    }

    if (!security.isAllowedOrigin(req, site.allowedOrigins)) {
      return sendError(res, 403, "ORIGIN_NOT_ALLOWED", "Request not allowed.",
        previewDetail({ reason: "origin_not_allowed", hint: "SITE_URL host differs from this deployment" }, env));
    }

    let body;
    try {
      body = await readJsonBody(req, { maxBytes: 8 * 1024 });
    } catch (error) {
      if (error instanceof BodyError) return sendError(res, error.status, error.code, error.message);
      return sendError(res, 400, "INVALID_JSON", "Invalid JSON body.");
    }

    if (str(body.website) !== "" || !(Number(body.elapsedMs) >= MIN_FILL_MS)) {
      log("info", "order_dropped", { reason: str(body.website) ? "honeypot" : "too_fast" });
      return sendError(res, 400, "INVALID_INPUT", "Please check the form and try again.", { fields: [] });
    }

    const result = validateOrder(body);
    if (result.fields) return sendError(res, 400, "INVALID_INPUT", "Please check the highlighted fields.", { fields: result.fields });
    const d = result.data;

    let order;
    try {
      // Fail closed before anything is created or charged: the private link
      // sent after payment needs migration 7 (a read-only probe; with only
      // migration 6 installed it fails with "function does not exist").
      await repository.mixLifecycle(crypto.randomUUID());
      order = await repository.mixCreateOrder(d.serviceId, d.name, d.email, d.phone, d.trackTitle,
        security.hashIp(security.getClientIp(req), salt));
      if (d.artistName) await repository.mixSetDetails(order.id, d.artistName, null);
    } catch (error) {
      const known = KNOWN_DB_ERRORS[error && error.message];
      if (known) return sendError(res, known[0], known[1], known[2]);
      log("error", "order_create_failed", { message: error && error.message, code: error && error.code });
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Ordering is temporarily unavailable. Please try again.",
        previewDetail(NOT_INSTALLED_CODES.has(error && error.code)
          ? { reason: "orders_not_installed", hint: "Database migrations 6 and 7 (Mixing & Mastering orders and portal) have not been applied", detail: `code ${error.code}` }
          : { reason: "database", detail: error && error.code ? `code ${error.code}` : undefined }, env));
    }

    let session;
    try {
      session = await stripe.checkout.sessions.create(buildOrderSessionParams({ order, siteUrl: site.siteUrl, nowMs: now() }),
        { idempotencyKey: `mix-order-${order.id}` });
    } catch (error) {
      log("error", "order_stripe_failed", { orderId: order.id, type: error && error.type, code: error && error.code, message: error && error.message });
      return sendError(res, 502, "PAYMENT_PROVIDER_ERROR", "The payment service is not available right now. Please try again.",
        previewDetail({ reason: "stripe_" + String((error && (error.code || error.type)) || "error").replace(/[^a-z_]/gi, "").toLowerCase(),
          providerStatus: error && error.statusCode, detail: error && error.param ? `param ${String(error.param).slice(0, 80)}` : undefined }, env));
    }

    try {
      const attached = await repository.mixAttachSession(order.id, session.id);
      if (!attached) throw new Error("not attached");
    } catch (error) {
      log("error", "order_attach_failed", { orderId: order.id, message: error && error.message });
      try {
        await stripe.checkout.sessions.expire(session.id);
      } catch (e) {
        log("error", "order_expire_failed", { orderId: order.id, message: e && e.message });
      }
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Ordering is temporarily unavailable. Please try again.");
    }

    log("info", "order_checkout_created", { orderId: order.id, reference: order.reference, serviceId: d.serviceId });
    return sendJson(res, 200, { url: session.url, reference: order.reference });
  };
}

module.exports = createMixOrderHandler({ paymentsOpen: () => onlinePaymentsEnabled(process.env) });
module.exports.createMixOrderHandler = createMixOrderHandler;
module.exports.buildOrderSessionParams = buildOrderSessionParams;
module.exports.validateOrder = validateOrder;
