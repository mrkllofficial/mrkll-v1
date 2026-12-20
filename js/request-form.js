/* MRKLL — simple request forms (contact.html, records.html).

   Every form with data-request-form is sent to POST /api/contact, the same
   endpoint and the same server-side checks as the booking request form
   (validation, honeypot, minimum fill time, rate limit, e-mail to the
   studio only; nothing is stored).
   - The service comes from data-service on the form, or from the
     data-service of the chosen option of the select named by
     data-service-field (records.html: the role, artist or producer),
     or of the chosen topic option (contact.html).
   - Fields with data-line="Label" are added to the message as
     "Label: value" lines, before the visitor's own message.
   - data-success on the form replaces the first sentence of the thank-you
     message (e.g. the Records introduction). */
(function () {
  "use strict";

  var MAX_MESSAGE = 3000; // limit of /api/contact

  var LABELS = {
    name: "your name",
    email: "a valid e-mail",
    phone: "a valid phone number",
    topic: "a topic",
    genre: "your genre or sound",
    link1: "a valid link (starting with https://)",
    link2: "a valid second link (starting with https://)",
    message: "a few words (10+ characters)",
    location: "your city or country",
    role: "your main role",
    portfolio: "a valid portfolio or social link (starting with https://)",
    product: "a product",
  };

  Array.prototype.forEach.call(document.querySelectorAll("form[data-request-form]"), setup);

  // Links like <a href="#reserve" data-prefill="product" data-value="…"> choose
  // that option in the form they lead to (the link still scrolls there).
  Array.prototype.forEach.call(document.querySelectorAll("a[data-prefill]"), function (link) {
    link.addEventListener("click", function () {
      var target = document.getElementById((link.getAttribute("href") || "").slice(1));
      var form = target && target.querySelector("form[data-request-form]");
      var field = form && form.elements[link.getAttribute("data-prefill")];
      if (field) field.value = link.getAttribute("data-value");
    });
  });

  function setup(form) {
    var status = form.querySelector("[data-form-status]");
    var button = form.querySelector('button[type="submit"]');
    var startedAt = Date.now();
    var sending = false;

    // One id per form fill: a repeated send of the same request (double click,
    // retry after a lost answer) is recognised by the server and not e-mailed
    // twice. A new id is made once the request has been sent.
    function newSubmissionId() {
      try {
        if (window.crypto && typeof window.crypto.randomUUID === "function") return window.crypto.randomUUID();
      } catch (e) { /* older browsers */ }
      return "s" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 12);
    }
    var submissionId = newSubmissionId();

    function say(text, tone) {
      if (!status) return;
      status.textContent = text;
      status.setAttribute("data-tone", tone || "");
    }

    function fields() {
      return Array.prototype.filter.call(form.elements, function (el) {
        return el.name && el.name !== "website" && !el.disabled;
      });
    }

    function mark(bad) {
      fields().forEach(function (el) {
        if (bad.indexOf(el.name) >= 0) el.setAttribute("aria-invalid", "true");
        else el.removeAttribute("aria-invalid");
      });
    }

    function service() {
      if (form.getAttribute("data-service")) return form.getAttribute("data-service");
      var picker = form.elements[form.getAttribute("data-service-field") || "topic"];
      var option = picker && picker.selectedOptions && picker.selectedOptions[0];
      return option ? option.getAttribute("data-service") || "" : "";
    }

    function compose() {
      var lines = [];
      var topic = form.elements.topic;
      if (topic && topic.value) lines.push("Topic: " + topic.selectedOptions[0].textContent.trim());
      fields().forEach(function (el) {
        var label = el.getAttribute("data-line");
        var value = String(el.value || "").trim();
        if (label && value) lines.push(label + ": " + (el.tagName === "SELECT" ? el.selectedOptions[0].textContent.trim() : value));
      });
      var message = String(form.elements.message.value || "").trim();
      var text = (lines.length ? lines.join("\n") + "\n\n" : "") + message;
      return text.slice(0, MAX_MESSAGE);
    }

    form.addEventListener("submit", function (event) {
      event.preventDefault();
      if (sending) return;

      var bad = fields().filter(function (el) { return !el.checkValidity(); }).map(function (el) { return el.name; });
      if (bad.length) {
        mark(bad);
        say("Please add " + bad.map(function (n) { return LABELS[n] || n; }).join(", ") + ".", "error");
        var first = form.elements[bad[0]];
        if (first && first.focus) first.focus();
        return;
      }
      mark([]);

      var data = {
        name: form.elements.name.value,
        email: form.elements.email.value,
        phone: form.elements.phone ? form.elements.phone.value : "",
        service: service(),
        message: compose(),
        page: window.location.pathname,
        website: form.elements.website ? form.elements.website.value : "",
        elapsedMs: Date.now() - startedAt,
        submissionId: submissionId,
      };
      if (form.elements.projectType) data.projectType = form.elements.projectType.value;

      sending = true;
      button.disabled = true;
      say("Sending…", "wait");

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
          if (res.status === 200) {
            form.reset();
            startedAt = Date.now();
            submissionId = newSubmissionId();
            say((form.getAttribute("data-success") || "Thank you — your message has been sent. We'll reply personally by e-mail.") +
              (res.json && res.json.confirmation ? " A confirmation is on its way to your inbox." : " We could not send you a confirmation e-mail, but the studio has your message."), "ok");
            return;
          }
          var err = res.json && res.json.error;
          if (res.status === 400 && err && err.fields) {
            var map = { preferredDate: "date", projectType: "projectType" };
            mark(err.fields.map(function (f) { return map[f] || f; }));
            say("Please check " + err.fields.map(function (f) { return LABELS[f] || f; }).join(", ") + ".", "error");
          } else if (res.status === 409 && err && err.code === "REQUEST_IN_PROGRESS") {
            say("Your message is still being sent. Please wait a few seconds before trying again.", "wait");
          } else if (res.status === 429) {
            say("Too many messages. Please try again later or e-mail us at contact@mrkll.com.", "error");
          } else {
            say("Your message could not be sent. Please try again or e-mail us at contact@mrkll.com." + previewReason(res.json), "error");
          }
        });
    });
  }

  // Preview deployments add a value-free reason to server errors (never in Production).
  function previewReason(json) {
    var d = json && json.error && json.error.diagnostic;
    if (!d || !d.reason) return "";
    return " [Preview diagnostic: " + d.reason + (d.providerStatus ? " · HTTP " + d.providerStatus : "") + (d.detail ? " · " + d.detail : "") + "]";
  }
})();
