"use strict";

// Online payments are switched OFF for the public site: bookings and orders
// are requested on WhatsApp and confirmed by MRKLL staff (js/whatsapp.js).
//
// The Stripe integration (checkout sessions, webhook, holds, orders, upload
// portal) stays in place, unchanged and testable, but the two routes that
// START a payment refuse every request unless the deployment explicitly sets
//
//   ONLINE_PAYMENTS=enabled
//
// Nothing else turns it on: a missing, empty or different value keeps it off.
// The refusal happens before any configuration, database or Stripe call, so
// no hold, order or Stripe session can be created while it is off.

const { sendError } = require("./http");
// The WhatsApp Business number has one source: js/whatsapp.js.
const { DISPLAY_NUMBER } = require("../../js/whatsapp.js");

function onlinePaymentsEnabled(env = process.env) {
  return String((env && env.ONLINE_PAYMENTS) || "").trim().toLowerCase() === "enabled";
}

// Returns true (and answers 403) when online payments are off.
function refuseWhenPaymentsOff(res, isOpen) {
  if (isOpen()) return false;
  sendError(res, 403, "ONLINE_PAYMENTS_DISABLED",
    `Online payment is not available. Please request your booking on WhatsApp: ${DISPLAY_NUMBER}.`);
  return true;
}

module.exports = { onlinePaymentsEnabled, refuseWhenPaymentsOff };
