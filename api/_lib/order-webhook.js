"use strict";

// Stripe webhook events of Mixing & Mastering orders (Checkout sessions
// tagged metadata.kind = "mix_order"). Called by api/stripe-webhook.js,
// which has already verified the signature, the mode and the site tag.
//
//   checkout.session.completed / async_payment_succeeded (payment_status paid)
//       -> order paid (exact amount, else needs_review), then e-mails, each
//          sent at most once: customer (confirmation + private upload link)
//          and studio (new order) — or a studio alert for needs_review.
//   checkout.session.expired / async_payment_failed -> unpaid order closed.
// Retryable failures throw: the webhook answers 500 and Stripe retries.

const { templates, longDate } = require("./emails");
const { deliverOnce } = require("./notify");
const orders = require("./orders");
const { isUuid } = require("./security");

const LINK_DAYS = 60;
const TIME_ZONE = "Europe/Madrid";

function isMixOrderSession(object) {
  return Boolean(object && object.object !== "charge" && object.metadata && object.metadata.kind === "mix_order");
}

function slotLines(order) {
  return (order.slots || []).map((s) => `• ${orders.SLOT_LABELS[s.slot] || s.slot}${s.required ? " (required)" : " (optional)"}`);
}

async function sendPaidEmails(ctx, order) {
  const { repository, send, email, getLinkSecret, siteUrl } = ctx;
  const token = orders.signUploadToken(order.id, order.linkVersion, getLinkSecret());
  const link = orders.uploadUrl(siteUrl, token);
  await deliverOnce({
    repository, send, key: `order:${order.id}:paid_customer`, kind: "order_paid_customer",
    message: templates.order_paid_customer(order, { link, slotLines: slotLines(order), expires: longDate(order.linkExpiresAt, TIME_ZONE) }),
    to: { email: order.customerEmail, name: order.customerName }, replyTo: email.studio,
  });
  await deliverOnce({
    repository, send, key: `order:${order.id}:paid_studio`, kind: "order_paid_studio",
    message: templates.order_paid_studio(order), to: email.studio,
    replyTo: { email: order.customerEmail, name: order.customerName },
  });
}

async function handleMixOrderEvent(ctx, event, session) {
  const orderId = session.metadata && session.metadata.order_id;
  if (!isUuid(orderId)) return "order_ignored_no_id";

  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      if (session.payment_status !== "paid") return "order_awaiting_payment";
      const r = await ctx.repository.mixMarkPaid(orderId, session.id, session.payment_intent && (session.payment_intent.id || session.payment_intent),
        Number(session.amount_total), String(session.currency || ""), LINK_DAYS);
      const order = r.order;
      if (order.status === "paid") {
        await sendPaidEmails(ctx, order);
        return r.changed ? "order_paid" : "order_already_paid";
      }
      if (order.status === "needs_review") {
        await deliverOnce({
          repository: ctx.repository, send: ctx.send, key: `order:${order.id}:review_studio`, kind: "order_review_studio",
          message: templates.order_review_studio(order), to: ctx.email.studio,
        });
        return "order_needs_review";
      }
      return `order_${order.status}`;
    }
    case "checkout.session.expired":
      return (await ctx.repository.mixRelease(session.id, "expired")) ? "order_expired" : "order_nothing_to_release";
    case "checkout.session.async_payment_failed":
      return (await ctx.repository.mixRelease(session.id, "cancelled")) ? "order_cancelled" : "order_nothing_to_release";
    default:
      return "order_ignored";
  }
}

module.exports = { handleMixOrderEvent, isMixOrderSession, sendPaidEmails, slotLines, LINK_DAYS };
