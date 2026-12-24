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
   3. "Continue on WhatsApp" opens the official MRKLL WhatsApp conversation
      with the request written out; the customer sends it there
      (js/whatsapp.js). Nothing else is sent to our server and no e-mail is
      involved. Nothing is paid. MRKLL confirms availability and terms
      personally.
   Calendar states: Available (free when the page loaded), Unavailable
   (not free), Requested (a request prepared on this device, remembered in
   this browser only — date, start and duration, no personal data). Nothing
   here reserves or blocks a time: opening WhatsApp is not a booking, and a
   request becomes a booking only once MRKLL staff confirm it.
   If availability cannot be loaded, a plain date and time field is shown
   instead, so a request can always be sent. */
(function () {
  "use strict";

  var form = document.getElementById("rentalForm");
  var daysEl = document.getElementById("rtCalendarDays");
  var wa = window.MRKLLWhatsApp;
  if (!form || !daysEl || !wa) return;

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
    slot: null, // { start, end, duration }: always one of the times loaded for that duration
    daysFor: null, // the duration the loaded times (days) belong to
    other: "", // a start time typed by the customer, outside the free times shown
    live: true, // false: availability could not be loaded (fallback fields)
    loading: false,
    request: 0,
  };
  var register = wa.createWhatsAppFlow({ button: el.button, status: el.formStatus, form: form });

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

  // "€74.89" from integer cents (the price VAT included).
  /* The start times on screen belong to one duration. While the times of
     another duration (or month) are being loaded, no time can be chosen,
     and a chosen time is used only if it belongs to the duration chosen
     now, with that duration's length. A time of a previous duration can
     therefore never reach the summary, the price or the message. */
  function timesReady() {
    return state.live && !state.loading && state.daysFor === state.duration;
  }
  function slotNow() {
    var s = state.slot;
    if (!s || state.duration === "day" || s.duration !== state.duration) return null;
    return s.end === addHours(s.start, hoursOf(state.duration)) ? s : null;
  }

  function money(cents) {
    return "€" + (cents / 100).toFixed(2);
  }

  /* Requests prepared on this device (this browser only, never shared;
     only date, start time and duration — no name or contact details). */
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
      var list = sentRequests().filter(function (r) {
        return !(r.date === entry.date && r.start === entry.start && r.duration === entry.duration);
      }).concat([entry]).slice(-12);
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
    } else if (state.live && slotNow()) {
      el.sumTime.textContent = slotNow().start + " – " + slotNow().end;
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
      el.priceNote.textContent = "Fixed price for " + LABEL_FOR[state.duration].toLowerCase() + " — " + wa.vatBreakdown(amount) +
        ". You pay exactly this price; nothing is charged online.";
    } else {
      el.sumPrice.textContent = "On confirmation";
      el.sumPrice.classList.add("is-pending");
      el.priceNote.textContent = "Price confirmed with you before you book.";
    }
    if (register) register.check(); // a changed request withdraws the summary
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
      if (mine) { button.classList.add("requested-day"); label += ", request prepared on this device"; }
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
    // Closed days: an empty dashed track; past days and days beyond the
    // booking window have no data, so no bar (nothing is invented).
    if (day && day.status === "closed" && day.occupancy === "closed") return { cls: "occ-closed", label: null };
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
        "Full day on " + longDate(state.date) + ": choose your start time below." + (dayMine ? " Requested from this device — not reserved until we confirm it on WhatsApp." : "");
      el.slots.appendChild(note);
      return;
    }
    el.slotsNote.textContent = "All times are Barcelona time (CET/CEST). Crossed-out times are not available. The studio closes at " + CLOSE + ".";
    if (state.date && !timesReady()) {
      var wait = document.createElement("p");
      wait.className = "slots-empty";
      wait.setAttribute("data-slots-loading", "");
      wait.textContent = "Loading the start times for " + LABEL_FOR[state.duration].toLowerCase() + "…";
      el.slots.appendChild(wait);
      return;
    }
    var day = state.date && state.days[state.date];
    if (!day) {
      var hint = document.createElement("p");
      hint.className = "slots-empty";
      hint.textContent = "Choose a date to see the start times.";
      el.slots.appendChild(hint);
      return;
    }
    var mine = requestedOn(state.date);
    var shownFor = state.daysFor;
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
      } else {
        // A time requested from this device stays selectable: opening
        // WhatsApp never blocks a time, and the request may not have been sent.
        var chosen = slotNow();
        var on = chosen && chosen.start === slot.start && chosen.end === slot.end;
        b.classList.toggle("active", !!on);
        b.setAttribute("aria-pressed", String(!!on));
        if (requested) {
          b.classList.add("requested");
          b.textContent += " · Requested";
          b.setAttribute("aria-label", slot.start + " to " + slot.end + ", requested from this device, not reserved");
        }
        b.addEventListener("click", function () {
          // A button left from times that are no longer the current ones does nothing.
          if (!timesReady() || shownFor !== state.duration || state.days[state.date] !== day) return;
          state.slot = { start: slot.start, end: slot.end, duration: shownFor };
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
    var forDuration = state.duration;
    state.loading = true;
    el.panel.classList.add("is-loading");
    renderMonthTitle();
    renderSlots(); // the times on screen are no longer choosable while the new ones load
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
        state.daysFor = forDuration;
        r.json.days.forEach(function (day) { state.days[day.date] = day; });
        var chosen = state.date && state.days[state.date];
        if (!chosen || chosen.status !== "available") { state.date = null; state.slot = null; }
        if (state.slot && chosen) {
          // Kept only if the very same time (start AND end) is still free for this duration.
          var still = state.slot.duration === forDuration && chosen.slots.some(function (s) {
            return s.start === state.slot.start && s.end === state.slot.end && s.available;
          });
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
      renderSlots(); // at once: the times of the previous duration leave the screen
      updateSummary();
      if (state.live) load(state.month);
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

  /* ---------- request (WhatsApp) ---------- */

  var LABELS = {
    name: "your name", email: "a valid e-mail", phone: "a valid phone number", message: "a few words about your session (10–" + wa.MAX_NOTES + " characters)",
    preferredDate: "a date", preferredTime: "a start time",
    people: "the number of people (the studio holds up to " + wa.MAX_PEOPLE + ")",
  };

  function formSay(text, tone) {
    el.formStatus.textContent = text;
    el.formStatus.setAttribute("data-tone", tone || "");
    el.formStatus.removeAttribute("data-state");
  }

  function mark(fields) {
    ["name", "email", "phone", "people", "message", "ack"].forEach(function (n) {
      var input = form.elements[n];
      if (fields.indexOf(n) >= 0) input.setAttribute("aria-invalid", "true");
      else input.removeAttribute("aria-invalid");
    });
  }

  function chosenDateTime() {
    if (state.live) {
      if (state.duration === "day") return { date: state.date, time: state.other, end: state.other ? addHours(state.other, FULL_DAY_HOURS) : "", other: false };
      if (slotNow()) return { date: state.date, time: slotNow().start, end: slotNow().end };
      return { date: state.date, time: state.other, end: state.other ? addHours(state.other, hoursOf(state.duration)) : "", other: Boolean(state.other) };
    }
    var t = (el.fallbackTime.value || "").slice(0, 5);
    return { date: el.fallbackDate.value || null, time: t, end: t ? addHours(t, hoursOf(state.duration)) : "" };
  }

  // The request summary shown next to the WhatsApp button.
  function summary() {
    var when = chosenDateTime();
    var r = rates();
    var amount = r && Number(r[state.duration]);
    return [
      ["Service", "Studio rental (self-operated, no engineer)"],
      ["Package", LABEL_FOR[state.duration]],
      ["Date and time", (when.date ? longDate(when.date) : "") + (when.time ? " · " + when.time + " – " + when.end + " (Barcelona time)" +
        (state.duration === "day" || when.other ? ", start time to confirm" : "") : "")],
      ["Duration", hoursOf(state.duration) + " hours"],
      ["Total", amount > 0 ? wa.priceSummary(amount) : "To be confirmed by MRKLL"],
    ];
  }

  // The request as a WhatsApp message, written in plain sentences, with
  // every selection exactly as chosen (also used for the change check).
  var USE_PHRASE = { Recording: "for recording", Production: "for production", Mixing: "for mixing", Other: "for something else (see below)" };
  function compose() {
    var when = chosenDateTime();
    var r = rates();
    var amount = r && Number(r[state.duration]);
    var f = form.elements;
    var people = Number(f.people.value);
    var day = when.date ? wa.longDate(when.date) : "";
    var at = day && when.time ? "on " + day + ", from " + when.time + " to " + when.end + " (Barcelona time)" :
      day ? "on " + day : "";
    var length = state.duration === "day" ? "the full-day rental (" + FULL_DAY_HOURS + " hours)" : "the " + hoursOf(state.duration) + "-hour rental";
    var who = people === 1 ? "for 1 person" : people > 1 ? "for " + people + " people" : "";
    var use = USE_PHRASE[f.use.value] || (f.use.value ? "for " + f.use.value.toLowerCase() : "");
    var first = (at ? "Would it be possible " + at + "? " : "") +
      "That's " + length + [who, use].filter(Boolean).map(function (t) { return ", " + t; }).join("") + ".";
    var check = !when.date ? "" :
      !state.live ? "I couldn't see the availability calendar, so please check whether this time is free." :
      state.duration === "day" ? "Please confirm the start time and that the whole day is free." :
      when.other ? "I typed this start time myself, so please check that it's free." :
      "It showed as free on the website calendar.";
    var price = amount > 0 ? "The price on the website is " + wa.priceSentence(amount) + "." : "The price still needs to be confirmed.";
    return wa.letter({
      opening: "Hi MRKLL! I'd like to rent the studio on my own, without an engineer.",
      paragraphs: [first, check + (check ? " " : "") + price],
      texts: [["About my session", f.message.value, wa.MAX_NOTES]],
      closing: "I understand this is a request and the time is only held once you confirm it. Thanks!",
      name: f.name.value,
      contact: [f.phone.value], // never the e-mail (js/whatsapp.js)
    });
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (form.elements.website && form.elements.website.value) return; // anti-spam field filled in: not a person

    if (state.live && state.loading) {
      formSay("The start times are being updated. Please choose your start time again in a moment.", "error");
      return;
    }
    var when = chosenDateTime();
    var bad = [];
    ["name", "email", "message"].forEach(function (n) { if (!form.elements[n].checkValidity()) bad.push(n); });
    if (!form.elements.phone.checkValidity()) bad.push("phone");
    if (!form.elements.ack.checked) bad.push("ack");
    if (!when.date) bad.push("preferredDate");
    if (!when.time || when.time < OPEN || when.time > latestStart()) bad.push("preferredTime");
    if (wa.peopleProblem(form.elements.people.value)) bad.push("people");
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

    register({ kind: "rental", serviceId: state.duration, date: when.date, time: when.time, people: form.elements.people.value, summary: summary, compose: compose }).then(function (r) {
      if (!r || !r.opened) return; // a second press within a few seconds: ignored
      rememberRequest({ date: when.date, start: when.time || "", duration: state.duration });
      renderDays();
      renderSlots();
    });
  });

  updateSummary();
  load(null);
})();
