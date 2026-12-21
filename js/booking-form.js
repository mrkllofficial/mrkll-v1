/* MRKLL — project request form (booking.html).
   Two steps (js/whatsapp.js): the request is registered on the server
   (service and preferred date/time only — no name, contact details or
   notes) and gets a reference; then the customer opens WhatsApp Business
   from the link shown and presses Send there. Nothing is paid and no time
   is reserved: MRKLL replies and confirms personally. */
(function () {
  "use strict";

  var form = document.getElementById("bookingRequestForm");
  var wa = window.MRKLLWhatsApp;
  if (!form || !wa) return;
  var status = document.getElementById("bookingFormStatus");
  var button = form.querySelector('button[type="submit"]');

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

  // Mixing & Mastering are requested on their own pages (order.html):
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
    message: "a few words about your project (10–" + wa.MAX_NOTES + " characters)",
  };

  function say(text, tone) {
    status.textContent = text;
    status.setAttribute("data-tone", tone || "");
    status.removeAttribute("data-state");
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

  function optionText(el) {
    return el && !el.disabled && el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].textContent.trim() : "";
  }

  // "2026-12-19" -> "Sat 19 Dec 2026"
  function longDate(iso) {
    var p = String(iso || "").split("-");
    if (p.length !== 3) return "";
    return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  }

  // The final request summary, shown with the reference once registered.
  function summary() {
    var f = form.elements;
    var date = f.preferredDate.value;
    var time = String(f.preferredTime.value || "").slice(0, 5);
    return [
      ["Service", select && select.value ? optionText(select) : ""],
      ["Package", optionText(offer)],
      ["Date and time", date ? longDate(date) + (time ? " · " + time + " (Barcelona time, preferred)" : " (preferred)") : "Flexible"],
      ["Total", "Quoted by MRKLL before anything is agreed"],
    ];
  }

  // The complete request — e-mailed to the MRKLL team (and written out for
  // WhatsApp only if it cannot be sent) — with the given
  // reference (wa.PENDING_REF when there is none yet).
  function spec(ref) {
    var f = form.elements;
    var serviceText = select && select.value ? optionText(select) : "";
    var opt = optionText(offer);
    var date = f.preferredDate.value;
    var time = String(f.preferredTime.value || "").slice(0, 5); // some browsers add seconds
    var name = f.name.value, email = f.email.value, phone = f.phone.value, notes = f.message.value;
    return {
      title: "Project request",
      reference: ref || wa.PENDING_REF,
      details: [
        ["Service", serviceText],
        ["Option", opt],
        ["Project type", f.projectType.value],
        ["Preferred date", date ? longDate(date) : "Flexible"],
        ["Preferred time", time ? time + " (Barcelona time)" : "Flexible"],
      ],
      contact: [["Name", name], ["Email", email], ["Phone", phone]],
      notes: notes,
    };
  }

  // The same request as text (the WhatsApp fallback, and the change check).
  function compose(ref) {
    return wa.message(spec(ref));
  }

  var register = wa.createRequestFlow({ button: button, status: status, form: form });

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (form.elements.website && form.elements.website.value) return; // anti-spam field filled in: not a person

    var bad = localCheck();
    if (bad.length) {
      mark(bad);
      say("Please add " + bad.map(function (f) { return LABELS[f] || f; }).join(", ") + ".", "error");
      return;
    }
    mark([]);
    var f = form.elements;
    var date = f.preferredDate.value;
    register({
      kind: "project",
      serviceId: select.value,
      date: date,
      time: date ? String(f.preferredTime.value || "").slice(0, 5) : "",
      summary: summary, spec: spec, compose: compose,
    });
  });
})();
