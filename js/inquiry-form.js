/* MRKLL — project inquiry forms (contact.html, records.html).

   Every form with data-inquiry-form is sent to POST /api/contact?op=inquiry.
   The server e-mails the inquiry to the studio first (api/_lib/inquiry.js;
   in the later CRM mode it saves it first) and only then sends the receipt
   e-mail. Success is shown only when the server says the studio has it
   (sent: true, or saved: true in CRM mode).

   - Fields are read by name: name, email, artist, instagram, service,
     description (or message), tracks, deadline, links (one per line) or
     link1 / link2, budget, notes, consent.
   - The service comes from the field named "service", or from the
     data-service of the chosen option of the select named by
     data-service-field (records.html: the role).
   - Fields with data-line="Label" are added to the notes as
     "Label: value" lines.
   - One submission id per form fill: a repeated send of the same inquiry
     (double click, retry after a lost answer) is recognised by the server
     and not e-mailed twice. A new id is made after a success.
   - data-success on the form replaces the first sentence of the thank-you
     message. */
(function () {
  "use strict";

  var LABELS = {
    name: "your full name",
    email: "a valid e-mail",
    artist: "a shorter artist or company name",
    instagram: "a valid Instagram handle",
    service: "a service",
    description: "a project description (10+ characters)",
    message: "a few words about you (10+ characters)",
    tracks: "a number of tracks between 1 and 100",
    deadline: "a deadline from today on",
    links: "valid links (https://…), up to 5",
    link1: "a valid link (starting with https://)",
    link2: "a valid second link (starting with https://)",
    budget: "a budget range",
    notes: "shorter notes",
    consent: "your confirmation that you have read the privacy notice",
    role: "your main role",
    genre: "your genre or sound",
    phone: "a valid phone number",
    city: "your city or country",
  };

  Array.prototype.forEach.call(document.querySelectorAll("form[data-inquiry-form]"), setup);

  function uuid() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === "function") return window.crypto.randomUUID();
      if (window.crypto && window.crypto.getRandomValues) {
        var b = new Uint8Array(16);
        window.crypto.getRandomValues(b);
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        var h = Array.prototype.map.call(b, function (x) { return (x + 0x100).toString(16).slice(1); }).join("");
        return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
      }
    } catch (e) { /* very old browsers */ }
    return null;
  }

  function today() {
    var d = new Date();
    var p = function (n) { return (n < 10 ? "0" : "") + n; };
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  }

  function setup(form) {
    var status = form.querySelector("[data-form-status]");
    var button = form.querySelector('button[type="submit"]');
    var startedAt = Date.now();
    var sending = false;
    var submissionId = uuid();

    if (form.elements.deadline) form.elements.deadline.setAttribute("min", today());

    function say(text, tone) {
      if (!status) return;
      status.textContent = text;
      status.setAttribute("data-tone", tone || "");
    }

    function fields() {
      return Array.prototype.filter.call(form.elements, function (el) {
        return el.name && el.name !== "website" && !el.disabled && el.tagName !== "BUTTON";
      });
    }

    function mark(bad) {
      fields().forEach(function (el) {
        if (bad.indexOf(el.name) >= 0) el.setAttribute("aria-invalid", "true");
        else el.removeAttribute("aria-invalid");
      });
    }

    function value(name) {
      var el = form.elements[name];
      return el && typeof el.value === "string" ? el.value.trim() : "";
    }

    function service() {
      if (form.elements.service) return value("service");
      var picker = form.elements[form.getAttribute("data-service-field") || ""];
      var option = picker && picker.selectedOptions && picker.selectedOptions[0];
      return option ? option.getAttribute("data-service") || "" : "";
    }

    function links() {
      if (form.elements.links) return value("links").split(/\s+/).filter(Boolean);
      return [value("link1"), value("link2")].filter(Boolean);
    }

    function notes() {
      var lines = [];
      fields().forEach(function (el) {
        var label = el.getAttribute("data-line");
        var v = String(el.value || "").trim();
        if (label && v) lines.push(label + ": " + (el.tagName === "SELECT" ? el.selectedOptions[0].textContent.trim() : v));
      });
      var own = value("notes");
      return (lines.join("\n") + (lines.length && own ? "\n\n" : "") + own).slice(0, 2000);
    }

    function invalid() {
      var bad = fields().filter(function (el) { return !el.checkValidity(); }).map(function (el) { return el.name; });
      var list = links();
      if (list.length > 5 && bad.indexOf("links") < 0) bad.push("links");
      return bad;
    }

    form.addEventListener("submit", function (event) {
      event.preventDefault();
      if (sending) return;

      var bad = invalid();
      if (bad.length) {
        mark(bad);
        say("Please add " + bad.map(function (n) { return LABELS[n] || n; }).join(", ") + ".", "error");
        var first = form.elements[bad[0]];
        if (first && first.focus) first.focus();
        return;
      }
      mark([]);
      if (!submissionId) {
        say("Your browser cannot send this form. Please e-mail us at contact@mrkll.com.", "error");
        return;
      }

      var data = {
        name: value("name"),
        email: value("email"),
        artist: value("artist"),
        instagram: value("instagram"),
        service: service(),
        description: form.elements.description ? value("description") : value("message"),
        tracks: value("tracks"),
        deadline: value("deadline"),
        links: links(),
        budget: value("budget"),
        notes: notes(),
        consent: Boolean(form.elements.consent && form.elements.consent.checked),
        page: window.location.pathname,
        website: form.elements.website ? form.elements.website.value : "",
        elapsedMs: Date.now() - startedAt,
        submissionId: submissionId,
      };

      sending = true;
      button.disabled = true;
      form.setAttribute("aria-busy", "true");
      say("Sending your inquiry…", "wait");

      fetch(form.getAttribute("action"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(data),
      })
        .then(function (res) { return res.json().catch(function () { return null; }).then(function (json) { return { status: res.status, json: json }; }); })
        .catch(function () { return { status: 0, json: null }; })
        .then(function (res) {
          sending = false;
          button.disabled = false;
          form.removeAttribute("aria-busy");
          var json = res.json || {};
          if (res.status === 200 && (json.sent === true || json.saved === true)) {
            form.reset();
            if (form.elements.deadline) form.elements.deadline.setAttribute("min", today());
            startedAt = Date.now();
            submissionId = uuid();
            say((form.getAttribute("data-success") || "Thank you — your inquiry has been received. Our team will review it and get back to you.") +
              (json.reference ? " Reference: " + json.reference + "." : "") +
              (json.duplicate === true ? " This inquiry had already reached us: it was not sent twice." : "") +
              (json.confirmation === "accepted"
                ? " A confirmation e-mail is on its way to your inbox."
                : " We could not send you a confirmation e-mail, but our team has received your inquiry."), "ok");
            return;
          }
          var err = json.error;
          if (res.status === 400 && err && err.fields) {
            var map = { description: form.elements.description ? "description" : "message" };
            var names = err.fields.map(function (f) { return map[f] || f; });
            if (names.indexOf("links") >= 0 && !form.elements.links) names = names.concat(["link1"]);
            mark(names);
            say("Please check " + names.map(function (f) { return LABELS[f] || f; }).join(", ") + ".", "error");
          } else if (res.status === 409) {
            say("Your inquiry is still being sent. Please wait a few seconds before trying again — it will not be sent twice.", "error");
          } else if (res.status === 429) {
            say("Too many inquiries right now. Please try again later or e-mail us at contact@mrkll.com.", "error");
          } else if (res.status === 0) {
            say("Your inquiry could not be sent: there seems to be no connection. Please try again — it will not be sent twice.", "error");
          } else {
            say("Your inquiry could not be sent. Please try again in a few minutes or e-mail us at contact@mrkll.com.", "error");
          }
        });
    });
  }
})();
