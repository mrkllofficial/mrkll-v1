/* MRKLL — Contact form (contact.html): service enquiries on WhatsApp.

   "Continue on WhatsApp" checks the form, then opens the official MRKLL
   WhatsApp conversation with the enquiry written out as a normal message
   (js/whatsapp.js, createWhatsAppFlow); the customer sends it by pressing
   Send there. Nothing is sent to our server, no e-mail is involved and the
   page never says the message was sent: it cannot know.

   Proposals (Records, LIVE, venues, collaborations) are not handled here:
   they go to the Request a Project page (booking.html).

   - Every error is shown in the status area of the form ([data-form-status]),
     never inside a field; the fields keep what the customer typed.
   - contact.html?service=mixing (etc.) preselects the service. */
(function () {
  "use strict";

  var wa = window.MRKLLWhatsApp;

  var LABELS = {
    name: "your name",
    email: "a valid e-mail",
    artist: "a shorter artist or company name",
    instagram: "a valid Instagram handle",
    service: "a service",
    description: "a project description (10+ characters)",
    tracks: "a number of tracks between 1 and 100",
    deadline: "a deadline from today on",
    links: "valid links (https://…), up to 5",
    budget: "a budget range",
    notes: "shorter notes",
    consent: "your confirmation that you have read the privacy notice (tick the box)",
  };

  // Every link field must be a link the customer typed: never a value left
  // by the browser that points at this website (a Preview or /admin page).
  var LINK_FIELDS = ["links"];

  Array.prototype.forEach.call(document.querySelectorAll("form[data-inquiry-form]"), setup);

  function today() {
    var d = new Date();
    var p = function (n) { return (n < 10 ? "0" : "") + n; };
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  }

  function isLink(text) {
    return /^https?:\/\/[^\s/$.?#][^\s]*$/i.test(text);
  }

  function setup(form) {
    var status = form.querySelector("[data-form-status]");
    var button = form.querySelector('button[type="submit"]');
    if (!wa || !status) return;

    if (form.elements.deadline) form.elements.deadline.setAttribute("min", today());

    // Drop a value the browser restored into a link field that is not a
    // link of the customer's own (e.g. this site's address).
    LINK_FIELDS.forEach(function (name) {
      var el = form.elements[name];
      if (el && el.value && el.value.indexOf(window.location.host) >= 0) el.value = "";
    });

    // contact.html?service=mixing → "Mixing" preselected.
    try {
      var wanted = new URLSearchParams(window.location.search).get("service");
      var select = form.elements.service;
      if (wanted && select && select.tagName === "SELECT" && !select.value) {
        Array.prototype.forEach.call(select.options, function (o) { if (o.value === wanted) select.value = wanted; });
      }
    } catch (e) { /* old browsers: nothing preselected */ }

    // contact.html?service=recording&package=pro (from the Recording
    // calendar: another date or time) keeps the package in the message.
    var PACKAGES = { starter: "Recording Starter", pro: "Recording Pro", legend: "Recording Legend" };
    var fromPackage = "";
    try { fromPackage = PACKAGES[new URLSearchParams(window.location.search).get("package")] || ""; } catch (e) { /* none */ }

    var send = wa.createWhatsAppFlow({ button: button, status: status, form: form });

    function say(text, tone) {
      status.textContent = text;
      status.removeAttribute("data-state");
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

    // The visible text of a select's chosen option ("" when none).
    function chosen(name) {
      var el = form.elements[name];
      if (!el || el.tagName !== "SELECT" || !el.value) return "";
      return el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].textContent.trim() : el.value;
    }

    function links() {
      return value("links").split(/\s+/).filter(Boolean);
    }

    function invalid() {
      var bad = fields().filter(function (el) { return !el.checkValidity(); }).map(function (el) { return el.name; });
      if (form.elements.links) {
        var list = links();
        if ((list.length > 5 || list.some(function (l) { return !isLink(l); })) && bad.indexOf("links") < 0) bad.push("links");
      }
      var deadline = value("deadline");
      if (deadline && deadline < today() && bad.indexOf("deadline") < 0) bad.push("deadline");
      return bad;
    }

    // What the customer is writing about, as part of a sentence.
    var ABOUT = {
      recording: "a recording session", rental: "renting the studio", mixing: "mixing",
      mastering: "mastering", mixmaster: "mixing and mastering", content: "content creation",
      records: "MRKLL Records services", clothing: "MRKLL Clothing", press: "a press request",
    };

    // The optional details, as [label, value] (empty ones left out).
    function details() {
      return [["Package", value("service") === "recording" ? fromPackage : ""], ["Artist / company", value("artist")], ["Instagram", value("instagram")],
        ["Number of tracks", value("tracks")], ["Deadline", value("deadline") ? wa.longDate(value("deadline")) : ""],
        ["Budget", chosen("budget")]].filter(function (r) { return r[1]; });
    }

    // The enquiry as a WhatsApp message: the customer's own description
    // first, then the details they gave (also used for the change check).
    function compose() {
      var service = value("service");
      var about = ABOUT[service] || (service && service !== "other" ? chosen("service").toLowerCase() : "");
      var list = links();
      return wa.letter({
        opening: about ? "Hi MRKLL! I'm getting in touch about " + about + "." : "Hi MRKLL! I'm getting in touch with a question.",
        body: value("description"),
        facts: { heading: "A few details", rows: details() },
        texts: [[list.length > 1 ? "Links" : "Link", list.join("\n")], ["Notes", value("notes"), wa.MAX_NOTES]],
        closing: "Thanks, I look forward to hearing from you.",
        name: value("name"), // no e-mail in the message (js/whatsapp.js)
      });
    }

    function summary() {
      var rows = [["Name", value("name")], ["Email", value("email")], ["Service", chosen("service")]].concat(details().slice(0, 2));
      var list = links();
      if (list.length) rows.push([list.length > 1 ? "Links" : "Link", list.join(" · ")]);
      return rows.filter(function (r) { return r[1]; });
    }

    form.addEventListener("submit", function (event) {
      event.preventDefault();
      if (form.elements.website && form.elements.website.value) return; // filled by a bot

      var bad = invalid();
      if (bad.length) {
        mark(bad);
        say("Please add " + bad.map(function (n) { return LABELS[n] || n; }).join(", ") + ".", "error");
        var first = form.elements[bad[0]];
        if (first && first.focus) first.focus();
        return;
      }
      mark([]);
      // Synchronous: WhatsApp opens from the customer's own press.
      send({
        summary: summary,
        compose: compose,
        lead: "Nothing is booked or agreed by sending it: MRKLL replies to you personally.",
      });
    });

    // Ticking the box (or fixing a field) clears its error mark at once.
    form.addEventListener("change", function (event) {
      var el = event.target;
      if (el && el.getAttribute && el.getAttribute("aria-invalid") === "true" && el.checkValidity()) {
        el.removeAttribute("aria-invalid");
        if (status.getAttribute("data-tone") === "error" && !form.querySelector('[aria-invalid="true"]')) say("", "");
      }
    });
  }
})();
