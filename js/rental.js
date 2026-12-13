/* MRKLL — Studio Rental request (studio-rental.html).

   Separate from the recording-session checkout (js/booking.js): nothing is
   held, reserved or paid here. The page
   1. reads room availability from GET /api/availability (read-only). The
      room is one shared resource: a start time that is free for a 2, 4 or
      6-hour recording package is free for a rental of the same length.
      Duration → package used for the lookup: 2 h starter, 4 h pro, 6 h and
      full day legend. A full day is 8 hours: its start time (10:00 – 15:00)
      is typed by the customer and confirmed by MRKLL;
   2. shows the approved fixed price of each duration, VAT included
      (data-rates on the form, in cents, written by the site generator from
      the server price catalogue api/_lib/catalog.js);
   3. sends the request to POST /api/contact (service "rental"), e-mailed to
      the studio. MRKLL confirms availability and terms personally.
   Calendar states: Available (free when the page loaded), Unavailable
   (not free), Requested (a request sent from this device, remembered in
   this browser only, until MRKLL confirms it by e-mail). Nothing here
   reserves a time: a request becomes a booking only once it is confirmed.
   If availability cannot be loaded, a plain date and time field is shown
   instead, so a request can always be sent. */
(function () {
  "use strict";

  var form = document.getElementById("rentalForm");
  var daysEl = document.getElementById("rtCalendarDays");
  if (!form || !daysEl) return;

  var PACKAGE_FOR = { "2": "starter", "4": "pro", "6": "legend", day: "legend" };
  var LABEL_FOR = { "2": "2 hours", "4": "4 hours", "6": "6 hours", day: "Full day (8 hours)" };
  var FULL_DAY_HOURS = 8;
  var MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

  var el = {
    panel: document.getElementById("rentalCalendar"),
    durations: Array.prototype.slice.call(document.querySelectorAll("[data-duration]")),
    prev: document.getElementById("rtPrevMonth"),
    next: document.getElementById("rtNextMonth"),
    month: document.getElementById("rtMonthTitle"),
    status: document.getElementById("rtStatus"),
    statusText: document.getElementById("rtStatusText"),
    fallback: document.getElementById("rtFallback"),
    fallbackDate: document.getElementById("rt-date"),
    fallbackTime: document.getElementById("rt-time"),
    times: document.getElementById("rtTimes"),
    slots: document.getElementById("rtTimeSlots"),
    slotsNote: document.getElementById("rtSlotsNote"),
    sumDuration: document.getElementById("rtSumDuration"),
    sumDate: document.getElementById("rtSumDate"),
    sumTime: document.getElementById("rtSumTime"),
    sumPrice: document.getElementById("rtSumPrice"),
    priceNote: document.getElementById("rtPriceNote"),
    formStatus: document.getElementById("rtFormStatus"),
    otherToggle: document.getElementById("rtOtherTime"),
    other: document.getElementById("rtOther"),
    otherTime: document.getElementById("rt-other-time"),
    button: form.querySelector('button[type="submit"]'),
  };

  var state = {
    duration: "4",
    month: null,
    minMonth: null,
    maxMonth: null,
    days: {},
    date: null,
    slot: null, // { start, end }
    other: "", // a start time typed by the customer, outside the free times shown
    live: true, // false: availability could not be loaded (fallback fields)
    loading: false,
    request: 0,
  };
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

  /* ---------- helpers ---------- */

  function rates() {
    try {
      var r = JSON.parse(form.getAttribute("data-rates") || "null");
      return r && typeof r === "object" ? r : null;
    } catch (e) {
      return null;
    }
  }

  var OPEN = "10:00";
  var CLOSE = "23:00";

  function hoursOf(duration) {
    return duration === "day" ? FULL_DAY_HOURS : Number(duration);
  }

  // Latest start for the chosen duration (the studio closes at 23:00).
  function latestStart() {
    return addHours(CLOSE, -hoursOf(state.duration));
  }

  // "€74.90" from integer cents (the price VAT included).
  function money(cents) {
    return "€" + (cents / 100).toFixed(2);
  }

  /* Requests sent from this device (this browser only, never shared). */
  var REQ_KEY = "mrkll.rentalRequests";

  function sentRequests() {
    try {
      var list = JSON.parse(window.localStorage.getItem(REQ_KEY) || "[]");
      var today = new Date().toISOString().slice(0, 10);
      return Array.isArray(list) ? list.filter(function (r) { return r && typeof r.date === "string" && r.date >= today; }) : [];
    } catch (e) {
      return [];
    }
  }

  function rememberRequest(entry) {
    try {
      var list = sentRequests().concat([entry]).slice(-12);
      window.localStorage.setItem(REQ_KEY, JSON.stringify(list));
    } catch (e) { /* private mode: nothing remembered */ }
  }

  function requestedOn(date) {
    return sentRequests().filter(function (r) { return r.date === date; });
  }

  function parseDate(iso) {
    var p = String(iso).split("-");
    return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]));
  }

  function longDate(iso) {
    return parseDate(iso).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  }

  function addHours(time, hours) {
    var p = time.split(":");
    var total = ((+p[0] * 60 + +p[1] + hours * 60) % (24 * 60) + 24 * 60) % (24 * 60);
    return String(Math.floor(total / 60)).padStart(2, "0") + ":" + String(total % 60).padStart(2, "0");
  }

  function say(text) {
    el.status.hidden = !text;
    el.statusText.textContent = text || "";
  }

  /* ---------- summary ---------- */

  function updateSummary() {
    el.sumDuration.textContent = LABEL_FOR[state.duration];
    var date = state.live ? state.date : (el.fallbackDate.value || null);
    el.sumDate.textContent = date ? longDate(date) : "Not selected";
    if (state.duration === "day" && state.live) {
      el.sumTime.textContent = state.other ? state.other + " – " + addHours(state.other, FULL_DAY_HOURS) + " (to confirm)" : "Not selected";
    } else if (state.live && state.slot) {
      el.sumTime.textContent = state.slot.start + " – " + state.slot.end;
    } else if (state.live && state.other) {
      el.sumTime.textContent = state.other + " – " + addHours(state.other, +state.duration) + " (to confirm)";
    } else if (state.live) {
      el.sumTime.textContent = "Not selected";
    } else {
      var t = (el.fallbackTime.value || "").slice(0, 5);
      el.sumTime.textContent = t ? t + " – " + addHours(t, hoursOf(state.duration)) : "Not selected";
    }
    var r = rates();
    var amount = r && Number(r[state.duration]);
    if (amount > 0) {
      el.sumPrice.textContent = money(amount);
      el.sumPrice.classList.remove("is-pending");
      el.priceNote.textContent = "Fixed price for " + LABEL_FOR[state.duration].toLowerCase() + ", VAT included. Nothing is charged until we confirm.";
    } else {
      el.sumPrice.textContent = "On confirmation";
      el.sumPrice.classList.add("is-pending");
      el.priceNote.textContent = "Price confirmed with you before you book.";
    }
  }

  /* ---------- calendar ---------- */

  function renderMonthTitle() {
    if (!state.month) { el.month.innerHTML = "&nbsp;"; return; }
    var p = state.month.split("-");
    el.month.textContent = MONTHS[+p[1] - 1] + " " + p[0];
    el.prev.disabled = state.loading || !state.minMonth || state.month <= state.minMonth;
    el.next.disabled = state.loading || !state.maxMonth || state.month >= state.maxMonth;
  }

  function renderDays() {
    daysEl.textContent = "";
    if (!state.month) return;
    var p = state.month.split("-");
    var first = new Date(Date.UTC(+p[0], +p[1] - 1, 1));
    var lead = (first.getUTCDay() + 6) % 7; // Monday first
    var count = new Date(Date.UTC(+p[0], +p[1], 0)).getUTCDate();
    for (var i = 0; i < lead; i++) {
      var empty = document.createElement("span");
      empty.className = "calendar-empty";
      empty.setAttribute("aria-hidden", "true");
      daysEl.appendChild(empty);
    }
    for (var d = 1; d <= count; d++) {
      var iso = state.month + "-" + String(d).padStart(2, "0");
      var day = state.days[iso];
      var status = day ? day.status : "out_of_range";
      var button = document.createElement("button");
      button.type = "button";
      button.className = "calendar-day";
      button.textContent = String(d);
      button.dataset.date = iso;
      var label = d + " " + MONTHS[+p[1] - 1];
      var mine = requestedOn(iso).length > 0;
      if (mine) { button.classList.add("requested-day"); label += ", your request sent"; }
      var occ = occupancyOf(day);
      if (occ) {
        button.classList.add("has-occ", occ.cls);
        var bar = document.createElement("span");
        bar.className = "occ-bar";
        bar.setAttribute("aria-hidden", "true");
        button.appendChild(bar);
      }
      var occLabel = occ && occ.label ? ", " + occ.label : "";
      if (status === "available") {
        button.setAttribute("aria-label", label + ", available" + occLabel);
        if (iso === state.date) { button.classList.add("active"); button.setAttribute("aria-pressed", "true"); }
        else button.setAttribute("aria-pressed", "false");
      } else {
        button.disabled = true;
        button.classList.add(status === "unavailable" ? "booked-day" : status === "past" ? "past-day" : status === "closed" ? "closed-day" : "future-day");
        button.setAttribute("aria-label", label + (status === "unavailable" ? ", unavailable" : ", not bookable") + occLabel);
      }
      daysEl.appendChild(button);
    }
  }

  // Coarse occupancy level from the API (0–4, "full"); temporary payment
  // holds are never counted. Same wording as js/booking-core.js.
  var OCCUPANCY = {
    0: ["occ-0", "free"], 1: ["occ-1", "low occupancy"], 2: ["occ-2", "moderate occupancy"],
    3: ["occ-3", "high occupancy"], 4: ["occ-4", "nearly full"], full: ["occ-full", "no times left"],
  };
  function occupancyOf(day) {
    if (!day || (day.status !== "available" && day.status !== "unavailable")) return null;
    var v = Object.prototype.hasOwnProperty.call(OCCUPANCY, day.occupancy) ? OCCUPANCY[day.occupancy] : null;
    if (!v) return null;
    var spoken = day.status === "available" || day.occupancy === "full";
    return { cls: v[0], label: spoken ? v[1] : null };
  }

  function renderSlots() {
    el.slots.textContent = "";
    var dayMode = state.duration === "day";
    el.times.hidden = !state.live;
    if (!state.live) return;
    if (el.otherToggle) el.otherToggle.hidden = dayMode || !state.date;
    if (el.other) el.other.hidden = !state.date || (!dayMode && !el.other.classList.contains("is-open"));
    if (el.otherTime) { el.otherTime.min = OPEN; el.otherTime.max = latestStart(); }
    if (el.fallbackTime) { el.fallbackTime.min = OPEN; el.fallbackTime.max = latestStart(); }
    if (dayMode) {
      el.slotsNote.textContent = "A full day is " + FULL_DAY_HOURS + " hours, starting between " + OPEN + " and " + latestStart() +
        " (Barcelona time). Full-day availability is confirmed by MRKLL.";
      var note = document.createElement("p");
      note.className = "slots-empty";
      var dayMine = state.date && requestedOn(state.date).some(function (r) { return r.duration === "day"; });
      note.textContent = !state.date ? "Choose a date to request a full day." :
        "Full day on " + longDate(state.date) + ": choose your start time below." + (dayMine ? " Requested — waiting for our confirmation." : "");
      el.slots.appendChild(note);
      return;
    }
    el.slotsNote.textContent = "All times are Barcelona time (CET/CEST). Crossed-out times are not available. The studio closes at " + CLOSE + ".";
    var day = state.date && state.days[state.date];
    if (!day) {
      var hint = document.createElement("p");
      hint.className = "slots-empty";
      hint.textContent = "Choose a date to see the start times.";
      el.slots.appendChild(hint);
      return;
    }
    var mine = requestedOn(state.date);
    day.slots.forEach(function (slot) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "slot";
      b.textContent = slot.start + " – " + slot.end;
      var requested = slot.available && mine.some(function (r) { return r.start === slot.start && r.duration === state.duration; });
      if (!slot.available) {
        b.disabled = true;
        b.classList.add("unavailable");
        b.setAttribute("aria-label", slot.start + " to " + slot.end + ", unavailable");
      } else if (requested) {
        b.disabled = true;
        b.classList.add("requested");
        b.textContent += " · Requested";
        b.setAttribute("aria-label", slot.start + " to " + slot.end + ", requested by you, waiting for confirmation");
      } else {
        var on = state.slot && state.slot.start === slot.start;
        b.classList.toggle("active", !!on);
        b.setAttribute("aria-pressed", String(!!on));
        b.addEventListener("click", function () {
          state.slot = { start: slot.start, end: slot.end };
          state.other = "";
          if (el.otherTime) el.otherTime.value = "";
          renderSlots();
          updateSummary();
        });
      }
      el.slots.appendChild(b);
    });
  }

  function useFallback() {
    state.live = false;
    el.panel.classList.add("has-problem");
    el.fallback.hidden = false;
    say("Live availability can't be shown right now. Choose a preferred date and start time and we'll confirm availability with you.");
    renderSlots();
    updateSummary();
  }

  function load(month) {
    var id = ++state.request;
    state.loading = true;
    el.panel.classList.add("is-loading");
    renderMonthTitle();
    var url = "/api/availability?package=" + encodeURIComponent(PACKAGE_FOR[state.duration]) + (month ? "&month=" + encodeURIComponent(month) : "");
    fetch(url, { headers: { Accept: "application/json" }, credentials: "same-origin" })
      .then(function (res) { return res.json().catch(function () { return null; }).then(function (json) { return { status: res.status, json: json }; }); })
      .catch(function () { return { status: 0, json: null }; })
      .then(function (r) {
        if (id !== state.request) return; // a newer request replaced this one
        state.loading = false;
        el.panel.classList.remove("is-loading");
        if (r.status !== 200 || !r.json || !Array.isArray(r.json.days)) {
          useFallback();
          return;
        }
        state.month = r.json.month;
        state.minMonth = r.json.minMonth;
        state.maxMonth = r.json.maxMonth;
        state.days = {};
        r.json.days.forEach(function (day) { state.days[day.date] = day; });
        var chosen = state.date && state.days[state.date];
        if (!chosen || chosen.status !== "available") { state.date = null; state.slot = null; }
        if (state.slot && chosen) {
          var still = chosen.slots.some(function (s) { return s.start === state.slot.start && s.available; });
          if (!still) state.slot = null;
        }
        var any = r.json.days.some(function (day) { return day.status === "available"; });
        say(any ? "" : "No free " + LABEL_FOR[state.duration].toLowerCase() + " this month." + (state.month < state.maxMonth ? " Try the next month." : ""));
        renderMonthTitle();
        renderDays();
        renderSlots();
        updateSummary();
      });
  }

  /* ---------- events ---------- */

  el.durations.forEach(function (button) {
    button.addEventListener("click", function () {
      if (button.dataset.duration === state.duration) return;
      state.duration = button.dataset.duration;
      el.durations.forEach(function (b) {
        var on = b === button;
        b.classList.toggle("active", on);
        b.setAttribute("aria-pressed", String(on));
      });
      state.slot = null;
      state.other = "";
      if (el.otherTime) el.otherTime.value = "";
      updateSummary();
      if (state.live) load(state.month);
      else renderSlots();
    });
  });

  daysEl.addEventListener("click", function (event) {
    var button = event.target.closest("button[data-date]");
    if (!button || button.disabled) return;
    state.date = button.dataset.date;
    state.slot = null;
    state.other = "";
    if (el.otherTime) el.otherTime.value = "";
    renderDays();
    renderSlots();
    updateSummary();
    var focus = daysEl.querySelector('[data-date="' + state.date + '"]');
    if (focus) focus.focus();
  });

  el.prev.addEventListener("click", function () { if (state.month > state.minMonth) load(shiftMonth(state.month, -1)); });
  el.next.addEventListener("click", function () { if (state.month < state.maxMonth) load(shiftMonth(state.month, 1)); });

  function shiftMonth(month, delta) {
    var p = month.split("-");
    var d = new Date(Date.UTC(+p[0], +p[1] - 1 + delta, 1));
    return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0");
  }

  [el.fallbackDate, el.fallbackTime].forEach(function (input) { input.addEventListener("input", updateSummary); });

  if (el.otherToggle && el.other && el.otherTime) {
    el.otherToggle.addEventListener("click", function () {
      var open = !el.other.classList.contains("is-open");
      el.other.classList.toggle("is-open", open);
      el.otherToggle.setAttribute("aria-expanded", String(open));
      renderSlots();
      if (open) el.otherTime.focus();
    });
    el.otherTime.addEventListener("input", function () {
      state.other = (el.otherTime.value || "").slice(0, 5);
      if (state.other) state.slot = null;
      renderSlots();
      updateSummary();
    });
  }

  /* ---------- request ---------- */

  var LABELS = {
    name: "your name", email: "a valid e-mail", phone: "a valid phone number", message: "a few words about your session (10+ characters)",
    preferredDate: "a date", preferredTime: "a start time", service: "the service",
  };

  function formSay(text, tone) {
    el.formStatus.textContent = text;
    el.formStatus.setAttribute("data-tone", tone || "");
  }

  function mark(fields) {
    ["name", "email", "phone", "message", "ack"].forEach(function (n) {
      var input = form.elements[n];
      if (fields.indexOf(n) >= 0) input.setAttribute("aria-invalid", "true");
      else input.removeAttribute("aria-invalid");
    });
  }

  function chosenDateTime() {
    if (state.live) {
      if (state.duration === "day") return { date: state.date, time: state.other, end: state.other ? addHours(state.other, FULL_DAY_HOURS) : "", other: false };
      if (state.slot) return { date: state.date, time: state.slot.start, end: state.slot.end };
      return { date: state.date, time: state.other, end: state.other ? addHours(state.other, hoursOf(state.duration)) : "", other: Boolean(state.other) };
    }
    var t = (el.fallbackTime.value || "").slice(0, 5);
    return { date: el.fallbackDate.value || null, time: t, end: t ? addHours(t, hoursOf(state.duration)) : "" };
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (sending) return;

    var when = chosenDateTime();
    var bad = [];
    ["name", "email", "message"].forEach(function (n) { if (!form.elements[n].checkValidity()) bad.push(n); });
    if (!form.elements.phone.checkValidity()) bad.push("phone");
    if (!form.elements.ack.checked) bad.push("ack");
    if (!when.date) bad.push("preferredDate");
    if (!when.time || when.time < OPEN || when.time > latestStart()) bad.push("preferredTime");
    if (bad.length) {
      mark(bad);
      var missing = bad.filter(function (f) { return f !== "ack"; }).map(function (f) {
        return f === "preferredTime" ? "a start time between " + OPEN + " and " + latestStart() : LABELS[f] || f;
      });
      formSay((missing.length ? "Please add " + missing.join(", ") + "." : "") +
        (bad.indexOf("ack") >= 0 ? (missing.length ? " " : "") + "Please tick the box to confirm this is a request." : ""), "error");
      var first = form.elements[bad[0]];
      if (first && first.focus) first.focus();
      else if (bad[0] === "preferredDate" || bad[0] === "preferredTime") el.panel.scrollIntoView({ block: "start" });
      return;
    }
    mark([]);

    var r = rates();
    var amount = r && Number(r[state.duration]);
    var lines = [
      "STUDIO RENTAL REQUEST (self-operated, no engineer)",
      "Duration: " + LABEL_FOR[state.duration],
      "Date: " + longDate(when.date),
      "Time: " + when.time + " – " + when.end + " (Barcelona time)" + (state.duration === "day" ? " — full day, start time to confirm" : ""),
      "People: " + form.elements.people.value,
      "Use: " + form.elements.use.value,
      "Price shown on the website: " + (amount > 0 ? money(amount) + " (VAT included)" : "not shown"),
      "Availability: " + (!state.live ? "not checked (calendar unavailable)" :
        when.other ? "start time typed by the customer, not one of the free times shown: please check" :
        "shown as free on the website when the request was sent"),
      "",
      "Message:",
      form.elements.message.value.trim(),
    ];

    var data = {
      name: form.elements.name.value,
      email: form.elements.email.value,
      phone: form.elements.phone.value,
      service: "rental",
      preferredDate: when.date,
      preferredTime: when.time || "",
      message: lines.join("\n"),
      page: window.location.pathname,
      website: form.elements.website.value,
      elapsedMs: Date.now() - startedAt,
      submissionId: submissionId,
    };

    sending = true;
    el.button.disabled = true;
    formSay("Sending…", "wait");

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
        el.button.disabled = false;
        if (res.status === 200) {
          form.elements.message.value = "";
          form.elements.ack.checked = false;
          startedAt = Date.now();
          submissionId = newSubmissionId();
          rememberRequest({ date: when.date, start: when.time || "", duration: state.duration });
          renderDays();
          renderSlots();
          formSay("Thank you — your request has been sent. It is not a booking yet: we'll reply by e-mail to confirm availability and terms." +
            (res.json && res.json.confirmation ? " A confirmation is on its way to your inbox." : " We could not send you a confirmation e-mail, but the studio has your request."), "ok");
          return;
        }
        var err = res.json && res.json.error;
        if (res.status === 400 && err && err.fields) {
          mark(err.fields);
          formSay("Please check " + err.fields.map(function (f) { return LABELS[f] || f; }).join(", ") + ".", "error");
        } else if (res.status === 409 && err && err.code === "REQUEST_IN_PROGRESS") {
          formSay("Your request is still being sent. Please wait a few seconds before trying again.", "wait");
        } else if (res.status === 429) {
          formSay("Too many requests. Please try again later or e-mail us at contact@mrkll.com.", "error");
        } else {
          formSay("Your request could not be sent. Please try again or e-mail us at contact@mrkll.com." + previewReason(res.json), "error");
        }
      });
  });

  // Preview deployments add a value-free reason to server errors (never in Production).
  function previewReason(json) {
    var d = json && json.error && json.error.diagnostic;
    if (!d || !d.reason) return "";
    return " [Preview diagnostic: " + d.reason + (d.providerStatus ? " · HTTP " + d.providerStatus : "") + (d.detail ? " · " + d.detail : "") + "]";
  }

  updateSummary();
  load(null);
})();
