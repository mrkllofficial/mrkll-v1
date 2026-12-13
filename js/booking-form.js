/* MRKLL — project request form (booking.html).
   Sends the form to /api/contact (e-mailed to the studio). Keeps the
   page's existing look: only the status line under the button changes. */
(function () {
  "use strict";

  var form = document.getElementById("bookingRequestForm");
  if (!form) return;
  var status = document.getElementById("bookingFormStatus");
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

  // booking.html?service=recording&offer=pro (request links on the
  // Recording page and calendar) preselects the service and its option.
  var select = form.elements.service;
  var offer = form.elements.offer;
  var offerField = document.getElementById("bf-offer-field");

  // The option list only offers what fits the chosen service.
  // The same option (e.g. "stems") exists for several services, so options
  // are selected as elements, never through offer.value.
  function pickOffer(value) {
    var match = null;
    Array.prototype.forEach.call(offer.options, function (o) {
      if (!match && !o.disabled && o.value === value) match = o;
    });
    if (match) match.selected = true;
    return Boolean(match);
  }

  function syncOffer() {
    if (!offer || !offerField) return;
    var service = select.value;
    var previous = offer.selectedOptions[0] ? offer.selectedOptions[0].value : "";
    var first = null;
    Array.prototype.forEach.call(offer.options, function (o) {
      var fits = o.getAttribute("data-for") === service;
      o.hidden = !fits;
      o.disabled = !fits;
      if (fits && !first) first = o;
    });
    offerField.hidden = !first;
    offer.disabled = !first;
    if (first && !pickOffer(previous)) first.selected = true;
  }

  // Mixing & Mastering are now ordered and paid online on their own pages:
  // old links (booking.html?service=mixing&offer=stems…) go there.
  var LEGACY = {
    "mixing:beat-vocals": "mixing-beat-vocals.html", "mixing:stems": "mixing-full-stems.html",
    "mixmaster:beat-vocals": "mixing-beat-vocals.html#buy", "mixmaster:stems": "mixing-full-stems.html#buy",
    "mastering:standard": "mastering.html#buy", "mastering:": "mastering.html", "mixmaster:": "mixing.html#order",
  };
  try {
    var legacy = new URLSearchParams(window.location.search);
    var target = LEGACY[(legacy.get("service") || "") + ":" + (legacy.get("offer") || "")];
    if (target) { window.location.replace(target); return; }
  } catch (e) { /* stay on the request form */ }

  try {
    var params = new URLSearchParams(window.location.search);
    var wanted = params.get("service");
    if (wanted && select && Array.prototype.some.call(select.options, function (o) { return o.value === wanted; })) {
      select.value = wanted;
    }
    syncOffer();
    var wantedOffer = params.get("offer");
    if (wantedOffer && offer) pickOffer(wantedOffer);
  } catch (e) { /* old browsers: no preselection */ }
  if (select) select.addEventListener("change", syncOffer);

  var LABELS = {
    name: "your name", email: "a valid e-mail", phone: "a valid phone number", service: "a service",
    projectType: "a project type", preferredDate: "a valid date", preferredTime: "a valid time",
    message: "a few words about your project (10+ characters)",
  };

  function say(text, tone) {
    status.textContent = text;
    status.setAttribute("data-tone", tone || "");
  }

  function mark(fields) {
    Array.prototype.forEach.call(form.elements, function (el) {
      if (!el.name) return;
      var bad = fields.indexOf(el.name) >= 0;
      if (bad) el.setAttribute("aria-invalid", "true");
      else el.removeAttribute("aria-invalid");
    });
    var first = form.elements[fields[0]];
    if (first && first.focus) first.focus();
  }

  function localCheck() {
    var bad = [];
    ["name", "email", "service", "message"].forEach(function (n) {
      if (!form.elements[n].checkValidity()) bad.push(n);
    });
    ["phone", "preferredDate", "preferredTime"].forEach(function (n) {
      if (!form.elements[n].checkValidity()) bad.push(n);
    });
    return bad;
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (sending) return;

    var bad = localCheck();
    if (bad.length) {
      mark(bad);
      say("Please add " + bad.map(function (f) { return LABELS[f] || f; }).join(", ") + ".", "error");
      return;
    }
    mark([]);

    var data = {};
    Array.prototype.forEach.call(form.elements, function (el) {
      if (el.name) data[el.name] = el.value;
    });
    data.preferredTime = String(data.preferredTime || "").slice(0, 5); // some browsers add seconds
    // The chosen option (e.g. "Full stems") leads the message the studio receives.
    if (offer && !offer.disabled && offer.selectedOptions[0]) {
      data.message = "Option: " + offer.selectedOptions[0].textContent.trim() + "\n\n" + String(data.message || "").trim();
    }
    delete data.offer;
    data.page = window.location.pathname;
    data.elapsedMs = Date.now() - startedAt;
    data.submissionId = submissionId;

    sending = true;
    button.disabled = true;
    say("Sending…", "wait");

    fetch(form.getAttribute("action"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(data),
    })
      .then(function (res) {
        return res.json().catch(function () { return null; }).then(function (json) { return { status: res.status, json: json }; });
      })
      .catch(function () { return { status: 0, json: null }; })
      .then(function (r) {
        sending = false;
        button.disabled = false;
        if (r.status === 200) {
          form.reset();
          syncOffer();
          startedAt = Date.now();
          submissionId = newSubmissionId();
          say("Thank you — your request has been sent. We'll reply personally by e-mail." +
            (r.json && r.json.confirmation ? " A confirmation is on its way to your inbox." : " We could not send you a confirmation e-mail, but the studio has your request."), "ok");
          return;
        }
        var err = r.json && r.json.error;
        if (r.status === 400 && err && err.fields) {
          mark(err.fields);
          say("Please check " + err.fields.map(function (f) { return LABELS[f] || f; }).join(", ") + ".", "error");
        } else if (r.status === 409 && err && err.code === "REQUEST_IN_PROGRESS") {
          say("Your request is still being sent. Please wait a few seconds before trying again.", "wait");
        } else if (r.status === 429) {
          say("Too many requests. Please try again later or e-mail us at contact@mrkll.com.", "error");
        } else {
          say("Your request could not be sent. Please try again or e-mail us at contact@mrkll.com." + previewReason(r.json), "error");
        }
      });
  });

  // Preview deployments add a value-free reason to server errors (never in Production).
  function previewReason(json) {
    var d = json && json.error && json.error.diagnostic;
    if (!d || !d.reason) return "";
    return " [Preview diagnostic: " + d.reason + (d.providerStatus ? " · HTTP " + d.providerStatus : "") + (d.detail ? " · " + d.detail : "") + "]";
  }
})();
