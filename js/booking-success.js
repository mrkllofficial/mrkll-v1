/* MRKLL — booking confirmation page.
   Reads ?session_id= (added by Stripe to the success URL) and asks
   GET /api/booking-status what happened. The page never says "confirmed"
   on its own: only the server (after the Stripe webhook) can. */
(function () {
  "use strict";

  var core = window.MRKLLBookingCore;
  var SESSION_RE = /^cs_(test|live)_[A-Za-z0-9_]{8,250}$/;
  var POLL_DELAYS_MS = [1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 12000]; // ≈ 54 s
  var HOLD_KEY = "mrkll.bookingHold";

  var el = {
    pill: document.getElementById("statusPill"),
    label: document.getElementById("statusLabel"),
    nextTitle: document.getElementById("nextTitle"),
    nextText: document.getElementById("nextText"),
    title: document.getElementById("statusTitle"),
    text: document.getElementById("statusText"),
    details: document.getElementById("bookingDetails"),
    reference: document.getElementById("reference"),
    service: document.getElementById("package"),
    date: document.getElementById("date"),
    time: document.getElementById("time"),
    total: document.getElementById("total"),
    testBadge: document.getElementById("testBadge"),
    retry: document.getElementById("retryBtn"),
    rebook: document.getElementById("rebookBtn"),
  };

  // A paid (or at least submitted) checkout must never be "released" later by
  // the checkout page: forget the hold this browser stored.
  try { window.sessionStorage.removeItem(HOLD_KEY); } catch (e) { /* private mode */ }

  var STATES = {
    checking: {
      tone: "wait", pill: "Checking your booking",
      title: ["ONE", "MOMENT."],
      text: "We are checking the status of your booking. This usually takes a few seconds.",
      details: false,
    },
    confirmed: {
      tone: "ok", pill: "Confirmed",
      title: ["YOU'RE", "BOOKED."],
      text: "Your session is confirmed and paid. A confirmation e-mail is on its way — keep your booking reference.",
      details: true,
    },
    processing: {
      tone: "wait", pill: "Confirming payment",
      title: ["ALMOST", "THERE."],
      text: "Your payment was received and we are confirming your session. This usually takes a few seconds — please keep this page open.",
      details: true,
    },
    awaiting_payment: {
      tone: "wait", pill: "Waiting for payment",
      title: ["PAYMENT", "PENDING."],
      text: "Your payment has not been completed yet. If you closed the payment page, you can choose your session again.",
      details: true, rebook: true,
    },
    review: {
      tone: "wait", pill: "Under review",
      title: ["WE'RE ON", "IT."],
      text: "Your payment was received, but your booking needs a quick manual check. We will contact you by e-mail shortly — no action needed.",
      details: true,
    },
    conflict: {
      tone: "bad", pill: "Needs attention",
      title: ["WE'LL BE", "IN TOUCH."],
      text: "Your payment was received, but the selected time is no longer available. We will contact you by e-mail to move your session or refund you in full.",
      details: true,
    },
    refunded: {
      tone: "bad", pill: "Refunded",
      title: ["BOOKING", "REFUNDED."],
      text: "This booking has been refunded. If you have questions, contact us and include your booking reference.",
      details: true, rebook: true,
    },
    expired: {
      tone: "bad", pill: "Not completed",
      title: ["SESSION", "EXPIRED."],
      text: "This checkout was not completed and nothing was charged. The time has been released — you can choose your session again.",
      details: false, rebook: true,
    },
    slow: {
      tone: "wait", pill: "Still confirming",
      title: ["ALMOST", "THERE."],
      text: "Confirmation is taking longer than usual. Your payment is safe: you will receive an e-mail as soon as your session is confirmed.",
      details: true, retry: true,
    },
    missing: {
      tone: "bad", pill: "Not found",
      title: ["NO BOOKING", "FOUND."],
      text: "We could not find a booking for this link. If you were charged, contact us and we will sort it out straight away.",
      details: false, rebook: true,
    },
    error: {
      tone: "bad", pill: "Connection problem",
      title: ["ONE", "MOMENT."],
      text: "We could not load your booking right now. Your payment is not affected — please try again.",
      details: false, retry: true,
    },
  };

  // Same markup as the original page: WORD<br><span>WORD.</span>
  function setTitle(node, lines, inlineRed) {
    node.textContent = "";
    node.appendChild(document.createTextNode(lines[0]));
    node.appendChild(document.createElement("br"));
    var accent = document.createElement("span");
    if (inlineRed) accent.style.color = "var(--red)";
    accent.textContent = lines[1];
    node.appendChild(accent);
  }

  // Right-hand card ("What's next"), by outcome.
  var NEXT = {
    ok: { title: ["SEE YOU", "IN THE STUDIO."], text: "If you need to contact us about your session, reach out directly and include your booking reference." },
    wait: { title: ["HANG", "TIGHT."], text: "You don't need to pay again. If anything needs your attention, we will e-mail you." },
    bad: { title: ["WE'RE", "HERE TO HELP."], text: "Questions about a payment or a booking? Contact us and include your booking reference if you have one." },
  };

  function show(key, booking) {
    var s = STATES[key];
    el.label.textContent = s.pill;
    el.pill.setAttribute("data-tone", s.tone);
    setTitle(el.title, s.title, false);
    var next = NEXT[s.tone];
    setTitle(el.nextTitle, next.title, true);
    el.nextText.textContent = next.text;
    document.title = s.pill + " — MRKLL";
    if (booking && booking.packageId) {
      el.rebook.href = "checkout.html?package=" + encodeURIComponent(booking.packageId);
    }
    el.text.textContent = s.text;
    el.retry.hidden = !s.retry;
    el.rebook.hidden = !s.rebook;
    if (booking && s.details) {
      el.reference.textContent = booking.reference || "—";
      el.service.textContent = booking.packageName || "Recording session";
      el.date.textContent = booking.date && core ? core.dateLabel(booking.date) : (booking.date || "—");
      el.time.textContent = booking.startTime && booking.endTime
        ? booking.startTime + " — " + booking.endTime
        : "—";
      el.total.textContent = typeof booking.amountCents === "number" && core
        ? core.formatPrice(booking.amountCents, booking.currency)
        : "—";
      el.details.hidden = false;
    } else {
      el.details.hidden = true;
    }
    el.testBadge.hidden = !(booking && booking.testMode);
  }

  function fetchStatus(sessionId) {
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, 10000) : null;
    return fetch("/api/booking-status?session_id=" + encodeURIComponent(sessionId), {
      headers: { Accept: "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      signal: controller ? controller.signal : undefined,
    })
      .then(function (res) {
        return res.json().catch(function () { return null; }).then(function (json) {
          return { status: res.status, json: json };
        });
      })
      .catch(function () { return { status: 0, json: null }; })
      .then(function (r) {
        if (timer) clearTimeout(timer);
        return r;
      });
  }

  var sessionId = new URLSearchParams(window.location.search).get("session_id") || "";
  var attempt = 0;

  function poll() {
    fetchStatus(sessionId).then(function (r) {
      if (r.status === 404) return show("missing");
      if (r.status !== 200 || !r.json || !STATES[r.json.status]) {
        if (attempt < 2) {
          attempt += 1;
          return setTimeout(poll, 2000);
        }
        return show("error");
      }
      var booking = r.json;
      var pending = booking.status === "processing";
      if (!pending) return show(booking.status, booking);
      if (attempt >= POLL_DELAYS_MS.length) return show("slow", booking);
      show("processing", booking);
      setTimeout(poll, POLL_DELAYS_MS[attempt]);
      attempt += 1;
    });
  }

  el.retry.addEventListener("click", function () {
    attempt = 0;
    show("checking");
    poll();
  });

  if (!SESSION_RE.test(sessionId)) {
    show("missing");
  } else {
    poll();
  }
})();
