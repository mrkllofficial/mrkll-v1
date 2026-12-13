"use strict";

// Public API of the Mixing & Mastering orders, as ONE Vercel Function (a
// deployment on the Hobby plan may hold at most 12 functions):
//
//   POST /api/mix-orders?op=create                 order + Stripe Checkout (off unless
//                                                  ONLINE_PAYMENTS=enabled: 403)
//   GET  /api/mix-orders?op=status&session_id=…    state after the payment
//   POST /api/mix-orders?op=upload                 private upload portal
//
// Each operation keeps its own handler in api/_lib (not deployed as a
// separate function); this file only picks one.

const { sendError, getQuery } = require("./_lib/http");

function createMixOrdersRouter(handlers) {
  return async function mixOrdersHandler(req, res) {
    const op = String(getQuery(req).op || "");
    const handler = Object.prototype.hasOwnProperty.call(handlers, op) ? handlers[op] : null;
    if (!handler) return sendError(res, 404, "NOT_FOUND", "Not found.");
    return handler(req, res);
  };
}

module.exports = createMixOrdersRouter({
  create: require("./_lib/mix-order-create"),
  status: require("./_lib/mix-order-status"),
  upload: require("./_lib/mix-order-upload"),
});
module.exports.createMixOrdersRouter = createMixOrdersRouter;
