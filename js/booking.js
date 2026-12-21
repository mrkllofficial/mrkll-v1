/* =====================================================================
   MRKLL — Recording session request (checkout.html): real availability,
   then a booking request confirmed on WhatsApp.
     GET  /api/availability   calendar + package (price, duration, VAT)
     POST /api/release-hold   only to release a hold left by the former
                              online checkout in this browser
   No payment is taken and no time is held. Two steps (js/whatsapp.js):
     POST /api/contact?op=request  registers the request (package, date,
                              time — no name, contact details or notes)
                              and returns its reference MRK-R-…
   then the customer opens WhatsApp Business from the link shown and
   presses Send there. Only MRKLL staff confirm a booking. Prices, durations and
   rules always come from the server.
   ===================================================================== */
(function () {
  "use strict";

  var core = window.MRKLLBookingCore;
  var wa = window.MRKLLWhatsApp;
  var calendar = document.getElementById("calendarDays");
  if (!core || !wa || !calendar) return;

  var HOLD_KEY = "mrkll.bookingHold";
  var REQUEST_TIMEOUT_MS = 15000;

  var el = {
    panel: document.querySelector(".calendar-panel"),
    monthTitle: document.getElementById("monthTitle"),
    prev: document.getElementById("prevMonth"),
    next: document.getElementById("nextMonth"),
    slots: document.getElementById("timeSlots"),
    packageName: document.getElementById("package-name"),
    duration: document.getElementById("package-duration"),
    price: document.getElementById("package-price"),
    date: document.getElementById("selected-date"),
    session: document.getElementById("session-time"),
    button: document.getElementById("continueBtn") || document.querySelector(".summary-card .btn"),
    message: document.getElementById("bookingMessage"),
    status: document.getElementById("calendarStatus"),
    statusText: document.getElementById("calendarStatusText"),
    statusDetail: document.getElementById("calendarStatusDetail"),
    retry: document.getElementById("calendarRetry"),
    contact: document.getElementById("calendarContact"),
    requestLink: document.getElementById("requestSessionLink"),
    vat: document.getElementById("package-vat"),
    packageButtons: Array.prototype.slice.call(document.querySelectorAll("[data-package]")),
    form: document.getElementById("recordingRequestForm"),
    formStatus: document.getElementById("requestStatus"),
  };

  var state = {
    packageId: core.parsePackage(new URLSearchParams(window.location.search).get("package")),
    pkg: null,
    month: null,
    minMonth: null,
    maxMonth: null,
    days: [],
    selectedDate: null,
    selectedSlot: null,
    loadSeq: 0,
    loading: false,
    submitting: false, // never true now: nothing is sent to the server
    problem: null, // { kind, message, retry } when the availability could not be loaded
  };
  var defaultPackageName = el.packageName ? el.packageName.textContent.trim() : "Recording Session";

  /* ---------------- helpers ---------------- */

  function storageGet() {
    try {
      var raw = window.sessionStorage.getItem(HOLD_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }
  function storageClear() {
    try { window.sessionStorage.removeItem(HOLD_KEY); } catch (e) { /* ignore */ }
  }

  // fetch with timeout; network problems become { status: 0 }.
  function request(url, options) {
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, REQUEST_TIMEOUT_MS) : null;
    var opts = Object.assign({ headers: {} }, options || {});
    if (controller) opts.signal = controller.signal;
    return fetch(url, opts)
      .then(function (res) {
        return res.json().catch(function () { return null; }).then(function (json) {
          return { status: res.status, json: json };
        });
      })
      .catch(function () { return { status: 0, json: null }; })
      .then(function (result) {
        if (timer) clearTimeout(timer);
        return result;
      });
  }

  function postJson(url, body, extra) {
    return request(url, Object.assign({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      credentials: "same-origin",
    }, extra || {}));
  }

  function showMessage(text, tone) {
    if (!el.message) return;
    if (!text) {
      el.message.hidden = true;
      el.message.textContent = "";
      return;
    }
    el.message.textContent = text;
    el.message.className = "booking-message" + (tone === "info" ? " info" : "");
    el.message.hidden = false;
  }

  function setLoading(on) {
    state.loading = on;
    if (el.panel) {
      el.panel.classList.toggle("is-loading", on);
      el.panel.setAttribute("aria-busy", on ? "true" : "false");
    }
  }

  function setUrlPackage(packageId) {
    try {
      var url = new URL(window.location.href);
      url.searchParams.set("package", packageId);
      url.searchParams.delete("cancelled");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    } catch (e) { /* ignore */ }
  }

  /* ---------------- holds ---------------- */

  // Releases a hold left in this browser by the former online checkout, if
  // any. The WhatsApp request itself never creates a hold.
  function releaseStoredHold() {
    var hold = storageGet();
    if (!hold || !hold.bookingId || !hold.releaseToken) return Promise.resolve(false);
    storageClear();
    return postJson("/api/release-hold", { bookingId: hold.bookingId, releaseToken: hold.releaseToken }, { keepalive: true })
      .then(function (r) { return Boolean(r.json && r.json.released); });
  }

  /* ---------------- rendering ---------------- */

  function renderPackage() {
    el.packageButtons.forEach(function (b) {
      var active = b.getAttribute("data-package") === state.packageId;
      b.classList.toggle("active", active);
      b.setAttribute("aria-pressed", active ? "true" : "false");
      b.disabled = state.submitting;
    });
    if (!state.pkg) {
      // Never show a price or a duration the server has not confirmed.
      el.packageName.textContent = defaultPackageName;
      el.duration.textContent = "—";
      el.price.textContent = "—";
      return;
    }
    el.packageName.textContent = state.pkg.name;
    el.duration.textContent = core.formatDuration(state.pkg.durationMinutes);
    el.price.textContent = core.formatPrice(state.pkg.priceCents, state.pkg.currency);
    // The price already includes VAT: show the VAT it contains (from the server).
    if (el.vat) el.vat.textContent = core.vatNote(state.pkg);
  }

  function renderNav() {
    if (el.monthTitle && state.month) el.monthTitle.textContent = core.monthLabel(state.month);
    var blocked = state.submitting || state.loading || Boolean(state.problem) || !state.month;
    if (el.prev) el.prev.disabled = blocked || state.month <= state.minMonth;
    if (el.next) el.next.disabled = blocked || state.month >= state.maxMonth;
  }

  function renderDays() {
    calendar.innerHTML = "";
    if (!state.days.length) return;
    for (var i = 0; i < core.leadingBlanks(state.days[0].date); i++) {
      var empty = document.createElement("div");
      empty.className = "calendar-empty";
      calendar.appendChild(empty);
    }
    state.days.forEach(function (day) {
      var view = core.dayView(day);
      var cell = document.createElement("button");
      cell.type = "button";
      cell.className = ["calendar-day"].concat(view.classes).join(" ");
      cell.textContent = String(Number(day.date.slice(8)));
      cell.setAttribute("data-date", day.date);
      cell.setAttribute("aria-label", view.ariaLabel);
      if (view.occupancy) {
        var bar = document.createElement("span");
        bar.className = "occ-bar";
        bar.setAttribute("aria-hidden", "true");
        cell.appendChild(bar);
      }
      cell.disabled = !view.selectable || state.submitting;
      if (day.date === state.selectedDate) {
        cell.classList.add("active");
        cell.setAttribute("aria-pressed", "true");
      }
      if (view.selectable) {
        cell.addEventListener("click", function () { selectDate(day.date); });
      }
      calendar.appendChild(cell);
    });
  }

  function selectedDay() {
    for (var i = 0; i < state.days.length; i++) {
      if (state.days[i].date === state.selectedDate) return state.days[i];
    }
    return null;
  }

  function renderSlots() {
    el.slots.innerHTML = "";
    var day = selectedDay();
    if (!day) {
      var hint = document.createElement("p");
      hint.className = "slots-empty";
      hint.textContent = state.loading ? "Loading available times…" : "Select a date to see the available times.";
      el.slots.appendChild(hint);
      return;
    }
    day.slots.forEach(function (slot) {
      var view = core.slotView(slot);
      var b = document.createElement("button");
      b.type = "button";
      b.className = ["slot"].concat(view.classes).join(" ");
      b.textContent = slot.start;
      b.setAttribute("data-start", slot.start);
      b.setAttribute("aria-label", view.ariaLabel);
      b.disabled = !view.selectable || state.submitting;
      if (state.selectedSlot && state.selectedSlot.start === slot.start) {
        b.classList.add("active");
        b.setAttribute("aria-pressed", "true");
      }
      if (view.selectable) {
        b.addEventListener("click", function () { selectSlot(slot); });
      }
      el.slots.appendChild(b);
    });
  }

  function renderSummary() {
    el.date.textContent = state.selectedDate ? core.dateLabel(state.selectedDate) : "Not selected";
    el.session.textContent = state.selectedSlot ? core.sessionLabel(state.selectedSlot) : "Not selected";
    if (el.button && el.button.getAttribute("aria-busy") !== "true") {
      el.button.disabled = state.loading || !state.pkg || !state.selectedDate || !state.selectedSlot;
    }
    if (register) register.check(); // a changed request withdraws the final step
  }

  // Calendar state, shown in the calendar itself:
  //   loading → ready | empty (no bookable date this month) | error | config
  function calendarState() {
    if (state.problem) return state.problem.kind === "config" ? "config" : "error";
    if (state.loading) return "loading";
    if (!state.days.length) return "loading";
    if (core.hasAvailableDay(state.days)) return "ready";
    return "empty";
  }

  function renderStatus() {
    var name = calendarState();
    var text = "";
    if (state.problem) {
      text = state.problem.message;
    } else if (name === "loading") {
      text = "Loading availability…";
    } else if (name === "empty") {
      text = "No available dates in " + core.monthLabel(state.month) + "." +
        (state.month < state.maxMonth ? " Please try the next month, or send us a request for the date you need." : " Send us a request for the date you need.");
    }
    if (el.panel) {
      el.panel.setAttribute("data-state", name);
      el.panel.classList.toggle("has-problem", Boolean(state.problem));
    }
    if (!el.status) return;
    el.status.hidden = !text;
    el.status.className = "calendar-status booking-message" + (state.problem ? "" : " info");
    el.statusText.textContent = text;
    if (el.statusDetail) {
      var diagnostic = state.problem && state.problem.diagnostic;
      el.statusDetail.textContent = diagnostic || "";
      el.statusDetail.hidden = !diagnostic;
    }
    if (el.retry) el.retry.hidden = !(state.problem && state.problem.retry);
    if (el.contact) {
      // No dead end: when no date is free, or online booking is paused,
      // the button leads to the request form for this package.
      var ask = name === "empty" || Boolean(state.problem && state.problem.request);
      el.contact.hidden = !((state.problem && !state.problem.retry) || ask);
      el.contact.href = ask ? requestHref() : "contact.html";
      el.contact.textContent = ask ? "REQUEST A SESSION" : "CONTACT US";
    }
    if (el.requestLink) el.requestLink.href = requestHref();
  }

  // The request form, with the package chosen here preselected: for a date
  // or time not offered online. A request is never a booking until confirmed.
  function requestHref() {
    return "booking.html?service=recording&offer=" + encodeURIComponent(state.packageId) + "#bookingRequestForm";
  }

  function render() {
    renderStatus();
    renderPackage();
    renderNav();
    renderDays();
    renderSlots();
    renderSummary();
  }

  /* ---------------- data ---------------- */

  // Loads one month. Out-of-order responses (fast clicks) are ignored.
  function loadMonth(month, options) {
    var keepSelection = options && options.keepSelection;
    var seq = ++state.loadSeq;
    state.problem = null;
    setLoading(true);
    render();
    var url = "/api/availability?package=" + encodeURIComponent(state.packageId) + (month ? "&month=" + encodeURIComponent(month) : "");
    return request(url).then(function (r) {
      if (seq !== state.loadSeq) return;
      setLoading(false);
      if (r.status === 200 && r.json && r.json.package && (r.json.package.requestable === false
          || (r.json.package.requestable === undefined && r.json.package.bookableOnline === false))) {
        // The stored package no longer matches the published one in a way
        // that changes the availability (length), or online payments are on
        // and the stored price differs: no calendar, a request form instead.
        // A price-only difference with payments off keeps the calendar
        // (the request carries the catalogue price).
        state.problem = core.availabilityError(503, "PRICE_CONFIG_MISMATCH");
        state.problem.diagnostic = core.diagnosticText(r.json.priceCheck);
        state.days = [];
        state.pkg = null;
        state.selectedDate = null;
        state.selectedSlot = null;
        render();
        return;
      }
      if (r.status === 200 && r.json && Array.isArray(r.json.days)) {
        state.pkg = r.json.package;
        state.month = r.json.month;
        state.minMonth = r.json.minMonth;
        state.maxMonth = r.json.maxMonth;
        state.days = r.json.days;
        // Keep the customer's choice only if it is still bookable.
        var day = keepSelection ? selectedDay() : null;
        if (!day || day.status !== "available") {
          state.selectedDate = null;
          state.selectedSlot = null;
        } else if (state.selectedSlot && !day.slots.some(function (s) { return s.start === state.selectedSlot.start && s.available; })) {
          state.selectedSlot = null;
        }
        render();
        return;
      }
      var error = r.json && r.json.error;
      var code = error && error.code;
      if (code === "MONTH_OUT_OF_RANGE" && month) {
        return loadMonth(null);
      }
      // No calendar without real data: clear it and say what went wrong.
      state.problem = core.availabilityError(r.status, code);
      state.problem.diagnostic = core.diagnosticText(error);
      state.days = [];
      state.pkg = null;
      state.selectedDate = null;
      state.selectedSlot = null;
      if (window.console && console.warn) {
        // Diagnosis aid (Preview: detail / reason come from the API, never secrets).
        console.warn("[MRKLL booking] availability unavailable:", JSON.stringify({
          status: r.status,
          code: code || null,
          reason: (error && error.reason) || null,
          detail: (error && error.detail) || null,
          otherSupabaseVariables: (error && error.otherSupabaseVariables) || null,
        }));
      }
      render();
    });
  }

  /* ---------------- interactions ---------------- */

  function selectDate(date) {
    if (state.submitting) return;
    state.selectedDate = date;
    state.selectedSlot = null; // a time chosen for another day is never kept
    showMessage("");
    render();
  }

  function selectSlot(slot) {
    if (state.submitting || !slot.available) return;
    state.selectedSlot = slot;
    showMessage("");
    renderSlots();
    renderSummary();
  }

  function changePackage(packageId) {
    packageId = core.parsePackage(packageId);
    if (state.submitting || packageId === state.packageId) return;
    state.packageId = packageId;
    state.selectedSlot = null;
    setUrlPackage(packageId);
    showMessage("");
    loadMonth(state.month, { keepSelection: true });
  }

  function goToMonth(offset) {
    if (state.submitting || !state.month) return;
    var target = core.addMonths(state.month, offset);
    if (target < state.minMonth || target > state.maxMonth) return;
    state.selectedDate = null;
    state.selectedSlot = null;
    loadMonth(target);
  }

  /* ---------------- WhatsApp request ---------------- */

  var register = wa.createRequestFlow({ button: el.button, status: el.formStatus, form: el.form });
  var LABELS = { name: "your name", email: "a valid e-mail", phone: "a valid phone number", notes: "shorter notes",
    people: "the number of people (the studio holds up to " + wa.MAX_PEOPLE + ")" };

  function formSay(text, tone) {
    if (!el.formStatus) return;
    el.formStatus.textContent = text;
    el.formStatus.setAttribute("data-tone", tone || "");
    el.formStatus.removeAttribute("data-state");
  }

  function mark(fields) {
    ["name", "email", "phone", "people", "notes"].forEach(function (n) {
      var input = el.form.elements[n];
      if (!input) return;
      if (fields.indexOf(n) >= 0) input.setAttribute("aria-invalid", "true");
      else input.removeAttribute("aria-invalid");
    });
  }

  // The final request summary, shown with the reference once registered.
  function summary() {
    var pkg = state.pkg, slot = state.selectedSlot;
    return [
      ["Service", "Recording session with engineer"],
      ["Package", pkg ? pkg.name : state.packageId],
      ["Date and time", (state.selectedDate ? core.dateLabel(state.selectedDate) : "") +
        (slot ? " · " + slot.start + " – " + slot.end + " (Barcelona time)" : "")],
      ["Duration", pkg ? core.formatDuration(pkg.durationMinutes).toLowerCase() : ""],
      ["Total", pkg ? wa.priceSummary(pkg.priceCents, pkg.taxCents, pkg.taxBps) : ""],
    ];
  }

  // The complete request — e-mailed to the MRKLL team (and written out for
  // WhatsApp only if it cannot be sent) — with the given
  // reference (wa.PENDING_REF when there is none yet).
  function spec(ref) {
    var f = el.form.elements;
    var pkg = state.pkg;
    var slot = state.selectedSlot;
    var name = f.name.value, email = f.email.value, phone = f.phone.value, notes = f.notes.value;
    // The final price (VAT included, from the server) and the VAT in it.
    var price = pkg ? wa.priceLines(pkg.priceCents, pkg.taxCents, pkg.taxBps) : [];
    return {
      title: "Recording session",
      reference: ref || wa.PENDING_REF,
      details: [
        ["Service", "Recording session with engineer"],
        ["Package", pkg ? pkg.name : state.packageId],
        ["Date", state.selectedDate ? core.dateLabel(state.selectedDate) : ""],
        ["Time", slot ? slot.start + " – " + slot.end + " (Barcelona time)" : ""],
        ["Duration", pkg ? core.formatDuration(pkg.durationMinutes).toLowerCase() : ""],
        ["People", f.people ? f.people.value : ""],
        ["Recording engineer", "Included"],
        ["Location", "MRKLL Studios, Barcelona"],
        ["Availability", slot ? "Shown as free on the website when I prepared this request" : ""],
      ],
      price: price,
      contact: [["Name", name], ["Email", email], ["Phone", phone]],
      notes: notes,
    };
  }

  // The same request as text (the WhatsApp fallback, and the change check).
  function compose(ref) {
    return wa.message(spec(ref));
  }

  function requestOnWhatsApp(event) {
    if (event) event.preventDefault();
    if (!el.form) return;
    if (el.form.elements.website && el.form.elements.website.value) return; // anti-spam field filled in: not a person
    if (state.loading || !state.pkg || !state.selectedDate || !state.selectedSlot) {
      formSay("Please choose a date and an available time first.", "error");
      return;
    }
    var bad = [];
    ["name", "email", "phone", "notes"].forEach(function (n) {
      var input = el.form.elements[n];
      if (input && !input.checkValidity()) bad.push(n);
    });
    if (el.form.elements.people && wa.peopleProblem(el.form.elements.people.value)) bad.push("people");
    if (bad.length) {
      mark(bad);
      formSay("Please add " + bad.map(function (f) { return LABELS[f]; }).join(", ") + ".", "error");
      var first = el.form.elements[bad[0]];
      if (first && first.focus) first.focus();
      return;
    }
    mark([]);
    register({
      kind: "recording", serviceId: state.packageId,
      date: state.selectedDate, time: state.selectedSlot.start,
      people: el.form.elements.people ? el.form.elements.people.value : undefined,
      summary: summary, spec: spec, compose: compose,
    });
  }

  /* ---------------- start ---------------- */

  el.packageButtons.forEach(function (b) {
    b.addEventListener("click", function () { changePackage(b.getAttribute("data-package")); });
  });
  if (el.prev) el.prev.addEventListener("click", function () { goToMonth(-1); });
  if (el.next) el.next.addEventListener("click", function () { goToMonth(1); });
  if (el.form) {
    el.form.addEventListener("submit", requestOnWhatsApp);
  }
  if (el.retry) el.retry.addEventListener("click", function () { loadMonth(state.month); });

  // Back to this page with the browser's back button (restored from cache):
  // refresh the availability, which may have changed meanwhile.
  window.addEventListener("pageshow", function (event) {
    if (!event.persisted) return;
    loadMonth(state.month, { keepSelection: true });
  });

  var params = new URLSearchParams(window.location.search);
  var stored = storageGet();
  if (stored && stored.packageId && !params.get("package")) {
    state.packageId = core.parsePackage(stored.packageId);
  }
  setUrlPackage(state.packageId);

  releaseStoredHold().then(function () { return loadMonth(null); });
})();
