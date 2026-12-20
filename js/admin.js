/* MRKLL — staff agenda (studio-admin.html).
 *
 * Talks only to /api/admin/session and /api/admin/agenda. The session is an
 * HttpOnly cookie set by the server: this script never sees a password hash,
 * a token or a database key. Every create / update / cancel goes through a
 * confirmation step; the server re-checks everything (session, origin,
 * overlaps under database locks) and writes the audit log.
 */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var TZ = "Europe/Madrid";
  var KIND_LABEL = {
    recording: "Recording (online)", hold: "Payment in progress", rental: "Studio rental", session: "Recording session (staff)", internal: "Internal use",
    staff: "Staff booking", maintenance: "Maintenance", closure: "Closure", holiday: "Public holiday",
  };
  var ACTION_LABEL = {
    create: "added", update: "changed", cancel: "cancelled", contacted: "marked as contacted", confirm: "confirmed", decline: "declined",
    approve: "approved", reject: "rejected", note: "added a note to", erase: "erased the personal data of",
  };
  // The editor and the change log use the stored kind: a staff recording
  // session is 'recording' there, listed in the agenda as 'session'.
  var FORM_KIND = { session: "recording" };
  var AUDIT_KIND = { recording: "Recording session", mix: "Mixing & Mastering", project: "Project" };
  function isBookingKind(kind) { return kind === "rental" || kind === "recording" || kind === "internal"; }
  var MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  var DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

  var state = { month: null, entries: [], editing: null, pending: null, busy: false, mode: "password" };

  // ---------- helpers ----------
  function todayLocal() {
    var p = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    return p.slice(0, 10);
  }
  function addDays(iso, n) {
    var d = new Date(iso + "T12:00:00Z");
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }
  function monthBounds(month) {
    var y = +month.slice(0, 4), m = +month.slice(5, 7);
    var last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return { from: month + "-01", to: month + "-" + String(last).padStart(2, "0") };
  }
  function shiftMonth(month, n) {
    var d = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7) - 1 + n, 1));
    return d.toISOString().slice(0, 7);
  }
  function dayLabel(iso) {
    var d = new Date(iso + "T12:00:00Z");
    return DAYS[(d.getUTCDay() + 6) % 7] + " " + d.getUTCDate() + " " + MONTHS[d.getUTCMonth()].slice(0, 3);
  }
  // "2027-01-05 10:00" → { date, time }
  function split(local) { return { date: String(local).slice(0, 10), time: String(local).slice(11, 16) }; }
  function rangeLabel(start, end) {
    var a = split(start), b = split(end);
    return a.date === b.date ? dayLabel(a.date) + ", " + a.time + " – " + b.time
      : dayLabel(a.date) + " " + a.time + " – " + dayLabel(b.date) + " " + b.time;
  }
  function euros(cents) { return "€" + (cents / 100).toFixed(cents % 100 ? 2 : 0); }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  function status(message, tone) {
    var s = $("adminStatus");
    s.textContent = message || "";
    if (tone) s.setAttribute("data-tone", tone); else s.removeAttribute("data-tone");
  }

  function api(method, url, body) {
    var opts = { method: method, headers: { Accept: "application/json" }, credentials: "same-origin", cache: "no-store" };
    if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    return fetch(url, opts).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (json) { return { status: res.status, json: json }; });
    }, function () { return { status: 0, json: null }; });
  }

  function errorText(r) {
    if (r.status === 0) return "Connection problem. Nothing was changed. Please try again.";
    var e = r.json && r.json.error;
    if (!e) return "Something went wrong. Nothing was changed.";
    return e.message + (e.detail ? " " + e.detail : "");
  }

  function show(view) {
    $("adminLogin").hidden = view !== "login";
    $("adminOff").hidden = view !== "off";
    $("adminApp").hidden = view !== "app";
    $("adminUser").hidden = view !== "app";
  }

  function sessionEnded() {
    show("login");
    status("Your session has ended. Please sign in again.", "error");
  }

  // ---------- session ----------
  function start() {
    api("GET", "/api/admin/session").then(function (r) {
      if (r.status === 503) { show("off"); return; }
      if (r.status !== 200 || !r.json) { show("login"); status(errorText(r), "error"); return; }
      if (r.json.authenticated) signedIn(r.json.name); else { setMode(r.json.mode); show("login"); }
    });
  }

  // Supabase Auth (e-mail + password, staff allowlist) or the older studio
  // password (name + password): the server decides, never the page.
  function setMode(mode) {
    state.mode = mode === "supabase" ? "supabase" : "password";
    var supa = state.mode === "supabase";
    $("alEmailField").hidden = !supa;
    $("alNameField").hidden = supa;
    $("al-email").required = supa;
    $("al-name").required = !supa;
    $("alPasswordLabel").textContent = supa ? "Password" : "Studio password";
  }

  function signedIn(name) {
    if (name.indexOf("@") > 0) setMode("supabase");
    $("adminUserName").textContent = name;
    show("app");
    state.month = state.month || todayLocal().slice(0, 7);
    load();
    // Other staff panels (js/admin-orders.js) start when a session exists.
    document.dispatchEvent(new CustomEvent("mrkll:admin-signed-in", { detail: { name: name } }));
  }

  $("adminLoginForm").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var supa = state.mode === "supabase";
    var who = supa ? $("al-email").value.trim() : $("al-name").value.trim();
    var password = $("al-password").value;
    if (!who || !password) { status(supa ? "Enter your e-mail and password." : "Enter your name and the studio password.", "error"); return; }
    status("Signing in…");
    var body = supa ? { email: who, password: password } : { name: who, password: password };
    api("POST", "/api/admin/session", body).then(function (r) {
      $("al-password").value = "";
      if (r.status === 200 && r.json && r.json.authenticated) { status(""); signedIn(r.json.name); return; }
      status(r.status === 401 && !supa ? "Wrong password." : errorText(r), "error");
    });
  });

  $("adminLogout").addEventListener("click", function () {
    api("DELETE", "/api/admin/session").then(function () {
      show("login");
      status("Signed out.");
    });
  });

  // ---------- agenda ----------
  function load() {
    var b = monthBounds(state.month);
    $("agMonth").textContent = MONTHS[+state.month.slice(5, 7) - 1] + " " + state.month.slice(0, 4);
    $("agList").setAttribute("aria-busy", "true");
    return api("GET", "/api/admin/agenda?from=" + b.from + "&to=" + b.to).then(function (r) {
      $("agList").removeAttribute("aria-busy");
      if (r.status === 401) { sessionEnded(); return; }
      if (r.status !== 200 || !r.json) { status(errorText(r), "error"); return; }
      state.entries = r.json.entries || [];
      renderList(b);
      renderAudit(r.json.audit || []);
    });
  }

  function renderList(bounds) {
    var list = $("agList");
    list.textContent = "";
    if (!state.entries.length) {
      list.appendChild(el("p", "admin-hint", "Nothing in the agenda this month."));
      return;
    }
    var groups = {};
    var order = [];
    state.entries.forEach(function (e) {
      var day = split(e.start).date < bounds.from ? bounds.from : split(e.start).date;
      if (!groups[day]) { groups[day] = []; order.push(day); }
      groups[day].push(e);
    });
    order.sort();
    order.forEach(function (day) {
      var block = el("section", "ag-day");
      block.appendChild(el("h3", "ag-day-title", dayLabel(day)));
      groups[day].forEach(function (e) { block.appendChild(renderEntry(e)); });
      list.appendChild(block);
    });
  }

  function renderEntry(e) {
    var item = el("article", "ag-entry");
    item.setAttribute("data-kind", e.kind);
    var head = el("div", "ag-entry-head");
    head.appendChild(el("i", "ag-dot")).setAttribute("data-kind", e.kind);
    head.appendChild(el("strong", "ag-time", rangeLabel(e.start, e.end)));
    head.appendChild(el("span", "ag-kind", KIND_LABEL[e.kind] || e.kind));
    item.appendChild(head);
    if (e.title) item.appendChild(el("p", "ag-title", e.title));
    var meta = [];
    if (e.reference) meta.push(e.reference);
    if ((e.kind === "rental" || e.kind === "internal" || e.kind === "recording" || e.kind === "session" || e.kind === "staff") && e.blockedUntil && e.blockedUntil !== e.end) {
      meta.push("room blocked until " + split(e.blockedUntil).time);
    }
    if (e.email) meta.push(e.email);
    if (e.phone) meta.push(e.phone);
    if (e.priceCents) meta.push(euros(e.priceCents));
    if (meta.length) item.appendChild(el("p", "ag-meta", meta.join(" · ")));
    if (e.note) item.appendChild(el("p", "ag-note", e.note));
    if (e.editable) {
      var actions = el("div", "ag-actions");
      var edit = el("button", "inline-link", "Edit");
      edit.type = "button";
      edit.setAttribute("aria-label", "Edit " + (KIND_LABEL[e.kind] || "") + ", " + rangeLabel(e.start, e.end));
      edit.addEventListener("click", function () { openEditor(e); });
      var cancel = el("button", "inline-link ag-danger", e.entryType === "booking" ? "Cancel" : "Remove");
      cancel.type = "button";
      cancel.setAttribute("aria-label", (e.entryType === "booking" ? "Cancel " : "Remove ") + (KIND_LABEL[e.kind] || "") + ", " + rangeLabel(e.start, e.end));
      cancel.addEventListener("click", function () { askCancel(e); });
      actions.appendChild(edit);
      actions.appendChild(cancel);
      item.appendChild(actions);
    } else if (e.kind === "recording") {
      item.appendChild(el("p", "ag-meta", "Booked and paid online. Changes and refunds are handled in Stripe and by e-mail."));
    }
    return item;
  }

  function renderAudit(rows) {
    var list = $("agAudit");
    list.textContent = "";
    if (!rows.length) { list.appendChild(el("li", "admin-hint", "No changes yet.")); return; }
    rows.forEach(function (a) {
      var s = a.summary || {};
      var what = a.entity === "inquiry" ? "inquiry " + (s.reference || "")
        : a.entity === "client" ? (s.inquiry ? "inquiry " + s.inquiry : "a client") + (a.action === "erase" ? " (" + (s.inquiries || 0) + " inquiries)" : "")
        : a.entity === "request"
        ? (AUDIT_KIND[s.kind] || KIND_LABEL[s.kind] || s.kind || "") + " request " + (s.reference || "") + (s.booking ? " → booking " + s.booking : "") + (s.order ? " → order " + s.order : "") + (s.short_notice ? " (short-notice exception)" : "")
        : (AUDIT_KIND[s.kind] || KIND_LABEL[s.kind] || a.entity) + (s.reference ? " " + s.reference : "") + (s.reason ? " “" + s.reason + "”" : "");
      var when = s.start && s.end ? " (" + rangeLabel(s.start, s.end) + ")" : "";
      list.appendChild(el("li", null, a.at + " · " + a.actor + " " + (ACTION_LABEL[a.action] || a.action) + " " + what + when));
    });
  }

  // A request confirmed in the Requests panel (js/admin-requests.js).
  document.addEventListener("mrkll:agenda-changed", function () { if (state.month) load(); });
  $("agPrev").addEventListener("click", function () { state.month = shiftMonth(state.month, -1); load(); });
  $("agNext").addEventListener("click", function () { state.month = shiftMonth(state.month, 1); load(); });

  // ---------- editor ----------
  var TITLE_LABEL = { rental: "Client or artist", recording: "Client or artist", internal: "What is the room used for", maintenance: "Reason", closure: "Reason" };

  function syncKind() {
    var kind = $("ag-kind").value;
    var isBooking = isBookingKind(kind);
    $("ag-title-label").textContent = TITLE_LABEL[kind];
    Array.prototype.forEach.call(document.querySelectorAll("#agForm [data-for]"), function (f) {
      var show = f.getAttribute("data-for") === "booking" ? isBooking : kind === "rental" || kind === "recording";
      f.hidden = !show;
      if (!show) f.querySelector("input").value = "";
    });
  }
  $("ag-kind").addEventListener("change", syncKind);

  function openEditor(entry) {
    state.editing = entry || null;
    var form = $("agForm");
    form.reset();
    Array.prototype.forEach.call($("ag-kind").options, function (o) {
      var family = isBookingKind(o.value) ? "booking" : "blackout";
      o.disabled = !!entry && family !== entry.entryType;
    });
    if (entry) {
      var a = split(entry.start), b = split(entry.end);
      $("ag-kind").value = FORM_KIND[entry.kind] || entry.kind;
      $("ag-start-date").value = a.date; $("ag-start-time").value = a.time;
      $("ag-end-date").value = b.date; $("ag-end-time").value = b.time;
      $("ag-title").value = entry.title || "";
      $("ag-email").value = entry.email || "";
      $("ag-phone").value = entry.phone || "";
      $("ag-price").value = entry.priceCents ? (entry.priceCents / 100).toFixed(2) : "";
      $("ag-note").value = entry.note || "";
    } else {
      var day = addDays(todayLocal(), 1);
      $("ag-start-date").value = day; $("ag-end-date").value = day;
      $("ag-start-time").value = "10:00"; $("ag-end-time").value = "14:00";
    }
    syncKind();
    $("editor-title").textContent = entry ? "Edit entry" : "Add entry";
    $("agConfirm").hidden = true;
    $("agEditor").hidden = false;
    $("ag-kind").focus();
  }

  $("agAdd").addEventListener("click", function () { status(""); openEditor(null); });
  $("agCloseEditor").addEventListener("click", function () { $("agEditor").hidden = true; state.editing = null; });

  function readForm() {
    var price = $("ag-price").value.trim();
    return {
      kind: $("ag-kind").value,
      startDate: $("ag-start-date").value, startTime: $("ag-start-time").value,
      endDate: $("ag-end-date").value, endTime: $("ag-end-time").value,
      title: $("ag-title").value.trim(), note: $("ag-note").value.trim(),
      email: $("ag-email").value.trim(), phone: $("ag-phone").value.trim(),
      priceCents: price === "" ? null : Math.round(Number(price) * 100),
    };
  }

  $("agForm").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var d = readForm();
    if (!d.startDate || !d.startTime || !d.endDate || !d.endTime) { status("Enter start and end.", "error"); return; }
    if (d.endDate + " " + d.endTime <= d.startDate + " " + d.startTime) { status("The end must be after the start.", "error"); return; }
    if (!d.title) { status("Enter " + TITLE_LABEL[d.kind].toLowerCase() + ".", "error"); return; }
    if (d.priceCents !== null && !(d.priceCents >= 0)) { status("The amount is not valid.", "error"); return; }
    status("");
    var rows = [["Type", KIND_LABEL[d.kind === "recording" ? "session" : d.kind]], ["When", rangeLabel(d.startDate + " " + d.startTime, d.endDate + " " + d.endTime)],
      [TITLE_LABEL[d.kind], d.title]];
    if (d.email) rows.push(["E-mail", d.email]);
    if (d.phone) rows.push(["Phone", d.phone]);
    if (d.priceCents) rows.push(["Amount", euros(d.priceCents)]);
    if (d.note) rows.push(["Note", d.note]);
    var isBooking = isBookingKind(d.kind);
    askConfirm({
      action: state.editing ? "update" : "create",
      body: Object.assign({ action: state.editing ? "update" : "create", id: state.editing ? state.editing.id : undefined }, d),
      rows: rows,
      note: (state.editing ? "The entry will be changed. " : "") +
        (isBooking ? "The room will be blocked until 30 minutes after the end (cleaning buffer). Online booking will not be possible at that time."
                   : "Online booking will not be possible during this period."),
      yes: state.editing ? "Save changes" : "Add to agenda",
    });
  });

  function askCancel(e) {
    status("");
    $("agEditor").hidden = true;
    askConfirm({
      action: "cancel",
      body: { action: "cancel", entryType: e.entryType, id: e.id },
      rows: [["Type", KIND_LABEL[e.kind]], ["When", rangeLabel(e.start, e.end)], ["", e.title || ""]].concat(e.reference ? [["Reference", e.reference]] : []),
      note: e.entryType === "booking" ? "The entry is cancelled and the time becomes bookable online again. It stays in the change log."
        : "The closure is removed and the time becomes bookable online again. It stays in the change log.",
      yes: e.entryType === "booking" ? "Yes, cancel it" : "Yes, remove it",
    });
  }

  function askConfirm(p) {
    state.pending = p;
    var dl = $("agConfirmSummary");
    dl.textContent = "";
    p.rows.forEach(function (r) {
      if (!r[1]) return;
      dl.appendChild(el("dt", null, r[0] || "Details"));
      dl.appendChild(el("dd", null, r[1]));
    });
    $("confirm-title").textContent = p.action === "cancel" ? "Cancel this entry?" : "Please confirm";
    $("agConfirmNote").textContent = p.note;
    $("agConfirmYes").textContent = p.yes;
    $("agConfirmYes").disabled = false;
    $("agConfirm").hidden = false;
    $("agConfirm").focus();
  }

  $("agConfirmNo").addEventListener("click", function () {
    $("agConfirm").hidden = true;
    state.pending = null;
  });

  $("agConfirmYes").addEventListener("click", function () {
    var p = state.pending;
    if (!p || state.busy) return;
    state.busy = true;
    $("agConfirmYes").disabled = true;
    status("Saving…");
    api("POST", "/api/admin/agenda", p.body).then(function (r) {
      state.busy = false;
      $("agConfirmYes").disabled = false;
      if (r.status === 401) { sessionEnded(); return; }
      if (r.status !== 200 || !r.json) {
        status(errorText(r), "error");
        $("agConfirm").hidden = true;
        if (p.action !== "cancel") $("agEditor").hidden = false;   // keep what was typed
        load();
        return;
      }
      $("agConfirm").hidden = true;
      $("agEditor").hidden = true;
      state.pending = null;
      state.editing = null;
      if (r.json.saved) {
        var s = r.json.saved;
        status("Saved: " + KIND_LABEL[p.body.kind === "recording" ? "session" : p.body.kind] + (s.reference ? " " + s.reference : "") + ", " + rangeLabel(s.start, s.end) + ".", "ok");
        state.month = s.start.slice(0, 7);
      } else {
        status(p.body.entryType === "booking" ? "Cancelled. The time is bookable online again." : "Removed. The time is bookable online again.", "ok");
      }
      load();
    });
  });

  start();
})();
