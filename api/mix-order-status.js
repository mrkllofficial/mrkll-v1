"use strict";

// GET /api/mix-order-status?session_id=cs_...
//
// Used by order-success.html after Stripe Checkout. Only the webhook can
// mark an order paid; this endpoint reads. When the order IS paid it also
// returns the private upload link (the Checkout session id is a long random
// value only the paying browser receives from Stripe).
//
// 200 { status, reference, serviceName, trackTitle, netCents, vatCents, totalCents, currency, uploadUrl?, testMode }
//     status: paid | processing (Stripe says paid, webhook not processed yet)
//             | awaiting_payment | review | expired | refunded
// 400 INVALID_INPUT  404 NOT_FOUND  500 CONFIG_ERROR  503

const { sendJson, sendError, allowMethods, getQuery, log } = require("./_lib/http");
const { getSiteConfig } = require("./_lib/config");
const db = require("./_lib/db");
const stripeLib = require("./_lib/stripe");
const orders = require("./_lib/orders");

const SESSION_ID_RE = /^cs_(test|live)_[A-Za-z0-9_]{8,250}$/;

function createMixOrderStatusHandler({
  getRepository = db.getRepository,
  getStripe = stripeLib.getStripe,
  getSite = getSiteConfig,
  getSecret = orders.getLinkSecret,
  now = () => Date.now(),
} = {}) {
  return async function mixOrderStatus(req, res) {
    if (!allowMethods(req, res, ["GET"])) return;
    const sessionId = String(getQuery(req).session_id || "");
    if (!SESSION_ID_RE.test(sessionId)) return sendError(res, 400, "INVALID_INPUT", "Invalid session.");

    let repository, site;
    try {
      repository = getRepository();
      site = getSite();
    } catch (error) {
      log("error", "order_status_config_error", { message: error && error.message });
      return sendError(res, 500, "CONFIG_ERROR", "Order status is temporarily unavailable.");
    }

    let order;
    try {
      order = await repository.mixFindBySession(sessionId);
    } catch (error) {
      log("error", "order_status_failed", { message: error && error.message });
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Order status is temporarily unavailable.");
    }
    if (!order) return sendError(res, 404, "NOT_FOUND", "Order not found.");

    const base = {
      reference: order.reference, serviceName: order.serviceName, trackTitle: order.trackTitle || "",
      netCents: order.netCents, vatCents: order.vatCents, totalCents: order.totalCents, currency: order.currency,
      testMode: sessionId.startsWith("cs_test_"),
    };
    const answer = (status, extra = {}) => sendJson(res, 200, { status, ...base, ...extra }, { "Cache-Control": "no-store" });

    if (order.status === "paid") {
      let uploadUrl = null;
      if (!orders.linkProblem(order, order.linkVersion, now())) {
        try {
          uploadUrl = orders.uploadUrl(site.siteUrl, orders.signUploadToken(order.id, order.linkVersion, getSecret()));
        } catch (error) {
          log("error", "order_link_unavailable", { message: error && error.message });
        }
      }
      return answer("paid", { uploadUrl });
    }
    if (order.status === "needs_review") return answer("review");
    if (order.status === "refunded") return answer("refunded");
    if (order.status === "expired" || order.status === "cancelled") return answer("expired");

    // pending_payment: Stripe may already have the payment while the
    // webhook has not arrived — say "processing", never "paid".
    try {
      const session = await getStripe().checkout.sessions.retrieve(sessionId);
      if (session && session.payment_status === "paid") return answer("processing");
      if (session && session.status === "expired") return answer("expired");
    } catch (error) {
      log("error", "order_status_stripe_failed", { message: error && error.message });
    }
    return answer("awaiting_payment");
  };
}

module.exports = createMixOrderStatusHandler();
module.exports.createMixOrderStatusHandler = createMixOrderStatusHandler;
