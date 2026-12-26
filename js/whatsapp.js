/* =====================================================================
   MRKLL — WhatsApp from the public pages (and the tests).

   Recording, Studio Rental, Mixing & Mastering, Contact (service
   enquiries) and Clothing: "Continue on WhatsApp" opens the official
   MRKLL WhatsApp conversation with the request written out as a normal
   message; the customer sends it by pressing Send there. Nothing is sent
   to our server and no e-mail is involved. The page never says the
   request was sent: it cannot know.

   Proposals (Records, LIVE, venues, collaborations) go through the
   Request a Project page, which prepares an e-mail in the customer's own
   e-mail app (js/project-request.js). The website sends no e-mail.

   Nothing is booked, reserved or charged on this website.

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
  var DISPLAY_NUMBER = "+34 644 624 313";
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
  var MAX_TEXT = 2000; // a longer text block (the Contact description)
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
  function cleanText(value, max) {
    var text = String(value == null ? "" : value).replace(/\r\n?/g, "\n").replace(CONTROL, "");
    text = text.split("\n").map(function (line) { return line.replace(/[ \t ]+/g, " ").trim(); }).join("\n");
    text = text.replace(/\n{3,}/g, "\n\n").trim();
    return text.length > max ? text.slice(0, max - 1).trim() + "…" : text;
  }
  // No customer e-mail address ever goes into a WhatsApp message: the
  // customer writes from their own phone, and the only address a message
  // may name is MRKLL's public one. Any other address is taken out (also
  // from what the customer typed in a description or in notes); the rest
  // of the text is kept as written. Links such as
  // https://www.tiktok.com/@artist are not addresses and stay.
  var PUBLIC_EMAIL = "contact@mrkll.com";
  var EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
  function withoutEmails(text) {
    var removed = false;
    var out = String(text == null ? "" : text).replace(EMAIL, function (found) {
      if (found.toLowerCase() === PUBLIC_EMAIL) return found;
      removed = true;
      return "";
    });
    if (!removed) return out;
    return out.split("\n").map(function (line) {
      return line.replace(/[ \t]{2,}/g, " ").replace(/ +([,.;:!?)])/g, "$1").replace(/\( *\)/g, "").trim();
    }).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }
  function hasEmail(text) {
    return String(text == null ? "" : text).replace(EMAIL, function (found) {
      return found.toLowerCase() === PUBLIC_EMAIL ? "" : "\u0000";
    }).indexOf("\u0000") >= 0;
  }

  function cleanNotes(value) {
    return cleanText(value, MAX_NOTES);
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

  /* ---------- The WhatsApp message: written like a person writes ---------- */

  var WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  var MONTHS = ["January", "February", "March", "April", "May", "June", "July",
    "August", "September", "October", "November", "December"];

  // "2026-12-28" → "Monday 28 December 2026" (the calendar date exactly as
  // chosen: no time zone can move it). Anything else is returned cleaned.
  function longDate(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
    if (!m) return clean(iso, 60);
    var y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    var day = new Date(Date.UTC(y, mo - 1, d));
    if (day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return clean(iso, 60);
    return WEEKDAYS[day.getUTCDay()] + " " + d + " " + MONTHS[mo - 1] + " " + y;
  }

  // "€119.89, VAT included (€99.08 + €20.81 VAT at 21 %)"
  function priceSentence(grossCents, vatCents, bps) {
    var p = priceSplit(grossCents, vatCents, bps);
    return p ? euros(p.gross) + ", VAT included (" + euros(p.net) + " + " + euros(p.vat) + " VAT at " + p.rate + " %)" : "";
  }

  /* letter(spec) → the message text, short paragraphs for a phone:
       opening:    "Hi MRKLL! I'd like to book a recording session."
       body:       the customer's own description, line breaks kept
       paragraphs: ["…", …]                 sentences built from the selections
       facts:      { heading, rows: [[label, value], …] }   optional list
       texts:      [["About my session", "…the customer's own words…", max?], …]
                   (an empty label: the words alone, as their own paragraph)
       closing:    "Could you let me know …?"
       name, contact: [phone]               signature (never an e-mail)
     Empty paragraphs, rows and texts are left out; the customer's own
     words keep their line breaks. No reference, no internal codes, and
     no customer e-mail address anywhere (withoutEmails). */
  function letter(spec) {
    spec = spec || {};
    var parts = [];
    function add(text) { text = withoutEmails(text); if (text) parts.push(text); }
    add(clean(spec.opening, 300));
    add(cleanText(spec.body, MAX_TEXT));
    (spec.paragraphs || []).forEach(function (p) { add(clean(p, 600)); });
    if (spec.facts) {
      var rows = (spec.facts.rows || []).filter(function (r) { return r && clean(r[1]); })
        .map(function (r) { return clean(r[0], 40) + ": " + clean(r[1], MAX_VALUE); });
      if (rows.length) add((spec.facts.heading ? "*" + clean(spec.facts.heading, 60) + "*\n" : "") + rows.join("\n"));
    }
    (spec.texts || []).forEach(function (t) {
      var text = t && cleanText(t[1], t[2] || MAX_TEXT);
      if (text) add((t[0] ? clean(t[0], 60) + ":\n" : "") + text);
    });
    add(clean(spec.closing, 300));
    var sign = [withoutEmails(clean(spec.name, 100))].concat((spec.contact || []).map(function (c) { return clean(c, 254); })
      .filter(function (c) { return c.indexOf("@") < 0; })).filter(Boolean);
    if (sign.length) add(sign[0] + (sign.length > 1 ? "\n" + sign.slice(1).join(" · ") : ""));
    return parts.join("\n\n");
  }

  // https://wa.me/34644624313?text=<encoded message>
  // Every public WhatsApp link goes through here: a customer e-mail
  // address is taken out even if a caller left one in the text.
  function url(text) {
    return BASE_URL + "?text=" + encodeURIComponent(withoutEmails(String(text || "")));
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

  // One action = one WhatsApp window: repeated presses within a few
  // seconds are ignored (no duplicate messages from a double click).
  var GUARD_MS = 3000;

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

  function block(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  // The request summary (service, package, date and time, duration, total
  // with VAT) and its status.
  function summaryList(rows, statusText) {
    var dl = block("dl", "request-final-list");
    dl.setAttribute("data-request-summary", "");
    var all = (rows || []).filter(function (r) { return r && clean(r[1]); });
    all.push(["Status", statusText]);
    all.forEach(function (r) {
      var row = block("div", "request-final-row");
      row.appendChild(block("dt", "", clean(r[0], 40)));
      row.appendChild(block("dd", "", clean(r[1], MAX_VALUE)));
      dl.appendChild(row);
    });
    return dl;
  }

  /* ---------- WhatsApp: the request written out, sent by the customer ---------- */

  var WHATSAPP_LABEL = "Continue on WhatsApp";
  var OPEN_AGAIN_LABEL = "Open WhatsApp";
  var NOT_SENT_YET = "Not sent yet — press Send in WhatsApp";

  // WhatsApp has been asked to open with the request written out. The page
  // cannot know whether it was sent, so it says what to do: press Send in
  // WhatsApp. A link opens the same message again (blocked new tab, closed
  // by mistake, another device).
  function showWhatsApp(statusEl, link, info) {
    if (!statusEl) return null;
    info = info || {};
    resetStatus(statusEl, "ok", "whatsapp");
    statusEl.appendChild(block("strong", "", "Continue on WhatsApp to send your request. "));
    statusEl.appendChild(block("span", "request-final-lead",
      (info.repeated ? "This is the same request as before — if you already sent it on WhatsApp, there is no need to send it again. " : "") +
      "WhatsApp opens with your request written out: press Send there to send it to MRKLL. Nothing reaches us until you do. " +
      (info.lead || "It is not a booking: nothing is reserved or charged until MRKLL confirms it with you.")));
    var box = block("div", "request-final");
    box.setAttribute("data-request-final", "whatsapp");
    box.appendChild(summaryList(info.summary, NOT_SENT_YET));
    var row = block("div", "wa-open-row");
    var a = whatsappLink(link, OPEN_AGAIN_LABEL, true);
    a.setAttribute("data-wa-open", "");
    row.appendChild(a);
    box.appendChild(row);
    box.appendChild(block("p", "request-final-note",
      "WhatsApp did not open? Use the button above. MRKLL WhatsApp Business: " + DISPLAY_NUMBER + "."));
    statusEl.appendChild(box);
    return a;
  }

  function showWhatsAppChanged(statusEl) {
    if (!statusEl) return;
    resetStatus(statusEl, "", "changed");
    statusEl.textContent = "You changed your request. Press “" + WHATSAPP_LABEL + "” again to write out the updated request.";
  }

  /* createWhatsAppFlow({ button, status, form?, open? }) returns
     submit(req), with req = { kind (none: no reference), serviceId?, date?, time?, variant?,
       summary: [[label, value], …] (or a function returning it),
       compose: function (ref) → the message text, lead?: text }
     Called from the click or submit handler (a customer action), it opens
     WhatsApp at once with the message — no server call, no e-mail — and
     shows the summary with a button that opens it again. A second press
     within a few seconds is ignored; the same request pressed again keeps
     its reference and says so. submit.check() withdraws the summary when
     the request on the page no longer matches it (also run on the form's
     input). Resolves to { opened: true, reference, link, repeated } or
     null when ignored. */
  function createWhatsAppFlow(opts) {
    opts = opts || {};
    var button = opts.button, statusEl = opts.status;
    var openLink = opts.open || open;
    var busyUntil = 0;
    var lastRef = null;
    var shown = null; // { req, text } of the summary on screen

    function check() {
      if (!shown || !statusEl) return;
      if (statusEl.getAttribute("data-state") !== "whatsapp") { shown = null; return; }
      if (shown.req.compose(shown.ref) !== shown.text) {
        shown = null;
        showWhatsAppChanged(statusEl);
      }
    }
    if (opts.form) {
      opts.form.addEventListener("input", check);
      opts.form.addEventListener("change", check);
    }

    function submit(req) {
      var now = Date.now();
      if (now < busyUntil) return Promise.resolve(null);
      busyUntil = now + GUARD_MS;
      var parts = [req.serviceId || "", req.date || "", req.time || ""];
      if (req.variant) parts.push(req.variant);
      var ref = req.kind ? reference(req.kind, parts) : ""; // no reference for a message (Contact, Records)
      var text = req.compose(ref);
      var link = url(text);
      var repeated = ref === lastRef && Boolean(shown) && shown.text === text;
      openLink(link);
      var anchor = showWhatsApp(statusEl, link, { summary: summaryOf(req), reference: ref, repeated: repeated, lead: req.lead });
      shown = { req: req, text: text, ref: ref };
      lastRef = ref;
      if (button) {
        button.disabled = true;
        button.setAttribute("aria-busy", "true");
        setTimeout(function () { button.disabled = false; button.removeAttribute("aria-busy"); }, GUARD_MS);
      }
      if (anchor && anchor.focus) { try { anchor.focus({ preventScroll: true }); } catch (e) { anchor.focus(); } }
      return Promise.resolve({ opened: true, reference: ref, link: link, repeated: repeated });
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
    MAX_TEXT: MAX_TEXT,
    MAX_PEOPLE: MAX_PEOPLE,
    peopleProblem: peopleProblem,
    clean: clean,
    cleanText: cleanText,
    cleanNotes: cleanNotes,
    euros: euros,
    priceSplit: priceSplit,
    vatBreakdown: vatBreakdown,
    priceSummary: priceSummary,
    priceSentence: priceSentence,
    longDate: longDate,
    reference: reference,
    PUBLIC_EMAIL: PUBLIC_EMAIL,
    withoutEmails: withoutEmails,
    hasEmail: hasEmail,
    letter: letter,
    url: url,
    clothingReservation: clothingReservation,
    clothingReservationUrl: clothingReservationUrl,
    open: open,
    GUARD_MS: GUARD_MS,
    createWhatsAppFlow: createWhatsAppFlow,
    showWhatsApp: showWhatsApp,
    WHATSAPP_LABEL: WHATSAPP_LABEL,
    NOT_SENT_YET: NOT_SENT_YET,
  };
});
