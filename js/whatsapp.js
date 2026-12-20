/* =====================================================================
   MRKLL — WhatsApp booking requests (shared by the Recording, Studio
   Rental, Mixing & Mastering and project-request pages, and the tests).

   Two steps, both started by the customer:
     1. "Register request" — the page registers the request on the
        server (/api/contact?op=request: kind, service, date and time;
        no name, e-mail, phone or notes) and receives a reference
        MRK-R-XXXXXXXX. Pressing again returns the same reference.
     2. The final request summary (service, package, date and time,
        duration, total with VAT, reference, "awaiting MRKLL
        confirmation") with one action, "Continue to WhatsApp" — a real
        link the customer presses, with the request written out
        (reference included); the customer presses Send in WhatsApp.
        This page cannot see whether it was sent.
   WhatsApp appears nowhere else on the site — no floating button and no
   WhatsApp link before this final step — with one exception: the Clothing
   reservation links (clothingReservation below), where WhatsApp IS the
   reservation channel and nothing is registered or paid on the website. If registration fails, the page
   says so plainly and still offers the same final action without a
   reference: MRKLL then identifies the request by hand.

     Registered — the request exists for MRKLL staff; nothing is reserved
     Sent       — the customer pressed Send in WhatsApp (not visible here)
     Confirmed  — confirmed by MRKLL staff; only then is the time reserved
     Declined / cancelled — MRKLL could not offer it, or it was withdrawn

   Nothing is paid on this website and a request never blocks the calendar.

   Pure functions plus small DOM helpers. Works in the browser
   (window.MRKLLWhatsApp) and in Node (require) for the unit tests.
   ===================================================================== */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.MRKLLWhatsApp = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // Official MRKLL WhatsApp Business number — the ONE place to change it.
  // To switch to a new number: replace DISPLAY_NUMBER below (international
  // format, "+" and the country code), run `npm run site` (the pages are
  // generated with it) and update the expected number in
  // tests/unit/whatsapp.test.js and tests/unit/site.test.js. The server
  // (api/_lib/payments-gate.js) and the site generator read it from here.
  // See docs/whatsapp-number.md.
  var DISPLAY_NUMBER = "+34 644 136 936";
  var NUMBER = DISPLAY_NUMBER.replace(/[^0-9]/g, ""); // digits only, for wa.me
  var BASE_URL = "https://wa.me/" + NUMBER;

  // Studio capacity: at most this many people in the studio at the same
  // time. Mirror of STUDIO_MAX_PEOPLE in api/_lib/catalog.js (the server
  // enforces it; tests keep the two equal).
  var MAX_PEOPLE = 4;

  // Problem with a people count chosen on a form, or null when it is fine.
  function peopleProblem(value) {
    var n = Number(value);
    if (!/^[0-9]{1,3}$/.test(String(value)) || n < 1) return "Please choose how many people are coming.";
    if (n > MAX_PEOPLE) return "The studio holds up to " + MAX_PEOPLE + " people at the same time.";
    return null;
  }

  // Free-text notes are limited so that the whole message opens reliably
  // in WhatsApp on every device (the encoded link stays well below the
  // length browsers and WhatsApp accept).
  var MAX_NOTES = 1000;
  var MAX_VALUE = 200;

  var PREFIX = { recording: "REC", rental: "RNT", mix: "MIX", project: "REQ" };

  // Control characters (except line breaks) and invisible direction marks
  // are removed: they could make a message look different from what it is.
  var CONTROL = /[\u0000-\u0009\u000B\u000C\u000E-\u001F\u007F-\u009F​-‏‪-‮⁦-⁩﻿]/g;

  function clean(value, max) {
    var text = String(value == null ? "" : value).replace(/\r\n?/g, "\n").replace(CONTROL, "");
    text = text.replace(/\s+/g, " ").trim();
    return max && text.length > max ? text.slice(0, max - 1).trim() + "…" : text;
  }

  // Multi-line notes: line breaks kept (at most one empty line in a row).
  function cleanNotes(value) {
    var text = String(value == null ? "" : value).replace(/\r\n?/g, "\n").replace(CONTROL, "");
    text = text.split("\n").map(function (line) { return line.replace(/[ \t ]+/g, " ").trim(); }).join("\n");
    text = text.replace(/\n{3,}/g, "\n\n").trim();
    return text.length > MAX_NOTES ? text.slice(0, MAX_NOTES - 1).trim() + "…" : text;
  }

  // "€64.89" from integer cents.
  function euros(cents) {
    var n = Number(cents);
    if (!isFinite(n)) return "";
    return "€" + (n / 100).toFixed(2);
  }

  /* Every public price is final, VAT included: the customer pays exactly
     the price shown and VAT is never added on top. Net and VAT are only a
     breakdown, worked out backwards from the price (the same rounding as
     the server, api/_lib/catalog.js splitGross):
       net = round(price × 10000 / (10000 + rate)), VAT = price − net.
     vatCents may be given (from the server); otherwise it is computed. */
  var VAT_BPS = 2100;
  function priceSplit(grossCents, vatCents, bps) {
    var g = Number(grossCents);
    var b = Number(bps) > 0 ? Number(bps) : VAT_BPS;
    if (!(g > 0) || Math.round(g) !== g) return null;
    var v = vatCents === null || vatCents === undefined || vatCents === "" ? NaN : Number(vatCents);
    if (!(v >= 0) || Math.round(v) !== v || v > g) v = g - Math.round((g * 10000) / (10000 + b));
    return { gross: g, net: g - v, vat: v, rate: String(b / 100).replace(/\.0+$/, "") };
  }

  // "VAT included: €107.35 net + €22.54 VAT 21 %"
  function vatBreakdown(grossCents, vatCents, bps) {
    var p = priceSplit(grossCents, vatCents, bps);
    return p ? "VAT included: " + euros(p.net) + " net + " + euros(p.vat) + " VAT " + p.rate + " %" : "VAT included";
  }

  // The "Total" of a request summary: "€119.89 (VAT included: €99.08 net + €20.81 VAT 21 %)"
  function priceSummary(grossCents, vatCents, bps) {
    var p = priceSplit(grossCents, vatCents, bps);
    return p ? euros(p.gross) + " (" + vatBreakdown(grossCents, vatCents, bps) + ")" : "";
  }

  // The price block of a WhatsApp message: the final price, then the VAT in
  // it and the net amount (never a VAT line to add).
  function priceLines(grossCents, vatCents, bps) {
    var p = priceSplit(grossCents, vatCents, bps);
    if (!p) return [];
    return [
      ["Total", euros(p.gross) + " (VAT included)"],
      ["of which VAT (" + p.rate + " %)", euros(p.vat)],
      ["Net amount", euros(p.net)],
    ];
  }

  // Short human reference, the same for the same request content: a request
  // opened twice (double click, re-opened WhatsApp) keeps its reference, so
  // the studio recognises a duplicate. Any change gives a new reference.
  // Not a secret and not an id in any database: just a label for the chat.
  var ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base 32
  function hash32(text) {
    var h = 0x811c9dc5;
    for (var i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul ? Math.imul(h, 0x01000193) : (h * 0x01000193) | 0;
    }
    return h >>> 0;
  }
  function reference(kind, parts) {
    var canonical = (parts || []).map(function (p) { return clean(p).toLowerCase(); }).join("\u001F");
    var a = hash32(kind + "\u001E" + canonical);
    var b = hash32(canonical + "\u001E" + kind);
    var code = "";
    for (var i = 0; i < 4; i++) { code += ALPHABET[a & 31]; a >>>= 5; }
    for (var j = 0; j < 4; j++) { code += ALPHABET[b & 31]; b >>>= 5; }
    return "MRK-" + (PREFIX[kind] || "REQ") + "-" + code;
  }

  /* The message, in English, plain text with WhatsApp bold headings.
     spec = {
       title: "Recording session",          // what is requested
       reference: "MRK-REC-…",
       details: [["Package", "Pro"], …],    // empty values are left out
       price: priceLines(11989) — Total (VAT included), of which VAT, Net amount,
       contact: [["Name", "…"], ["Email", "…"], …],
       notes: "free text" }                 // optional
     No payment details are ever part of it. */
  function message(spec) {
    var lines = [];
    lines.push("Hello MRKLL Studios, I would like to request confirmation of the following:");
    lines.push("");
    lines.push("*BOOKING REQUEST — " + clean(spec.title, 80).toUpperCase() + "*");
    if (spec.reference) lines.push("Reference: " + clean(spec.reference, 40));
    function block(heading, rows) {
      var kept = (rows || []).filter(function (r) { return r && clean(r[1]); });
      if (!kept.length) return;
      lines.push("");
      lines.push("*" + heading + "*");
      kept.forEach(function (r) { lines.push(clean(r[0], 40) + ": " + clean(r[1], MAX_VALUE)); });
    }
    block("Details", spec.details);
    block("Price", spec.price);
    block("Contact", spec.contact);
    var notes = cleanNotes(spec.notes);
    if (notes) {
      lines.push("");
      lines.push("*Notes*");
      lines.push(notes);
    }
    lines.push("");
    lines.push("I understand this is a request, not a confirmed booking, until MRKLL confirms it. No payment has been made.");
    return lines.join("\n");
  }

  // https://wa.me/34644136936?text=<encoded message>
  function url(text) {
    return BASE_URL + "?text=" + encodeURIComponent(String(text || ""));
  }

  /* Clothing: the reservation request for one product, sent by the
     customer on WhatsApp (clothing.html; the links are written into the
     page by the site generator). Not a purchase, not an order, no
     payment and no deposit.
       spec = { product: "MRKLL Bandana",
                size: "M",                     // only when sizes exist
                imageUrl: "https://mrkll.com/images/opt/…jpg" }
     The image is sent as a link in the text: WhatsApp does not attach
     it (it may show a preview of the link). */
  function clothingReservation(spec) {
    var product = clean(spec && spec.product, 80);
    var size = clean(spec && spec.size, 20);
    var image = clean(spec && spec.imageUrl, 300);
    if (!product) throw new Error("clothingReservation: product required");
    var lines = [
      "Hello MRKLL, I would like to express my interest in reserving the " + product + (size ? ", size " + size : "") + ".",
      "I understand this is a reservation request and not a purchase or confirmed order. Please let me know the next steps.",
    ];
    if (/^https:\/\//.test(image)) {
      lines.push("");
      lines.push("Product image: " + image);
    }
    return lines.join("\n");
  }

  function clothingReservationUrl(spec) {
    return url(clothingReservation(spec));
  }

  /* ---------- DOM helpers (browser only) ---------- */

  // Opens WhatsApp in a new tab/the app. Called inside the click/submit
  // handler (a user action), so browsers allow it. A visible link is always
  // shown as well, in case the new tab was blocked.
  function open(link) {
    try {
      if (typeof window !== "undefined" && typeof window.open === "function") {
        window.open(link, "_blank", "noopener,noreferrer");
      }
    } catch (e) { /* the visible link below still works */ }
  }

  // Writes the "prepared — now press Send in WhatsApp" status, with a link
  // that opens the same message again (never a dead end).
  function showPrepared(statusEl, link, ref, repeated) {
    if (!statusEl) return;
    statusEl.textContent = "";
    statusEl.setAttribute("data-tone", "ok");
    statusEl.setAttribute("data-state", "prepared");
    var lead = document.createElement("strong");
    lead.textContent = "Request prepared" + (ref ? " · " + ref : "") + ". ";
    statusEl.appendChild(lead);
    statusEl.appendChild(document.createTextNode(
      (repeated ? "This is the same request you already prepared — if you have sent it, there is no need to send it again. " : "") +
      "WhatsApp opens with your request written out: press Send there to send it to MRKLL. " +
      "It is not a booking yet — nothing is reserved or charged until MRKLL confirms it with you on WhatsApp. "));
    var again = document.createElement("a");
    again.className = "inline-link";
    again.href = link;
    again.target = "_blank";
    again.rel = "noopener noreferrer";
    again.setAttribute("data-whatsapp-link", "");
    again.textContent = "WhatsApp didn't open? Open it here";
    statusEl.appendChild(again);
    statusEl.appendChild(document.createTextNode(" (" + DISPLAY_NUMBER + ")."));
  }

  // Keeps a "Preview your WhatsApp message" <details> up to date.
  function bindPreview(details, compose, form) {
    if (!details) return function () {};
    var pre = details.querySelector("pre");
    function refresh() {
      if (details.open && pre) pre.textContent = compose().text;
    }
    details.addEventListener("toggle", refresh);
    if (form) {
      form.addEventListener("input", refresh);
      form.addEventListener("change", refresh);
    }
    return refresh;
  }

  // One action = one WhatsApp window: repeated clicks within a few seconds
  // are ignored (no duplicate requests from a double click), and the same
  // request opened again keeps its reference and says so.
  var GUARD_MS = 3000;
  function createSender(button, statusEl) {
    var lastRef = null;
    var busyUntil = 0;
    return function send(composed) {
      var now = Date.now();
      if (now < busyUntil) return null;
      busyUntil = now + GUARD_MS;
      var link = url(composed.text);
      open(link);
      showPrepared(statusEl, link, composed.reference, composed.reference === lastRef);
      lastRef = composed.reference;
      if (button) {
        button.disabled = true;
        button.setAttribute("aria-busy", "true");
        setTimeout(function () { button.disabled = false; button.removeAttribute("aria-busy"); }, GUARD_MS);
      }
      return link;
    };
  }


  /* ---------- Two-step request: register, then open WhatsApp ---------- */

  var ENDPOINT = "/api/contact?op=request";
  var TIMEOUT_MS = 12000;
  // Written as the reference in the message preview before registration,
  // and in the message itself when registration failed.
  var PENDING_REF = "given when you register the request";
  var UNREGISTERED_REF = "none — not registered on the website";
  var SERVER_REF = /^MRK-R-[0-9A-HJKMNP-TV-Z]{8}$/;

  // A random key for this browser tab (sessionStorage), so that the same
  // request pressed again — double click, lost answer, page reloaded —
  // is recognised by the server and keeps its reference. Never personal.
  var SESSION_KEY = "mrkll-request-session";
  var memorySession = null;
  function randomKey() {
    var out = "";
    try {
      var bytes = new Uint8Array(16);
      (self.crypto || window.crypto).getRandomValues(bytes);
      for (var i = 0; i < bytes.length; i++) out += ALPHABET[bytes[i] & 31];
    } catch (e) {
      for (var j = 0; j < 16; j++) out += ALPHABET[Math.floor(Math.random() * 32)];
    }
    return out;
  }
  function sessionKey() {
    try {
      var stored = window.sessionStorage.getItem(SESSION_KEY);
      if (stored && /^[0-9A-Z]{16}$/.test(stored)) return stored;
      var made = randomKey();
      window.sessionStorage.setItem(SESSION_KEY, made);
      return made;
    } catch (e) {
      if (!memorySession) memorySession = randomKey();
      return memorySession;
    }
  }

  // The idempotency key sent to the server: the tab's random key plus a
  // short hash of what the server stores (kind, service, date, time) and,
  // for an order, the track title (two tracks are two orders). Notes and
  // contact details never become part of it.
  function requestKey(session, kind, serviceId, date, time, variant) {
    var parts = [serviceId, date, time];
    if (variant) parts.push(variant);
    return "W" + session + "-" + reference(kind, parts).slice(-8);
  }

  // Clears a status element and marks its state.
  function resetStatus(statusEl, tone, state) {
    statusEl.textContent = "";
    if (tone) statusEl.setAttribute("data-tone", tone); else statusEl.removeAttribute("data-tone");
    if (state) statusEl.setAttribute("data-state", state); else statusEl.removeAttribute("data-state");
  }

  function whatsappLink(link, label, primary) {
    var a = document.createElement("a");
    a.className = primary ? "btn btn--primary wa-open" : "inline-link";
    a.href = link;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.setAttribute("data-whatsapp-link", "");
    a.textContent = label;
    return a;
  }

  // The label of the final action — the only WhatsApp action on the site.
  var CONTINUE_LABEL = "Continue to WhatsApp";
  var AWAITING = "Awaiting MRKLL confirmation — not a booking yet";

  function block(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  // The final request summary: what the page sends (service, package,
  // date and time, duration, total with VAT), the reference and the status.
  function summaryList(rows, refText, statusText) {
    var dl = block("dl", "request-final-list");
    dl.setAttribute("data-request-summary", "");
    var all = (rows || []).filter(function (r) { return r && clean(r[1]); });
    all.push(["Reference", refText]);
    all.push(["Status", statusText]);
    all.forEach(function (r) {
      var row = block("div", "request-final-row");
      row.appendChild(block("dt", "", clean(r[0], 40)));
      var dd = block("dd", "", clean(r[1], MAX_VALUE));
      if (r[0] === "Reference") dd.setAttribute("data-request-ref", "");
      row.appendChild(dd);
      dl.appendChild(row);
    });
    return dl;
  }

  // The exact message, readable before pressing Send in WhatsApp.
  function messagePreview(text) {
    var details = block("details", "wa-preview");
    details.setAttribute("data-whatsapp-preview", "");
    details.appendChild(block("summary", "", "Read the message before sending"));
    details.appendChild(block("pre", "wa-preview-text", String(text || "")));
    return details;
  }

  function finalStep(statusEl, link, label, state, extra, refText, statusText) {
    extra = extra || {};
    var box = block("div", "request-final");
    box.setAttribute("data-request-final", state);
    box.appendChild(summaryList(extra.summary, refText, statusText));
    var row = block("div", "wa-open-row");
    var a = whatsappLink(link, label, true);
    a.setAttribute("data-wa-open", state);
    row.appendChild(a);
    box.appendChild(row);
    box.appendChild(block("p", "request-final-note",
      "WhatsApp opens with the request written out" + (state === "registered" ? ", reference included" : "") +
      ". Nothing is sent until you press Send there. WhatsApp Business " + DISPLAY_NUMBER + "."));
    if (extra.text) box.appendChild(messagePreview(extra.text));
    statusEl.appendChild(box);
    return a;
  }

  // The final step, after a successful registration: the complete request
  // summary with its reference, then "Continue to WhatsApp".
  function showRegistered(statusEl, link, ref, duplicate, extra) {
    if (!statusEl) return null;
    resetStatus(statusEl, "ok", "registered");
    statusEl.appendChild(block("strong", "", "Request registered · " + ref + ". "));
    statusEl.appendChild(block("span", "request-final-lead",
      (duplicate ? "This is the same request you already registered — it keeps its reference. If you have already sent it on WhatsApp, there is no need to send it again. " : "") +
      "It is not a booking yet: nothing is reserved or charged until MRKLL confirms it with you. " +
      "Last step: continue to WhatsApp and press Send."));
    return finalStep(statusEl, link, CONTINUE_LABEL, "registered", extra, ref, AWAITING);
  }

  // Registration failed: said plainly, and the customer can still reach
  // MRKLL with the same request (no reference; identified by hand).
  function showNotRegistered(statusEl, link, reason, extra) {
    if (!statusEl) return null;
    resetStatus(statusEl, "error", "not-registered");
    statusEl.appendChild(block("strong", "", "Not registered. "));
    statusEl.appendChild(block("span", "request-final-lead",
      (reason ? reason + " " : "") +
      "Your request was not registered on our system and has no reference. Nothing is reserved or charged. " +
      "You can try registering again, or still send it to MRKLL on WhatsApp — we will identify it by hand."));
    return finalStep(statusEl, link, CONTINUE_LABEL + " without a reference", "unregistered", extra,
      "None — not registered", "Not registered on the website — not a booking");
  }

  // Shown when the request changes after the final step: the summary and
  // the message no longer match it, so the WhatsApp action is withdrawn.
  // More people than the studio holds: no request and no WhatsApp step —
  // a booking over the capacity can never be confirmed.
  function showOverCapacity(statusEl, max) {
    if (!statusEl) return;
    resetStatus(statusEl, "error", "over-capacity");
    statusEl.textContent = "The studio holds up to " + max + " people at the same time. " +
      "Please choose " + max + " people or fewer.";
  }

  function showChanged(statusEl) {
    if (!statusEl) return;
    resetStatus(statusEl, "", "changed");
    statusEl.textContent = "You changed your request. Press “Register Request” again to see the updated summary — " +
      "a request that is otherwise the same keeps its reference.";
  }

  // The server's message for a refusal, when it is one a customer can act on.
  var REASONS = {
    REQUEST_IN_PAST: "This date or time has already passed.",
    REQUEST_TOO_FAR: "This date is too far ahead to register online.",
    RATE_LIMITED: "Too many requests were registered from here just now.",
    INVALID_INPUT: "Some of the choices could not be read.",
    // Not the customer's fault: say so plainly (the website's request
    // register is not switched on, or not reachable, on this deployment).
    REQUESTS_NOT_INSTALLED: "Online request registration is not switched on yet on this website.",
    SERVICE_UNAVAILABLE: "Our request register is temporarily unavailable.",
    ORIGIN_NOT_ALLOWED: "This page's address is not allowed to register requests.",
    // REQUEST_NOT_ACCEPTED (automated-submission check) keeps the generic
    // wording on purpose: it never says why.
  };

  /* createRequestFlow({ button, status, form?, startedAt, endpoint, fetch })
     returns submit(req), with
       req = { kind, serviceId, date, time, variant?, people?,
               summary: [[label, value], …] (or a function returning it),
               compose: function (ref) → text }
     and submit.check(), which withdraws the final step when the request
     on the page no longer matches it (also run on the form's input).
     compose(ref) writes the WhatsApp message with that reference
     (a server reference, or UNREGISTERED_REF).
     Resolves to { registered, reference, link } — or null when ignored
     (already registering). Never opens WhatsApp by itself: the customer
     presses the link that it shows. */
  function createRequestFlow(opts) {
    opts = opts || {};
    var button = opts.button, statusEl = opts.status;
    var endpoint = opts.endpoint || ENDPOINT;
    var startedAt = opts.startedAt || Date.now();
    var doFetch = opts.fetch || (typeof fetch === "function" ? fetch.bind(typeof window !== "undefined" ? window : self) : null);
    var busy = false;
    var known = {}; // idempotency key → reference registered from this page
    var shown = null; // { req, ref, text } of the final step on screen

    function setBusy(on) {
      busy = on;
      if (!button) return;
      button.disabled = on;
      if (on) button.setAttribute("aria-busy", "true"); else button.removeAttribute("aria-busy");
    }

    function post(body) {
      if (!doFetch) return Promise.resolve({ status: 0, json: null });
      var ctrl = typeof AbortController === "function" ? new AbortController() : null;
      var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, opts.timeoutMs || TIMEOUT_MS);
      return doFetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        credentials: "same-origin",
        signal: ctrl ? ctrl.signal : undefined,
      }).then(function (res) {
        return res.json().catch(function () { return null; }).then(function (json) { return { status: res.status, json: json }; });
      }).catch(function () { return { status: 0, json: null }; })
        .then(function (r) { clearTimeout(timer); return r; });
    }

    // The final step is withdrawn as soon as the request no longer matches
    // what was registered (another date, time, package, detail or note).
    function check() {
      if (!shown || !statusEl) return;
      var state = statusEl.getAttribute("data-state");
      if (state !== "registered" && state !== "not-registered") { shown = null; return; }
      if (shown.req.compose(shown.ref) !== shown.text) {
        shown = null;
        showChanged(statusEl);
      }
    }
    if (opts.form) {
      opts.form.addEventListener("input", check);
      opts.form.addEventListener("change", check);
    }

    function submit(req) {
      if (busy) return Promise.resolve(null);
      setBusy(true);
      shown = null;
      var key = requestKey(sessionKey(), req.kind, req.serviceId || "", req.date || "", req.time || "", req.variant || "");
      if (statusEl) {
        resetStatus(statusEl, "", "registering");
        statusEl.textContent = "Registering your request…";
      }
      var body = {
        clientRef: key, kind: req.kind, serviceId: req.serviceId || "",
        date: req.date || "", time: req.time || "",
        website: req.website || "", elapsedMs: Date.now() - startedAt,
      };
      if (req.people !== undefined) body.people = req.people;
      return post(body).then(function (r) {
        var ok = r.status === 200 && r.json && r.json.registered === true && SERVER_REF.test(String(r.json.reference || ""));
        var link, anchor;
        if (ok) {
          var ref = r.json.reference;
          var duplicate = Boolean(r.json.duplicate) || known[key] === ref;
          known[key] = ref;
          var text = req.compose(ref);
          link = url(text);
          anchor = showRegistered(statusEl, link, ref, duplicate, { summary: summaryOf(req), text: text });
          shown = { req: req, ref: ref, text: text };
          setBusy(false);
          if (anchor && anchor.focus) anchor.focus();
          return { registered: true, reference: ref, link: link, duplicate: duplicate };
        }
        var code = r.json && r.json.error && r.json.error.code;
        if (code === "CAPACITY_EXCEEDED") {
          showOverCapacity(statusEl, Number(r.json.error.maxPeople) || MAX_PEOPLE);
          setBusy(false);
          return { registered: false, reference: null, link: null, code: code };
        }
        var plain = req.compose(UNREGISTERED_REF);
        link = url(plain);
        anchor = showNotRegistered(statusEl, link, REASONS[code] || (r.status === 0 ? "We could not reach our server." : "Our server could not register it right now."),
          { summary: summaryOf(req), text: plain });
        shown = { req: req, ref: UNREGISTERED_REF, text: plain };
        setBusy(false);
        if (anchor && anchor.focus) anchor.focus();
        return { registered: false, reference: null, link: link, code: code || null };
      });
    }
    submit.check = check;
    return submit;
  }

  function summaryOf(req) {
    try { return typeof req.summary === "function" ? req.summary() : (req.summary || []); } catch (e) { return []; }
  }

  return {
    NUMBER: NUMBER,
    DISPLAY_NUMBER: DISPLAY_NUMBER,
    BASE_URL: BASE_URL,
    MAX_NOTES: MAX_NOTES,
    clean: clean,
    cleanNotes: cleanNotes,
    euros: euros,
    priceSplit: priceSplit,
    vatBreakdown: vatBreakdown,
    priceSummary: priceSummary,
    priceLines: priceLines,
    reference: reference,
    message: message,
    url: url,
    clothingReservation: clothingReservation,
    clothingReservationUrl: clothingReservationUrl,
    open: open,
    showPrepared: showPrepared,
    bindPreview: bindPreview,
    createSender: createSender,
    GUARD_MS: GUARD_MS,
    ENDPOINT: ENDPOINT,
    PENDING_REF: PENDING_REF,
    UNREGISTERED_REF: UNREGISTERED_REF,
    SERVER_REF: SERVER_REF,
    sessionKey: sessionKey,
    requestKey: requestKey,
    showRegistered: showRegistered,
    showNotRegistered: showNotRegistered,
    showChanged: showChanged,
    showOverCapacity: showOverCapacity,
    MAX_PEOPLE: MAX_PEOPLE,
    peopleProblem: peopleProblem,
    CONTINUE_LABEL: CONTINUE_LABEL,
    createRequestFlow: createRequestFlow,
  };
});
