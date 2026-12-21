/* MRKLL — Contact and Records forms (contact.html, records.html).

   Sent by the customer on WhatsApp, like the booking pages: "Continue on
   WhatsApp" checks the form, then opens the official MRKLL WhatsApp
   conversation with the message written out (js/whatsapp.js,
   createWhatsAppFlow); the customer sends it by pressing Send there.
   Nothing is sent to our server, no e-mail is involved and the page never
   says the message was sent: it cannot know.

   - data-kind="contact" (Contact, MRKLL LIVE and venue enquiries) or
     "records" (artists, rappers, singers, bands, producers, beatmakers).
   - Fields are read by name; fields with data-line="Label" are added to
     the details as "Label: value".
   - Every error is shown in the status area of the form ([data-form-status]),
     never inside a field; the fields keep what the customer typed.
   - contact.html?service=live preselects the service (from the MRKLL LIVE
     page). */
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
    message: "a few words about you and your music (10+ characters)",
    tracks: "a number of tracks between 1 and 100",
    deadline: "a deadline from today on",
    links: "valid links (https://…), up to 5",
    link1: "a valid music link (starting with https://)",
    link2: "a valid second link (starting with https://)",
    budget: "a budget range",
    notes: "shorter notes",
    consent: "your confirmation that you have read the privacy notice (tick the box)",
    role: "your main role",
    genre: "your genre or sound",
    phone: "a valid phone number",
    city: "your city or country",
  };

  // Every link field must be a link the customer typed: never a value left
  // by the browser that points at this website (a Preview or /admin page).
  var LINK_FIELDS = ["link1", "link2", "links"];

  Array.prototype.forEach.call(document.querySelectorAll("form[data-inquiry-form]"), setup);

  function today() {
    var d = new Date();
    var p = function (n) { return (n < 10 ? "0" : "") + n; };
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  }

  function longDate(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
    if (!m) return iso || "";
    var d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    try {
      return d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
    } catch (e) { return iso; }
  }

  function isLink(text) {
    return /^https?:\/\/[^\s/$.?#][^\s]*$/i.test(text);
  }

  function setup(form) {
    var status = form.querySelector("[data-form-status]");
    var button = form.querySelector('button[type="submit"]');
    var kind = form.getAttribute("data-kind") || "contact";
    if (!wa || !status) return;

    if (form.elements.deadline) form.elements.deadline.setAttribute("min", today());

    // Drop a value the browser restored into a link field that is not a
    // link of the customer's own (e.g. this site's address).
    LINK_FIELDS.forEach(function (name) {
      var el = form.elements[name];
      if (el && el.value && el.value.indexOf(window.location.host) >= 0) el.value = "";
    });

    // contact.html?service=live → "Live performance" preselected.
    try {
      var wanted = new URLSearchParams(window.location.search).get("service");
      var select = form.elements.service;
      if (wanted && select && select.tagName === "SELECT" && !select.value) {
        Array.prototype.forEach.call(select.options, function (o) { if (o.value === wanted) select.value = wanted; });
      }
    } catch (e) { /* old browsers: nothing preselected */ }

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
      if (form.elements.links) return value("links").split(/\s+/).filter(Boolean);
      return [value("link1"), value("link2")].filter(Boolean);
    }

    function invalid() {
      var bad = fields().filter(function (el) { return !el.checkValidity(); }).map(function (el) { return el.name; });
      if (form.elements.links) {
        var list = links();
        if ((list.length > 5 || list.some(function (l) { return !isLink(l); })) && bad.indexOf("links") < 0) bad.push("links");
      }
      ["link1", "link2"].forEach(function (n) {
        var v = value(n);
        if (v && !isLink(v) && bad.indexOf(n) < 0) bad.push(n);
      });
      var deadline = value("deadline");
      if (deadline && deadline < today() && bad.indexOf("deadline") < 0) bad.push("deadline");
      return bad;
    }

    // The [label, value] lines of the message and of the on-page summary.
    function details() {
      var rows = [];
      if (kind === "records") {
        rows.push(["Name", value("name")], ["Email", value("email")], ["Role", chosen("role")], ["Genre", value("genre")],
          ["Phone", value("phone")], ["City", value("city")], ["Music now", chosen("stage")]);
      } else {
        rows.push(["Name", value("name")], ["Email", value("email")], ["Artist / Company", value("artist")],
          ["Instagram", value("instagram")], ["Service", chosen("service")], ["Tracks", value("tracks")],
          ["Deadline", value("deadline") ? longDate(value("deadline")) : ""], ["Budget", chosen("budget")]);
      }
      return rows.filter(function (r) { return r[1]; });
    }

    function compose() {
      var list = links();
      var records = kind === "records";
      var spec = {
        greeting: records ? "Hello MRKLL Records, I would like to introduce myself and my music:" : "Hello MRKLL, I would like to get in touch about the following:",
        heading: records ? "Records submission" : "Enquiry",
        title: records ? (chosen("role") || "Artist") : (chosen("service") || "General enquiry"),
        details: details(),
        texts: [[records ? "About me and my music" : "Project description", records ? value("message") : value("description")],
          [list.length > 1 ? "Links" : "Link", list.join("\n")]],
        notes: value("notes"),
        closing: "Sent from the " + (records ? "Records" : "Contact") + " page of the MRKLL website.",
      };
      return wa.message(spec);
    }

    function summary() {
      var rows = details().slice(0, kind === "records" ? 3 : 5);
      var list = links();
      if (list.length) rows.push([list.length > 1 ? "Links" : "Link", list.join(" · ")]);
      return rows;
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
