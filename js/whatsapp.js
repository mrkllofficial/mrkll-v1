/* =====================================================================
   MRKLL — WhatsApp booking requests (shared by the Recording, Studio
   Rental, Mixing & Mastering and project-request pages, and the tests).

   A request is prepared in the browser and opened in WhatsApp Business
   with the text already written; the customer presses Send in WhatsApp.
   Nothing is sent to this website's server, nothing is paid, and no time
   is reserved: a request is confirmed only by MRKLL staff.

     Prepared   — the summary is complete and WhatsApp has been opened
     Sent       — the customer pressed Send in WhatsApp (this page cannot
                  see that), awaiting MRKLL's confirmation
     Confirmed  — confirmed by MRKLL, in WhatsApp
     Declined / cancelled — MRKLL could not offer it, or it was withdrawn

   Pure functions plus two small DOM helpers. Works in the browser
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

  // Official MRKLL WhatsApp Business number (international format, digits only).
  var NUMBER = "34644136936";
  var DISPLAY_NUMBER = "+34 644 136 936";
  var BASE_URL = "https://wa.me/" + NUMBER;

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

  // "€69.90" from integer cents.
  function euros(cents) {
    var n = Number(cents);
    if (!isFinite(n)) return "";
    return "€" + (n / 100).toFixed(2);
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
       price: [["Total", "€129.90 (VAT included)"], …],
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

  return {
    NUMBER: NUMBER,
    DISPLAY_NUMBER: DISPLAY_NUMBER,
    BASE_URL: BASE_URL,
    MAX_NOTES: MAX_NOTES,
    clean: clean,
    cleanNotes: cleanNotes,
    euros: euros,
    reference: reference,
    message: message,
    url: url,
    open: open,
    showPrepared: showPrepared,
    bindPreview: bindPreview,
    createSender: createSender,
    GUARD_MS: GUARD_MS,
  };
});
