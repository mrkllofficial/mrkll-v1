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

  // booking.html?service=mastering (CTA on the Mastering page) preselects the service.
  try {
    var wanted = new URLSearchParams(window.location.search).get("service");
    var select = form.elements.service;
    if (wanted && select && Array.prototype.some.call(select.options, function (o) { return o.value === wanted; })) {
      select.value = wanted;
    }
  } catch (e) { /* old browsers: no preselection */ }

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
    data.page = window.location.pathname;
    data.elapsedMs = Date.now() - startedAt;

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
          startedAt = Date.now();
          say("Thank you — your request has been sent. We'll contact you within 24 hours.", "ok");
          return;
        }
        var err = r.json && r.json.error;
        if (r.status === 400 && err && err.fields) {
          mark(err.fields);
          say("Please check " + err.fields.map(function (f) { return LABELS[f] || f; }).join(", ") + ".", "error");
        } else if (r.status === 429) {
          say("Too many requests. Please try again later or e-mail us at contact@mrkll.com.", "error");
        } else {
          say("Your request could not be sent. Please try again or e-mail us at contact@mrkll.com.", "error");
        }
      });
  });
})();
