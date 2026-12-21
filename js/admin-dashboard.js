/* MRKLL — staff area navigation and panels (studio-admin.html, /admin).
 *
 * Tabs: Overview, Pending requests (WhatsApp requests [+ project inquiries]),
 * Approved bookings (+ Mixing & Mastering orders), Calendar (month / week /
 * day + the agenda list), [Clients], Settings.
 * [ ]: CRM only (migration 14), shown when the server says features.crm;
 * off in the first public version (inquiries arrive by e-mail), so those
 * parts stay hidden and are never requested — no error cards. Every figure comes from the
 * server (/api/admin/agenda) after the staff session is checked there:
 * nothing is invented or cached here. The agenda, WhatsApp requests and
 * orders keep their own scripts (admin.js, admin-requests.js, admin-orders.js).
 * Times are Barcelona time (Europe/Madrid), as sent by the server.
 */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var TZ = "Europe/Madrid";
  var TABS = ["overview", "pending", "approved", "calendar", "clients", "settings"];
  var MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  var DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  var SERVICE = {
    recording: "Recording", rental: "Studio rental", content: "Content creation", mixing: "Mixing", mastering: "Mastering",
    mixmaster: "Mixing + Mastering", records: "Records — artist", producer: "Records — producer", live: "Live",
    clothing: "Clothing / partnerships", press: "Press", other: "Other",
  };
  var BUDGET = {
    under_250: "Under €250", "250_500": "€250 – €500", "500_1000": "€500 – €1,000", "1000_2500": "€1,000 – €2,500",
    over_2500: "Over €2,500", not_sure: "Not sure yet",
  };
  var STATUS = { pending: "Pending", contacted: "Contacted", approved: "Approved", rejected: "Rejected" };
  var EMAIL_KIND = { client_confirmation: "Confirmation to the client", internal_notification: "Notification to the studio" };
  var EMAIL_STATUS = {
    pending: "Not sent yet", sending: "Sending", accepted: "Accepted by the provider", failed: "Failed — can be retried",
    abandoned: "Failed permanently",
  };
  var KIND_LABEL = {
    recording: "Recording (online)", session: "Recording session", rental: "Studio rental", internal: "Internal use", staff: "Staff booking",
    hold: "Payment in progress", maintenance: "Maintenance", closure: "Closure", holiday: "Public holiday",
  };
  var BOOKED = { recording: 1, session: 1, rental: 1, internal: 1, staff: 1 };

  var state = { tab: null, iqStatus: "pending", inquiry: null, client: null, cv: { mode: "month", anchor: null }, started: false };

  // ---------- helpers ----------
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }
  // CSRF token of the staff session (cookie set by /api/admin/session),
  // sent back on every change; the server compares it with the session.
  function csrfToken() {
    var m = /(?:^|;\s*)__Host-mrkll_csrf=([^;]+)/.exec(document.cookie);
    return m ? m[1] : "";
  }
  function api(method, url, body) {
    var opts = { method: method, headers: { Accept: "application/json" }, credentials: "same-origin", cache: "no-store" };
    if (method !== "GET") opts.headers["X-CSRF-Token"] = csrfToken();
    if (body !== undefined) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
    return fetch(url, opts).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (json) {
        if (res.status === 401) ended();
        return { status: res.status, json: json };
      });
    }, function () { return { status: 0, json: null }; });
  }
  function errorText(r) {
    if (r.status === 0) return "Connection problem. Nothing was changed. Please try again.";
    var e = r.json && r.json.error;
    return e ? e.message : "Something went wrong. Nothing was changed.";
  }
  function say(id, msg, tone) {
    var s = $(id);
    if (!s) return;
    s.textContent = msg || "";
    if (tone) s.setAttribute("data-tone", tone); else s.removeAttribute("data-tone");
  }
  function ended() {
    $("adminApp").hidden = true;
    $("adminUser").hidden = true;
    $("adminLogin").hidden = false;
    say("adminStatus", "Your session has ended. Please sign in again.", "error");
  }
  function today() {
    return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()).slice(0, 10);
  }
  function addDays(iso, n) {
    var d = new Date(iso + "T12:00:00Z");
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }
  function weekday(iso) { return (new Date(iso + "T12:00:00Z").getUTCDay() + 6) % 7; } // 0 = Monday
  function dayLabel(iso) {
    var d = new Date(iso + "T12:00:00Z");
    return DAYS[weekday(iso)] + " " + d.getUTCDate() + " " + MONTHS[d.getUTCMonth()].slice(0, 3);
  }
  function rangeLabel(start, end) {
    var a = String(start), b = String(end);
    return a.slice(0, 10) === b.slice(0, 10)
      ? dayLabel(a.slice(0, 10)) + ", " + a.slice(11, 16) + " – " + b.slice(11, 16)
      : dayLabel(a.slice(0, 10)) + " " + a.slice(11, 16) + " – " + dayLabel(b.slice(0, 10)) + " " + b.slice(11, 16);
  }
  function fact(dl, label, value) {
    if (value === undefined || value === null || value === "") return;
    var row = el("div");
    row.appendChild(el("dt", null, label));
    var dd = el("dd");
    if (value instanceof Node) dd.appendChild(value); else dd.textContent = String(value);
    row.appendChild(dd);
    dl.appendChild(row);
  }
  function safeLink(url, text) {
    var ok = /^https?:\/\//i.test(String(url));
    if (!ok) return document.createTextNode(String(url));
    var a = el("a", "inline-link", text || url);
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    return a;
  }
  function emailBadge(emails, kind) {
    var e = emails && emails[kind];
    return e ? (e.status === "accepted" ? "✓" : e.status === "failed" || e.status === "abandoned" ? "!" : "…") : "–";
  }

  // ---------- tabs ----------
  var CRM_TABS = ["clients"];
  function applyFeatures(features) {
    state.crm = Boolean(features && features.crm === true);
    Array.prototype.forEach.call(document.querySelectorAll("[data-crm]"), function (n) {
      if (n.classList.contains("admin-panel")) return; // panels are shown by activate()
      n.hidden = !state.crm;
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-crm-off]"), function (n) { n.hidden = state.crm; });
    // The website upload portal for Mix & Master files (off: MRKLL sends the link on WhatsApp).
    var portal = Boolean(features && features.uploadPortal === true);
    Array.prototype.forEach.call(document.querySelectorAll("[data-portal]"), function (n) { n.hidden = !portal; });
    Array.prototype.forEach.call(document.querySelectorAll("[data-portal-off]"), function (n) { n.hidden = portal; });
  }
  function activate(tab, opts) {
    if (TABS.indexOf(tab) < 0 || (!state.crm && CRM_TABS.indexOf(tab) >= 0)) tab = "overview";
    state.tab = tab;
    Array.prototype.forEach.call(document.querySelectorAll(".admin-panel"), function (p) { p.hidden = p.getAttribute("data-panel") !== tab; });
    Array.prototype.forEach.call(document.querySelectorAll(".admin-tab"), function (t) {
      if (t.getAttribute("data-tab") === tab) t.setAttribute("aria-current", "page"); else t.removeAttribute("aria-current");
    });
    if (!(opts && opts.keepHash) && window.history && window.history.replaceState) window.history.replaceState(null, "", "#" + tab);
    if (tab === "overview") loadOverview();
    if (tab === "pending" && state.crm) loadInquiries();
    if (tab === "approved") loadApproved();
    if (tab === "calendar") loadCalendar();
    if (tab === "clients") loadClients();
    if (tab === "settings") loadSettings();
  }
  function route() {
    var h = (window.location.hash || "").slice(1);
    var m = state.crm ? /^(inquiry|client)=([0-9a-f-]{36})$/i.exec(h) : null;
    if (!state.crm && /^(inquiry|client)=/i.test(h)) h = "";
    if (m && m[1] === "inquiry") { activate("pending", { keepHash: true }); openInquiry(m[2]); return; }
    if (m && m[1] === "client") { activate("clients", { keepHash: true }); openClient(m[2]); return; }
    activate(h || "overview", { keepHash: !h });
  }
  Array.prototype.forEach.call(document.querySelectorAll(".admin-tab"), function (t) {
    t.addEventListener("click", function (ev) { ev.preventDefault(); activate(t.getAttribute("data-tab")); });
  });
  window.addEventListener("hashchange", function () { if (state.started) route(); });
  document.addEventListener("mrkll:admin-signed-in", function (ev) {
    applyFeatures(ev.detail && ev.detail.features);
    state.started = true;
    route();
    refreshPendingCount();
  });

  // The tab badge: pending inquiries with the CRM, else open WhatsApp requests.
  function refreshPendingCount() {
    if (!state.crm) {
      api("GET", "/api/admin/agenda?view=requests&status=open").then(function (r) {
        var rc = r.status === 200 && r.json ? r.json.counts || {} : {};
        var n = (rc.prepared || 0) + (rc.contacted || 0);
        $("tabPendingCount").textContent = n ? String(n) : "";
      });
      return;
    }
    api("GET", "/api/admin/agenda?view=inquiries&status=pending").then(function (r) {
      var c = r.status === 200 && r.json ? (r.json.counts || {}).pending || 0 : 0;
      $("tabPendingCount").textContent = c ? String(c) : "";
    });
  }

  // ---------- overview ----------
  function card(list, label, value, note, tab) {
    var li = el("li", "ov-card");
    var b = el("button", "ov-card-btn");
    b.type = "button";
    b.appendChild(el("span", "ov-value", value));
    b.appendChild(el("span", "ov-label", label));
    if (note) b.appendChild(el("span", "ov-note", note));
    b.addEventListener("click", function () { activate(tab); });
    li.appendChild(b);
    list.appendChild(li);
  }
  function loadOverview() {
    var t = today();
    var list = $("ovCards");
    list.setAttribute("aria-busy", "true");
    var none = Promise.resolve(null);
    Promise.all([
      state.crm ? api("GET", "/api/admin/agenda?view=inquiries") : none,
      api("GET", "/api/admin/agenda?view=requests&status=open"),
      api("GET", "/api/admin/agenda?from=" + t + "&to=" + addDays(t, 7)),
    ]).then(function (rs) {
      list.removeAttribute("aria-busy");
      list.textContent = "";
      var iq = rs[0], rq = rs[1], ag = rs[2];
      if (!iq) {
        // CRM off: inquiries arrive by e-mail, nothing to count here.
      } else if (iq.status === 200 && iq.json) {
        var c = iq.json.counts || {};
        card(list, "Pending inquiries", String(c.pending || 0), null, "pending");
        card(list, "Contacted, awaiting decision", String(c.contacted || 0), null, "pending");
        card(list, "E-mail problems", String(iq.json.emailProblems || 0), iq.json.emailProblems ? "Open the inquiry to retry" : null, "pending");
      } else {
        card(list, "Project inquiries", "—", errorText(iq), "pending");
      }
      if (rq.status === 200 && rq.json) {
        var rc = rq.json.counts || {};
        card(list, "Open WhatsApp requests", String((rc.prepared || 0) + (rc.contacted || 0)), null, "pending");
      } else {
        card(list, "WhatsApp requests", "—", errorText(rq), "pending");
      }
      var up = $("ovUpcoming");
      up.textContent = "";
      if (ag.status === 200 && ag.json) {
        var booked = (ag.json.entries || []).filter(function (e) { return e.entryType === "booking" && BOOKED[e.kind] && e.status === "confirmed"; });
        card(list, "Confirmed bookings, next 7 days", String(booked.length), null, "approved");
        if (!booked.length) up.appendChild(el("p", "admin-hint", "No confirmed bookings in the next 7 days."));
        booked.forEach(function (e) {
          var row = el("div", "ag-entry");
          row.setAttribute("data-kind", e.kind);
          row.appendChild(el("p", "ag-title", rangeLabel(e.start, e.end) + " · " + (KIND_LABEL[e.kind] || e.kind)));
          row.appendChild(el("p", "ag-meta", (e.title || "") + (e.reference ? " · " + e.reference : "")));
          up.appendChild(row);
        });
      } else {
        up.appendChild(el("p", "admin-hint", errorText(ag)));
      }
    });
  }
  $("ovRefresh").addEventListener("click", loadOverview);

  // ---------- project inquiries ----------
  function loadInquiries() {
    var q = $("iq-search").value.trim();
    var url = "/api/admin/agenda?view=inquiries" + (state.iqStatus ? "&status=" + state.iqStatus : "") + (q ? "&q=" + encodeURIComponent(q) : "");
    var body = $("iqList");
    body.setAttribute("aria-busy", "true");
    return api("GET", url).then(function (r) {
      body.removeAttribute("aria-busy");
      body.textContent = "";
      if (r.status !== 200 || !r.json) { say("iqStatus", errorText(r), "error"); return; }
      say("iqStatus", r.json.emailProblems ? r.json.emailProblems + " inquiry e-mail(s) not accepted by the provider: open them to retry." : "", r.json.emailProblems ? "error" : null);
      var c = r.json.counts || {};
      Array.prototype.forEach.call(document.querySelectorAll("[data-iq-status]"), function (b) {
        var s = b.getAttribute("data-iq-status");
        b.querySelector("span").textContent = String(s ? c[s] || 0 : c.all || 0);
        b.setAttribute("aria-pressed", s === state.iqStatus ? "true" : "false");
      });
      $("tabPendingCount").textContent = c.pending ? String(c.pending) : "";
      var items = r.json.items || [];
      if (!items.length) {
        var tr = el("tr"); var td = el("td", "admin-hint", "No inquiries here."); td.colSpan = 6; tr.appendChild(td); body.appendChild(tr);
        return;
      }
      items.forEach(function (i) {
        var tr = el("tr");
        tr.appendChild(el("td", "or-meta", i.createdAt));
        var who = el("td");
        who.appendChild(el("strong", null, i.erased ? "(personal data erased)" : i.name));
        if (i.email) { who.appendChild(el("br")); who.appendChild(el("span", "ag-meta", i.email + (i.artist ? " · " + i.artist : ""))); }
        tr.appendChild(who);
        tr.appendChild(el("td", null, SERVICE[i.service] || i.service));
        tr.appendChild(el("td", "or-meta", "Client " + emailBadge(i.emails, "client_confirmation") + " · Studio " + emailBadge(i.emails, "internal_notification")));
        tr.appendChild(el("td", null, STATUS[i.status] || i.status));
        var open = el("td");
        var b = el("button", "btn btn--secondary btn--small", "Open");
        b.type = "button";
        b.setAttribute("aria-label", "Open inquiry " + i.reference);
        b.addEventListener("click", function () { openInquiry(i.id); });
        open.appendChild(b);
        tr.appendChild(open);
        body.appendChild(tr);
      });
    });
  }
  Array.prototype.forEach.call(document.querySelectorAll("[data-iq-status]"), function (b) {
    b.addEventListener("click", function () { state.iqStatus = b.getAttribute("data-iq-status"); loadInquiries(); });
  });
  $("iqFilters").addEventListener("submit", function (ev) { ev.preventDefault(); loadInquiries(); });
  $("iqRefresh").addEventListener("click", loadInquiries);

  function openInquiry(id) {
    say("iqDetailStatus", "");
    return api("GET", "/api/admin/agenda?inquiry=" + encodeURIComponent(id)).then(function (r) {
      if (r.status !== 200 || !r.json) { say("iqStatus", errorText(r), "error"); return; }
      renderInquiry(r.json.inquiry);
      $("iqDetail").hidden = false;
      $("iqDetail").focus();
    });
  }
  function renderInquiry(i) {
    state.inquiry = i;
    $("iq-detail-title").textContent = "Inquiry " + i.reference;
    var dl = $("iqFacts");
    dl.textContent = "";
    fact(dl, "Status", (STATUS[i.status] || i.status) + (i.decidedBy ? " by " + i.decidedBy + " (" + i.decidedAt + ")" : "") + (i.contactedAt && i.status === "contacted" ? " (" + i.contactedAt + ")" : ""));
    fact(dl, "Received", i.createdAt);
    if (i.erased) fact(dl, "Personal data", "Erased");
    fact(dl, "Name", i.name);
    if (i.email) { var mail = el("a", "inline-link", i.email); mail.href = "mailto:" + i.email; fact(dl, "E-mail", mail); }
    fact(dl, "Artist / Company", i.artist);
    if (i.instagram) fact(dl, "Instagram", safeLink("https://www.instagram.com/" + String(i.instagram).replace(/^@/, "") + "/", i.instagram));
    fact(dl, "Service", SERVICE[i.service] || i.service);
    fact(dl, "Number of tracks", i.tracks);
    fact(dl, "Expected deadline", i.deadline ? dayLabel(i.deadline) + " " + String(i.deadline).slice(0, 4) : null);
    fact(dl, "Budget range", i.budget ? BUDGET[i.budget] || i.budget : null);
    if (i.links && i.links.length) {
      var ul = el("ul", "iq-links");
      i.links.forEach(function (u) { var li = el("li"); li.appendChild(safeLink(u)); ul.appendChild(li); });
      fact(dl, "Reference links", ul);
    }
    fact(dl, "Consent", i.consentAt ? i.consentAt + " (privacy notice " + i.privacyVersion + ")" : null);
    fact(dl, "Sent from", i.page);
    fact(dl, "Inquiry ID", i.id);
    $("iqDescription").textContent = i.description || "—";
    $("iqNotesBlock").hidden = !i.notes;
    $("iqClientNotes").textContent = i.notes || "";

    var em = $("iqEmails");
    em.textContent = "";
    ["client_confirmation", "internal_notification"].forEach(function (kind) {
      var e = (i.emails || {})[kind] || { status: "pending", attempts: 0 };
      var row = el("div", "ag-entry");
      row.setAttribute("data-kind", e.status === "accepted" ? "recording" : e.status === "failed" || e.status === "abandoned" ? "rental" : "maintenance");
      row.appendChild(el("p", "ag-title", EMAIL_KIND[kind] + ": " + (EMAIL_STATUS[e.status] || e.status)));
      row.appendChild(el("p", "ag-meta", "Attempts: " + (e.attempts || 0) + (e.acceptedAt ? " · accepted " + e.acceptedAt : "") +
        (e.lastError ? " · reason: " + e.lastError : "") + (e.status === "accepted" ? " · delivery to the inbox is not confirmed by the provider" : "")));
      if (e.status !== "accepted" && e.status !== "sending" && !i.erased) {
        var b = el("button", "btn btn--secondary btn--small", "Retry sending");
        b.type = "button";
        b.addEventListener("click", function () { retryEmail(i.id, kind, b); });
        row.appendChild(b);
      }
      em.appendChild(row);
    });

    var notes = $("iqNotes");
    notes.textContent = "";
    (i.staffNotes || []).forEach(function (n) { notes.appendChild(el("li", "ag-note", n.at + " · " + n.actor + ": " + n.body)); });
    if (!notes.childNodes.length) notes.appendChild(el("li", "admin-hint", "No internal notes yet."));

    var final = i.status === "approved" || i.status === "rejected" || i.erased;
    Array.prototype.forEach.call(document.querySelectorAll("[data-iq-action]"), function (b) {
      var a = b.getAttribute("data-iq-action");
      b.disabled = i.erased || (a !== "note" && (final || a === i.status));
    });
    $("iqOpenClient").hidden = !i.clientId || i.erased;
  }
  function retryEmail(id, kind, button) {
    button.disabled = true;
    say("iqDetailStatus", "Sending…");
    api("POST", "/api/admin/agenda", { action: "inquiry_email_retry", id: id, kind: kind }).then(function (r) {
      button.disabled = false;
      if (r.status !== 200 || !r.json) { say("iqDetailStatus", errorText(r), "error"); return; }
      say("iqDetailStatus", r.json.outcome === "accepted" ? "Accepted by the e-mail provider." : "Not accepted by the provider. The reason is shown below; nothing else changed.", r.json.outcome === "accepted" ? "ok" : "error");
      if (r.json.inquiry) renderInquiry(r.json.inquiry);
      loadInquiries();
    });
  }
  Array.prototype.forEach.call(document.querySelectorAll("[data-iq-action]"), function (b) {
    b.addEventListener("click", function () {
      var i = state.inquiry;
      if (!i) return;
      var a = b.getAttribute("data-iq-action");
      var note = $("iq-note").value.trim();
      if (a === "note") {
        if (!note) { say("iqDetailStatus", "Write the note first.", "error"); return; }
        post({ action: "note", inquiryId: i.id, body: note }, "Note added.");
        return;
      }
      var ask = { contacted: "Mark " + i.reference + " as contacted?", approved: "Approve " + i.reference + "? This books nothing: book the session in the Calendar tab.", rejected: "Reject " + i.reference + "? This cannot be undone." };
      if (!window.confirm(ask[a])) return;
      post({ action: "inquiry_status", id: i.id, status: a, note: note || undefined }, STATUS[a] ? "Saved: " + STATUS[a].toLowerCase() + "." : "Saved.");
    });
  });
  function post(body, okText) {
    say("iqDetailStatus", "Saving…");
    Array.prototype.forEach.call(document.querySelectorAll("[data-iq-action]"), function (b) { b.disabled = true; });
    api("POST", "/api/admin/agenda", body).then(function (r) {
      if (r.status !== 200 || !r.json) { say("iqDetailStatus", errorText(r), "error"); renderInquiry(state.inquiry); return; }
      $("iq-note").value = "";
      say("iqDetailStatus", okText, "ok");
      openInquiry(state.inquiry.id).then(function () { say("iqDetailStatus", okText, "ok"); });
      loadInquiries();
    });
  }
  $("iqClose").addEventListener("click", function () { $("iqDetail").hidden = true; state.inquiry = null; });
  $("iqOpenClient").addEventListener("click", function () {
    if (state.inquiry && state.inquiry.clientId) { activate("clients"); openClient(state.inquiry.clientId); }
  });

  // ---------- approved bookings ----------
  function loadApproved() {
    var t = today();
    var body = $("apList");
    body.setAttribute("aria-busy", "true");
    api("GET", "/api/admin/agenda?from=" + t + "&to=" + addDays(t, 61)).then(function (r) {
      body.removeAttribute("aria-busy");
      body.textContent = "";
      if (r.status !== 200 || !r.json) { say("apStatus", errorText(r), "error"); return; }
      say("apStatus", "");
      var rows = (r.json.entries || []).filter(function (e) { return e.entryType === "booking" && BOOKED[e.kind] && e.status === "confirmed"; });
      if (!rows.length) {
        var tr0 = el("tr"); var td0 = el("td", "admin-hint", "No confirmed bookings in the next 62 days."); td0.colSpan = 5; tr0.appendChild(td0); body.appendChild(tr0);
        return;
      }
      rows.forEach(function (e) {
        var tr = el("tr");
        tr.appendChild(el("td", "or-meta", rangeLabel(e.start, e.end)));
        tr.appendChild(el("td", null, KIND_LABEL[e.kind] || e.kind));
        tr.appendChild(el("td", null, e.title || "—"));
        tr.appendChild(el("td", "or-meta", e.reference || "—"));
        tr.appendChild(el("td", null, "Confirmed"));
        body.appendChild(tr);
      });
    });
  }
  $("apRefresh").addEventListener("click", loadApproved);

  // ---------- calendar: month / week / day ----------
  function cvRange() {
    var a = state.cv.anchor || today();
    if (state.cv.mode === "day") return { from: a, to: a, label: dayLabel(a) + " " + a.slice(0, 4) };
    if (state.cv.mode === "week") {
      var mon = addDays(a, -weekday(a));
      return { from: mon, to: addDays(mon, 6), label: dayLabel(mon) + " – " + dayLabel(addDays(mon, 6)) + " " + addDays(mon, 6).slice(0, 4) };
    }
    var first = a.slice(0, 8) + "01";
    var last = addDays(new Date(Date.UTC(+a.slice(0, 4), +a.slice(5, 7), 1)).toISOString().slice(0, 10), -1);
    return { from: first, to: last, label: MONTHS[+a.slice(5, 7) - 1] + " " + a.slice(0, 4) };
  }
  function loadCalendar() {
    state.cv.anchor = state.cv.anchor || today();
    var r0 = cvRange();
    $("cvLabel").textContent = r0.label;
    Array.prototype.forEach.call(document.querySelectorAll("[data-cv-mode]"), function (b) {
      b.setAttribute("aria-pressed", b.getAttribute("data-cv-mode") === state.cv.mode ? "true" : "false");
    });
    var grid = $("cvGrid");
    grid.setAttribute("aria-busy", "true");
    Promise.all([
      api("GET", "/api/admin/agenda?from=" + r0.from + "&to=" + r0.to),
      api("GET", "/api/admin/agenda?view=requests&status=open&from=" + r0.from + "&to=" + r0.to),
    ]).then(function (rs) {
      grid.removeAttribute("aria-busy");
      if (rs[0].status !== 200 || !rs[0].json) { say("cvStatus", errorText(rs[0]), "error"); return; }
      say("cvStatus", rs[1].status === 200 ? "" : "Pending requests could not be loaded: " + errorText(rs[1]), rs[1].status === 200 ? null : "error");
      var requests = rs[1].status === 200 && rs[1].json ? (rs[1].json.items || []).filter(function (q) { return q.startDate; }) : [];
      renderCalendar(r0, rs[0].json.entries || [], requests);
    });
  }
  function entriesOn(entries, day) {
    return entries.filter(function (e) {
      if (e.kind === "hold") return false;
      var s = String(e.start).slice(0, 10), en = String(e.end);
      var endDay = en.slice(11, 16) === "00:00" && en.slice(0, 10) > s ? addDays(en.slice(0, 10), -1) : en.slice(0, 10);
      return s <= day && day <= endDay;
    });
  }
  function dayCell(day, entries, requests, full) {
    var cell = el("div", "cv-day" + (day === today() ? " is-today" : ""));
    var head = el("button", "cv-date", full ? dayLabel(day) : String(+day.slice(8, 10)));
    head.type = "button";
    head.setAttribute("aria-label", "Show " + dayLabel(day));
    head.addEventListener("click", function () { state.cv.mode = "day"; state.cv.anchor = day; loadCalendar(); });
    cell.appendChild(head);
    var list = el("ul", "cv-items");
    entriesOn(entries, day).forEach(function (e) {
      var li = el("li", "cv-item");
      li.setAttribute("data-kind", e.kind);
      li.textContent = (String(e.start).slice(0, 10) === day ? String(e.start).slice(11, 16) + " " : "") + (full ? (KIND_LABEL[e.kind] || e.kind) + " · " : "") + (e.title || KIND_LABEL[e.kind] || "");
      li.title = rangeLabel(e.start, e.end) + " · " + (KIND_LABEL[e.kind] || e.kind) + (e.reference ? " · " + e.reference : "");
      list.appendChild(li);
    });
    cell.appendChild(list);
    var pend = requests.filter(function (q) { return q.startDate === day; });
    if (pend.length) {
      var pl = el("ul", "cv-items cv-pending");
      pl.setAttribute("aria-label", "Pending requests, not booked");
      pend.forEach(function (q) {
        var li = el("li", "cv-item cv-item--pending", (q.startTime || "") + " " + (full ? "Pending · " + (q.serviceLabel || q.kind) + " · " + q.reference : q.reference));
        li.title = "Pending request " + q.reference + " (not booked)";
        pl.appendChild(li);
      });
      cell.appendChild(pl);
    }
    return cell;
  }
  function renderCalendar(range, entries, requests) {
    var grid = $("cvGrid");
    grid.textContent = "";
    grid.setAttribute("data-mode", state.cv.mode);
    if (state.cv.mode === "day") {
      grid.appendChild(dayCell(range.from, entries, requests, true));
      return;
    }
    var heads = el("div", "cv-heads");
    DAYS.forEach(function (d) { heads.appendChild(el("span", null, d)); });
    grid.appendChild(heads);
    var start = addDays(range.from, -weekday(range.from));
    var end = addDays(range.to, 6 - weekday(range.to));
    var body = el("div", "cv-body");
    for (var d = start; d <= end; d = addDays(d, 1)) {
      if (d < range.from || d > range.to) { body.appendChild(el("div", "cv-day is-outside")); continue; }
      body.appendChild(dayCell(d, entries, requests, state.cv.mode === "week"));
    }
    grid.appendChild(body);
  }
  function shift(n) {
    var a = state.cv.anchor || today();
    if (state.cv.mode === "day") state.cv.anchor = addDays(a, n);
    else if (state.cv.mode === "week") state.cv.anchor = addDays(a, 7 * n);
    else state.cv.anchor = new Date(Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1 + n, 1)).toISOString().slice(0, 10);
    loadCalendar();
  }
  $("cvPrev").addEventListener("click", function () { shift(-1); });
  $("cvNext").addEventListener("click", function () { shift(1); });
  $("cvToday").addEventListener("click", function () { state.cv.anchor = today(); loadCalendar(); });
  Array.prototype.forEach.call(document.querySelectorAll("[data-cv-mode]"), function (b) {
    b.addEventListener("click", function () { state.cv.mode = b.getAttribute("data-cv-mode"); loadCalendar(); });
  });
  document.addEventListener("mrkll:agenda-changed", function () { if (state.tab === "calendar") loadCalendar(); });

  // ---------- clients ----------
  function loadClients() {
    var q = $("cl-search").value.trim();
    var body = $("clList");
    body.setAttribute("aria-busy", "true");
    api("GET", "/api/admin/agenda?view=clients" + (q ? "&q=" + encodeURIComponent(q) : "")).then(function (r) {
      body.removeAttribute("aria-busy");
      body.textContent = "";
      if (r.status !== 200 || !r.json) { say("clStatus", errorText(r), "error"); return; }
      say("clStatus", "");
      var items = r.json.items || [];
      if (!items.length) {
        var tr0 = el("tr"); var td0 = el("td", "admin-hint", q ? "No client matches." : "No clients yet."); td0.colSpan = 6; tr0.appendChild(td0); body.appendChild(tr0);
        return;
      }
      items.forEach(function (c) {
        var tr = el("tr");
        var who = el("td");
        who.appendChild(el("strong", null, c.erased ? "(erased)" : c.name || "—"));
        if (c.artist) { who.appendChild(el("br")); who.appendChild(el("span", "ag-meta", c.artist)); }
        tr.appendChild(who);
        tr.appendChild(el("td", null, c.email || "—"));
        tr.appendChild(el("td", "or-meta", String(c.inquiries) + (c.open ? " (" + c.open + " open)" : "")));
        tr.appendChild(el("td", "or-meta", String(c.bookings)));
        tr.appendChild(el("td", "or-meta", c.lastInquiryAt || "—"));
        var open = el("td");
        var b = el("button", "btn btn--secondary btn--small", "Open");
        b.type = "button";
        b.setAttribute("aria-label", "Open client " + (c.name || c.email || ""));
        b.addEventListener("click", function () { openClient(c.id); });
        open.appendChild(b);
        tr.appendChild(open);
        body.appendChild(tr);
      });
    });
  }
  $("clFilters").addEventListener("submit", function (ev) { ev.preventDefault(); loadClients(); });
  $("clRefresh").addEventListener("click", loadClients);

  function openClient(id) {
    say("clDetailStatus", "");
    return api("GET", "/api/admin/agenda?client=" + encodeURIComponent(id)).then(function (r) {
      if (r.status !== 200 || !r.json) { say("clStatus", errorText(r), "error"); return; }
      renderClient(r.json.client);
      $("clDetail").hidden = false;
      $("clDetail").focus();
    });
  }
  function listInto(id, items, empty, render) {
    var box = $(id);
    box.textContent = "";
    if (!items || !items.length) { box.appendChild(el("p", "admin-hint", empty)); return; }
    items.forEach(function (x) { box.appendChild(render(x)); });
  }
  function renderClient(c) {
    state.client = c;
    $("cl-detail-title").textContent = c.erased ? "Client (personal data erased)" : (c.name || c.email || "Client");
    $("cl-name").value = c.name || "";
    $("cl-email").value = c.email || "";
    $("cl-artist").value = c.artist || "";
    $("cl-instagram").value = c.instagram || "";
    Array.prototype.forEach.call($("clForm").elements, function (f) { f.disabled = !!c.erased; });
    listInto("clInquiries", c.inquiries, "No inquiries.", function (i) {
      var row = el("div", "ag-entry");
      row.setAttribute("data-kind", i.status === "approved" ? "recording" : i.status === "rejected" ? "maintenance" : "rental");
      var b = el("button", "inline-link", i.reference);
      b.type = "button";
      b.addEventListener("click", function () { activate("pending"); openInquiry(i.id); });
      var p = el("p", "ag-title");
      p.appendChild(b);
      p.appendChild(document.createTextNode(" · " + (SERVICE[i.service] || i.service) + " · " + (STATUS[i.status] || i.status)));
      row.appendChild(p);
      row.appendChild(el("p", "ag-meta", "Received " + i.createdAt + (i.deadline ? " · deadline " + i.deadline : "")));
      return row;
    });
    listInto("clBookings", c.bookings, "No bookings with this e-mail address.", function (b) {
      var row = el("div", "ag-entry");
      row.setAttribute("data-kind", "rental");
      row.appendChild(el("p", "ag-title", rangeLabel(b.start, b.end) + " · " + (b.reference || "")));
      row.appendChild(el("p", "ag-meta", (b.kind || b.package || "") + " · " + b.status));
      return row;
    });
    listInto("clProjects", c.projects, "No Mixing & Mastering orders with this e-mail address.", function (o) {
      var row = el("div", "ag-entry");
      row.setAttribute("data-kind", "recording");
      row.appendChild(el("p", "ag-title", (o.reference || "") + " · " + (o.service || "")));
      row.appendChild(el("p", "ag-meta", o.createdAt + " · " + o.status + " · " + o.production));
      return row;
    });
    var notes = $("clNotes");
    notes.textContent = "";
    (c.notes || []).forEach(function (n) { notes.appendChild(el("li", "ag-note", n.at + " · " + n.actor + (n.inquiry ? " (" + n.inquiry + ")" : "") + ": " + n.body)); });
    if (!notes.childNodes.length) notes.appendChild(el("li", "admin-hint", "No internal notes yet."));
    $("clAddNote").disabled = !!c.erased;
    $("clErase").disabled = !!c.erased;
  }
  $("clForm").addEventListener("submit", function (ev) {
    ev.preventDefault();
    if (!state.client) return;
    say("clDetailStatus", "Saving…");
    api("POST", "/api/admin/agenda", { action: "client_update", id: state.client.id, name: $("cl-name").value, artist: $("cl-artist").value, instagram: $("cl-instagram").value })
      .then(function (r) {
        if (r.status !== 200 || !r.json) { say("clDetailStatus", errorText(r), "error"); return; }
        renderClient(r.json.client);
        say("clDetailStatus", "Profile saved.", "ok");
      });
  });
  $("clAddNote").addEventListener("click", function () {
    var body = $("cl-note").value.trim();
    if (!state.client) return;
    if (!body) { say("clDetailStatus", "Write the note first.", "error"); return; }
    api("POST", "/api/admin/agenda", { action: "note", clientId: state.client.id, body: body }).then(function (r) {
      if (r.status !== 200) { say("clDetailStatus", errorText(r), "error"); return; }
      $("cl-note").value = "";
      openClient(state.client.id).then(function () { say("clDetailStatus", "Note added.", "ok"); });
    });
  });
  $("clErase").addEventListener("click", function () {
    if (!state.client) return;
    if ($("cl-erase-confirm").value.trim() !== "ERASE") { say("clDetailStatus", "Type ERASE to confirm.", "error"); return; }
    api("POST", "/api/admin/agenda", { action: "client_erase", id: state.client.id, confirm: "ERASE" }).then(function (r) {
      if (r.status !== 200) { say("clDetailStatus", errorText(r), "error"); return; }
      $("cl-erase-confirm").value = "";
      openClient(state.client.id).then(function () { say("clDetailStatus", "Personal data erased.", "ok"); });
      loadClients();
    });
  });
  $("clClose").addEventListener("click", function () { $("clDetail").hidden = true; state.client = null; });

  // ---------- settings ----------
  function loadSettings() {
    api("GET", "/api/admin/agenda?view=settings").then(function (r) {
      var dl = $("stFacts");
      dl.textContent = "";
      if (r.status !== 200 || !r.json) { say("stStatus", errorText(r), "error"); return; }
      var s = r.json.settings || {};
      fact(dl, "Signed in as", r.json.staff);
      fact(dl, "Sign-in", s.signIn);
      fact(dl, "E-mail provider", s.emailProvider);
      fact(dl, "Sender address", s.senderAddress);
      if (s.inquiries) fact(dl, "Project inquiries", s.inquiries);
      fact(dl, "Inquiry notifications", s.inquiryNotifications);
      fact(dl, "Online payments", s.onlinePayments);
      fact(dl, "Time zone", s.timezone);
      fact(dl, "Environment", s.environment);
    });
  }
})();
