"use strict";

// /api/admin/orders — Mixing & Mastering orders for staff (session required).
//
//   GET                      -> { orders: [...] }   newest first
//   GET  ?id=<uuid>          -> { order, events, driveFolderUrl }
//   POST { action: "check_file", fileId, accept, note? }
//        { action: "set_status", id, status, deliveryUrl? }
//            files_received | in_production | completed (needs an https
//            delivery link; the customer is e-mailed) | awaiting_files
//        { action: "link", id, mode: "renew" | "revoke", days? }
//            renew returns a NEW upload link (older links stop working) and
//            e-mails it to the customer
//        -> { order, uploadUrl? }
//
// Production never starts by itself: the technician checks the files,
// then moves the order on. Every action is recorded with the staff name.

const { sendJson, sendError, allowMethods, getQuery, log } = require("../_lib/http");
const { readJsonBody, BodyError } = require("../_lib/body");
const { getSiteConfig, getEmailConfig } = require("../_lib/config");
const security = require("../_lib/security");
const auth = require("../_lib/admin-auth");
const db = require("../_lib/db");
const orders = require("../_lib/orders");
const { templates, longDate } = require("../_lib/emails");
const { deliverOnce } = require("../_lib/notify");
const { sendBrevoEmail } = require("../_lib/brevo");
const { slotLines } = require("../_lib/order-webhook");

const ERRORS = {
  ORDER_NOT_FOUND: [404, "Order not found."],
  ORDER_FILE_NOT_FOUND: [404, "File not found or not checkable."],
  ORDER_NOT_PAID: [409, "This order is not paid."],
  ORDER_FILES_LOCKED: [409, "Files can no longer be checked: production has started or the order is closed. Move it back to \"awaiting files\" first."],
  ORDER_BAD_TRANSITION: [409, "This step is not possible from the current status."],
  ORDER_FILES_NOT_CHECKED: [409, "Accept every required file before marking the files as received."],
  ORDER_DELIVERY_URL_REQUIRED: [400, "Enter the https delivery link before completing the order."],
  INVALID_ACTION: [400, "Unknown action."],
};
const STATUSES = new Set(["files_received", "in_production", "completed", "awaiting_files"]);

function orderError(res, error) {
  const known = ERRORS[error && error.message];
  if (known) {
    return sendError(res, known[0], error.message, known[1], error.detail ? { detail: String(error.detail) } : {});
  }
  // Migration 6 not applied yet: say so instead of a generic failure.
  if (error && (error.code === "42883" || error.code === "42P01" || error.code === "PGRST202")) {
    log("warn", "admin_orders_not_installed", { code: error.code });
    return sendError(res, 503, "ORDERS_NOT_INSTALLED", "Mixing & Mastering orders need database migration 6, which has not been applied yet.");
  }
  log("error", "admin_orders_failed", { message: error && error.message, code: error && error.code });
  return sendError(res, 503, "SERVICE_UNAVAILABLE", "Orders are temporarily unavailable. Nothing was changed.");
}

