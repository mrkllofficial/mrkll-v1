/* MRKLL — Mixing & Mastering order status after Stripe Checkout.
   Reads ?session_id= and asks GET /api/mix-orders?op=status. Only the server
   (after the verified Stripe webhook) can report "paid"; then the page
   opens the private upload page. */
(function () {
  "use strict";

  var SESSION_RE = /^cs_(test|live)_[A-Za-z0-9_]{8,250}$/;
  var POLL_DELAYS_MS = [1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 12000]; // ≈ 54 s
  var $ = function (id) { return document.getElementById(id); };
  var euros = window.MrkllOrders ? window.MrkllOrders.euros : function (c) { return "€" + (c / 100).toFixed(2); };

  var STATES = {
    checking: ["wait", "Checking your payment", ["ONE", "MOMENT."], "We are waiting for Stripe to confirm your payment. This usually takes a few seconds."],
    processing: ["wait", "Payment received, activating", ["ALMOST", "THERE."], "Stripe has your payment; we are activating your order. This page updates by itself."],
    paid: ["ok", "Payment confirmed", ["ORDER", "CONFIRMED."], "Thank you! Your order is active. Opening your private upload page…"],
    paid_nolink: ["ok", "Payment confirmed", ["ORDER", "CONFIRMED."], "Thank you! Your order is active. Your private upload link is on its way to your e-mail."],
    awaiting_payment: ["wait", "Payment not confirmed yet", ["NOT", "CONFIRMED YET."], "We have not received a confirmation of the payment yet. If you completed it, check again in a minute — nothing is lost."],
    review: ["wait", "Payment being checked", ["WE ARE", "CHECKING."], "We received a payment that needs a manual check. We will contact you by e-mail shortly."],
    expired: ["error", "Not paid", ["ORDER", "NOT PAID."], "This checkout expired or was cancelled, so nothing was charged. You can order again whenever you like."],
    refunded: ["error", "Refunded", ["ORDER", "REFUNDED."], "This order has been refunded."],
    error: ["error", "Status unavailable", ["STATUS", "UNAVAILABLE."], "We could not check your order right now. Your payment is safe; try again in a moment or contact us."],
    invalid: ["error", "Link not valid", ["LINK", "NOT VALID."], "This page needs the link Stripe sends you back to. Check your e-mail for the upload link, or contact us."],
  };

  function show(key) {
    var s = STATES[key];
    $("statusPill").setAttribute("data-tone", s[0]);
    $("statusLabel").textContent = s[1];
    var t = $("statusTitle");
    t.textContent = "";
    t.appendChild(document.createTextNode(s[2][0]));
    t.appendChild(document.createElement("br"));
    var span = document.createElement("span");
    span.textContent = s[2][1];
    t.appendChild(span);
    $("statusText").textContent = s[3];
  }

  function details(j) {
    $("reference").textContent = j.reference || "—";
    $("service").textContent = j.serviceName || "—";
    $("track").textContent = j.trackTitle || "—";
    $("vat").textContent = typeof j.vatCents === "number" ? euros(j.vatCents) : "—";
    $("total").textContent = typeof j.totalCents === "number" ? euros(j.totalCents) : "—";
    $("testBadge").hidden = !j.testMode;
    $("orderDetails").hidden = false;
  }

  var sessionId = new URLSearchParams(window.location.search).get("session_id") || "";
  if (!SESSION_RE.test(sessionId)) { show("invalid"); return; }

  var attempt = 0;
  function poll() {
    fetch("/api/mix-orders?op=status&session_id=" + encodeURIComponent(sessionId), { cache: "no-store", headers: { Accept: "application/json" } })
      .then(function (r) { return r.json().catch(function () { return null; }).then(function (j) { return { status: r.status, json: j }; }); })
      .then(function (r) {
        var j = r.json;
        if (r.status !== 200 || !j) {
          if (r.status === 404 && attempt < POLL_DELAYS_MS.length) return later("checking");
          return stop("error");
        }
        details(j);
        if (j.status === "paid") {
          if (j.uploadUrl) {
            show("paid");
            $("uploadBtn").href = j.uploadUrl;
            $("uploadBtn").hidden = false;
            // Replace: the upload page must not be "back" from Stripe.
            setTimeout(function () { window.location.replace(j.uploadUrl); }, 1800);
          } else {
            show("paid_nolink");
          }
          return;
        }
        if (j.status === "processing" || j.status === "awaiting_payment") return later(j.status);
        return stop(STATES[j.status] ? j.status : "error");
      }, function () { stop("error"); });
  }
  function later(key) {
    show(key);
    if (attempt >= POLL_DELAYS_MS.length) return stop(key === "processing" ? "processing" : "awaiting_payment");
    setTimeout(poll, POLL_DELAYS_MS[attempt++]);
  }
  function stop(key) {
    show(key);
    $("retryBtn").hidden = false;
  }
  $("retryBtn").addEventListener("click", function () {
    $("retryBtn").hidden = true;
    attempt = 0;
    show("checking");
    poll();
  });
  show("checking");
  poll();
})();