function createAdminOrdersHandler({
  env = process.env,
  getSite = () => getSiteConfig(env),
  getConfig = () => auth.getAdminConfig(env),
  getRepository = db.getRepository,
  getSecret = () => orders.getLinkSecret(env),
  getEmail = () => getEmailConfig(env),
  sendEmail = sendBrevoEmail,
  now = () => Date.now(),
} = {}) {
  return async function adminOrders(req, res) {
    if (!allowMethods(req, res, ["GET", "POST"])) return;
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.setHeader("Cache-Control", "no-store");

    let config, site;
    try {
      config = getConfig();
      site = getSite();
    } catch (error) {
      log("warn", "admin_not_configured", { message: error && error.message });
      return sendError(res, 503, "ADMIN_NOT_CONFIGURED", "The staff area is not enabled on this deployment.");
    }
    const session = auth.readSession(req, config, now());
    if (!session) return sendError(res, 401, "NOT_AUTHENTICATED", "Please sign in again.");

    let repository;
    try {
      repository = getRepository();
    } catch (error) {
      log("error", "admin_orders_config_error", { message: error && error.message });
      return sendError(res, 503, "SERVICE_UNAVAILABLE", "Orders are temporarily unavailable.");
    }

    if (req.method === "GET") {
      const id = getQuery(req).id;
      try {
        if (id === undefined) return sendJson(res, 200, { staff: session.name, orders: await repository.mixAdminList(200) });
        if (!security.isUuid(id)) return sendError(res, 400, "INVALID_INPUT", "Unknown order.");
        const order = await repository.mixGetOrder(id);
        if (!order) return sendError(res, 404, "ORDER_NOT_FOUND", ERRORS.ORDER_NOT_FOUND[1]);
        const events = await repository.mixAdminEvents(id);
        return sendJson(res, 200, {
          staff: session.name,
          order: { ...order, missingRequired: orders.missingRequired(order) },
          events,
          driveFolderUrl: order.driveFolderId ? `https://drive.google.com/drive/folders/${encodeURIComponent(order.driveFolderId)}` : null,
        });
      } catch (error) {
        return orderError(res, error);
      }
    }

    if (!auth.isSameSiteWrite(req, site.allowedOrigins)) return sendError(res, 403, "ORIGIN_NOT_ALLOWED", "Request not allowed.");
    let body;
    try {
      body = await readJsonBody(req, { maxBytes: 8 * 1024 });
    } catch (error) {
      if (error instanceof BodyError) return sendError(res, error.status, error.code, error.message);
      return sendError(res, 400, "INVALID_JSON", "Invalid JSON body.");
    }

    const emailCustomer = async (key, kind, message, order) => {
      try {
        const email = getEmail();
        const send = (m) => sendEmail({ apiKey: email.apiKey, sender: email.sender, ...m });
        return await deliverOnce({ repository, send, key, kind, message, to: { email: order.customerEmail, name: order.customerName }, replyTo: email.studio });
      } catch (error) {
        log("error", "admin_order_email_failed", { orderId: order.id, kind, message: error && error.message });
        return "failed";
      }
    };

    try {
      switch (body.action) {
        case "check_file": {
          if (!security.isUuid(body.fileId) || typeof body.accept !== "boolean") return sendError(res, 400, "INVALID_INPUT", "Unknown file.");
          const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) : "";
          if (!body.accept && note.length < 3) return sendError(res, 400, "INVALID_INPUT", "Say what is wrong with the file (the customer sees this note).");
          const order = await repository.mixAdminCheckFile(body.fileId, body.accept, note, session.name);
          let emailed = null;
          if (!body.accept) {
            const f = (order.files || []).find((x) => x.id === body.fileId) || {};
            let link = null;
            try {
              if (!orders.linkProblem(order, order.linkVersion, Date.now())) {
                link = orders.uploadUrl(site.siteUrl, orders.signUploadToken(order.id, order.linkVersion, getSecret()));
              }
            } catch (error) {
              log("error", "order_link_unavailable", { orderId: order.id, message: error && error.message });
            }
            emailed = await emailCustomer(`order:${order.id}:rejected:${body.fileId}`, "order_file_rejected_customer",
              templates.order_file_rejected_customer(order, { fileName: f.fileName || "file", slotLabel: orders.SLOT_LABELS[f.slot] || f.slot || "File", note, link }), order);
          }
          return sendJson(res, 200, { order: { ...order, missingRequired: orders.missingRequired(order) }, emailed });
        }
        case "set_status": {
          if (!security.isUuid(body.id) || !STATUSES.has(body.status)) return sendError(res, 400, "INVALID_INPUT", "Unknown order or status.");
          const url = typeof body.deliveryUrl === "string" ? body.deliveryUrl.trim() : null;
          const order = await repository.mixAdminSetStatus(body.id, body.status, url || null, session.name);
          let emailed = null;
          if (body.status === "completed") {
            emailed = await emailCustomer(`order:${order.id}:completed`, "order_completed_customer", templates.order_completed_customer(order), order);
          } else if (body.status === "in_production") {
            emailed = await emailCustomer(`order:${order.id}:production`, "order_production_customer", templates.order_production_customer(order), order);
          }
          return sendJson(res, 200, { order: { ...order, missingRequired: orders.missingRequired(order) }, emailed });
        }
        case "link": {
          if (!security.isUuid(body.id) || !["renew", "revoke"].includes(body.mode)) return sendError(res, 400, "INVALID_INPUT", "Unknown order or action.");
          const days = Number.isInteger(body.days) ? body.days : 30;
          const order = await repository.mixAdminLink(body.id, body.mode, days, session.name);
          if (body.mode === "revoke") return sendJson(res, 200, { order });
          const link = orders.uploadUrl(site.siteUrl, orders.signUploadToken(order.id, order.linkVersion, getSecret()));
          const emailed = await emailCustomer(`order:${order.id}:link:v${order.linkVersion}`, "order_paid_customer",
            templates.order_paid_customer(order, { link, slotLines: slotLines(order), expires: longDate(order.linkExpiresAt, "Europe/Madrid") }), order);
          return sendJson(res, 200, { order, uploadUrl: link, emailed });
        }
        default:
          return sendError(res, 400, "INVALID_INPUT", "Unknown action.");
      }
    } catch (error) {
      return orderError(res, error);
    }
  };
}

module.exports = createAdminOrdersHandler();
module.exports.createAdminOrdersHandler = createAdminOrdersHandler;
