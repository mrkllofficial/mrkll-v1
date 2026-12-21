/* MRKLL staff — WhatsApp requests (studio-admin.html#requests).
   Every request the website registered before the customer opened
   WhatsApp (migration 9): service, requested time and price snapshot —
   no name, e-mail, phone or notes, which only travel in WhatsApp.
   A request reserves nothing. Staff find it by the reference written in
   the customer's message, then:
     - mark it as contacted, decline it, or mark it withdrawn;
     - Recording / Rental / project: confirm it as a booking
       (/api/admin/agenda "request_confirm": the server re-checks overlaps,
       cleaning buffer and closures under lock; a conflict changes nothing;
       a start within 24 hours needs the explicit short-notice tick, which
       is audited and never skips those checks);
     - Mix & Master: confirm the order without online payment
       (/api/admin/orders "confirm_request"): status "confirmed", nothing
       recorded as paid. With the upload portal off (the first public
       version) no link is made: staff send the customer the link for the
       files on WhatsApp; with it on, a private upload link to share by
       WhatsApp or e-mail. */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  if (!$("requests")) return;

  var STATUS = { prepared: "Pending", contacted: "Contacted", confirmed: "Confirmed", declined: "Declined", cancelled: "Withdrawn", expired: "Expired" };
  var KIND = { recording: "Recording", rental: "Studio rental", mix: "Mix & Master", project: "Project" };
  var ORDERS = window.MrkllOrders || { SERVICES: {} };
  var state = { status: "open", current: null, busy: false, portal: false };

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }
  function euros(c) { return c === null || c === undefined ? "—" : "€" + (Number(c) / 100).toFixed(2); }
  function say(id, text, tone) { $(id).textContent = text || ""; $(id).setAttribute("data-tone", tone || ""); }
  // CSRF token of the staff session (cookie set by /api/admin/session),
  // sent back on every change; the server compares it with the session.
  function csrfToken() {
    var m = /(?:^|;\s*)__Host-mrkll_csrf=([^;]+)/.exec(document.cookie);
    return m ? m[1] : "";
  }
  function api(method, url, body) {
    var opts = { method: method, credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } };
    if (method !== "GET") opts.headers["X-CSRF-Token"] = csrfToken();
    if (body) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
    return fetch(url, opts).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (j) { return { status: r.status, json: j }; });
    }, function () { return { status: 0, json: null }; });
  }
  function errorText(r) {
    if (r.status === 0) return "No connection.";
    return (r.json && r.json.error && r.json.error.message) || "Something went wrong (" + r.status + ").";
  }
  function errorCode(r) { return r.json && r.json.error && r.json.error.code; }
  function button(label, cls, onClick) {
    var b = el("button", "btn btn--small " + (cls || "btn--secondary"), label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  }
  function when(r) {
    if (r.startDate) {
      return r.startDate + " " + r.startTime + " – " + (r.endDate && r.endDate !== r.startDate ? r.endDate + " " : "") + (r.endTime || "");
    }
    if (r.preferredDate) return r.preferredDate + " (preferred date)";
    return r.kind === "mix" ? "No date (files online)" : "Flexible";
  }

  /* ---------- list ---------- */

  function query() {
    var p = [];
    if (state.status) p.push("status=" + encodeURIComponent(state.status));
    if ($("rq-kind").value) p.push("kind=" + encodeURIComponent($("rq-kind").value));
    if ($("rq-from").value) p.push("from=" + encodeURIComponent($("rq-from").value));
    if ($("rq-to").value) p.push("to=" + encodeURIComponent($("rq-to").value));
    var q = $("rq-search").value.trim().toUpperCase();
    if (q) p.push("q=" + encodeURIComponent(q));
    return "/api/admin/agenda?view=requests&" + p.join("&");
  }

  function renderCounts(counts) {
    Array.prototype.forEach.call(document.querySelectorAll("[data-rq-status]"), function (b) {
      var s = b.getAttribute("data-rq-status");
      var n = s === "open" ? (counts.prepared || 0) + (counts.contacted || 0) : counts[s] || 0;
      b.querySelector("span").textContent = String(n);
      b.setAttribute("aria-pressed", String(s === state.status));
    });
  }

  function list(keepMessage) {
    if (keepMessage !== true) say("rqStatus", "Loading requests…");
    return api("GET", query()).then(function (r) {
      if (r.status !== 200) { say("rqStatus", errorText(r), "error"); return; }
      renderCounts(r.json.counts || {});
      var items = r.json.items || [];
      if (keepMessage !== true) say("rqStatus", items.length ? "" : "No requests here.");
      var body = $("rqList");
      body.textContent = "";
      items.forEach(function (q) {
        var tr = el("tr");
        var warn = (q.conflicts || []).length > 0;
        tr.setAttribute("data-attention", String(warn));
        var c1 = el("td"); c1.appendChild(el("strong", null, q.reference)); c1.appendChild(el("small", null, "Registered " + (q.createdAt || "")));
        var c2 = el("td"); c2.appendChild(el("span", null, KIND[q.kind] || q.kind)); c2.appendChild(el("small", null, q.serviceLabel || ""));
        var c3 = el("td"); c3.appendChild(el("span", null, when(q)));
        if (warn) c3.appendChild(el("small", "rq-warn", "Conflict: the time is no longer free"));
        else if ((q.overlappingRequests || []).length) c3.appendChild(el("small", null, "Also requested by " + q.overlappingRequests.join(", ")));
        if (q.withinNotice && (q.status === "prepared" || q.status === "contacted")) c3.appendChild(el("small", "rq-warn", "Less than 24 hours ahead"));
        var c4 = el("td", null, euros(q.grossCents));
        var c5 = el("td", null, STATUS[q.status] || q.status);
        var c6 = el("td"); c6.appendChild(button("Open", null, function () { open(q.id); }));
        [c1, c2, c3, c4, c5, c6].forEach(function (c) { tr.appendChild(c); });
        body.appendChild(tr);
      });
    });
  }

  /* ---------- detail ---------- */

  function open(id) {
    say("rqDetailStatus", "Loading…");
    $("rqDetail").hidden = false;
    return api("GET", "/api/admin/agenda?request=" + encodeURIComponent(id)).then(function (r) {
      if (r.status !== 200) { say("rqDetailStatus", errorText(r), "error"); return; }
      state.current = r.json.request;
      render(state.current);
      $("rqDetail").focus();
    });
  }

  function fact(dl, k, v) {
    if (v === null || v === undefined || v === "") return;
    dl.appendChild(el("dt", null, k));
    dl.appendChild(el("dd", null, v));
  }

  function render(q) {
    say("rqDetailStatus", "");
    $("rq-detail-title").textContent = "Request " + q.reference;
    var dl = $("rqFacts");
    dl.textContent = "";
    fact(dl, "Status", STATUS[q.status] || q.status);
    fact(dl, "Service", (KIND[q.kind] || q.kind) + " · " + (q.serviceLabel || ""));
    fact(dl, "Requested", when(q) + (q.startDate ? " (Barcelona time)" : ""));
    if (q.grossCents !== null) fact(dl, "Price at registration", euros(q.grossCents) + " VAT included (of which VAT " + euros(q.vatCents) + ", net " + euros(q.netCents) + ")");
    fact(dl, "Registered", q.createdAt);
    fact(dl, "Contacted", q.contactedAt);
    fact(dl, "Decided", q.decidedAt ? q.decidedAt + (q.decidedBy ? " by " + q.decidedBy : "") : "");
    fact(dl, "Staff note", q.staffNote);
    if (q.expiresAt) fact(dl, "Expires", q.expiresAt + " if not confirmed (deleted 90 days after registration)");
    if (q.booking) fact(dl, "Booking", q.booking.reference + " · " + q.booking.start + " – " + q.booking.end + " · " + euros(q.booking.priceCents) + (q.shortNotice ? " · short-notice exception" : ""));
    if (q.mixOrder) fact(dl, "Order", q.mixOrder.reference + " · " + q.mixOrder.status + " · " + euros(q.mixOrder.totalCents));

    var warn = $("rqConflicts");
    warn.textContent = "";
    (q.conflicts || []).forEach(function (c) { warn.appendChild(el("li", null, "Conflict: " + c)); });
    if ((q.overlappingRequests || []).length) warn.appendChild(el("li", null, "Other open requests for an overlapping time: " + q.overlappingRequests.join(", ") + " (only one can be confirmed)."));
    if (q.withinNotice && (q.status === "prepared" || q.status === "contacted")) warn.appendChild(el("li", null, "Starts in less than 24 hours: confirming needs the short-notice exception."));
    warn.hidden = !warn.children.length;

    var openReq = q.status === "prepared" || q.status === "contacted";
    var actions = $("rqActions");
    actions.textContent = "";
    if (q.status === "prepared") actions.appendChild(button("Mark as contacted", null, function () { setStatus("contacted"); }));
    if (openReq) {
      actions.appendChild(button("Decline", null, function () { setStatus("declined"); }));
      actions.appendChild(button("Withdrawn by customer", null, function () { setStatus("cancelled"); }));
    }
    $("rqBookingForm").hidden = !(openReq && q.kind !== "mix");
    $("rqOrderForm").hidden = !(openReq && q.kind === "mix");
    $("rqLinkBox").hidden = true;
    if (openReq && q.kind !== "mix") fillBookingForm(q);
    if (openReq && q.kind === "mix") fillOrderForm(q);
  }

  function setStatus(status) {
    var q = state.current;
    var label = { contacted: "Mark " + q.reference + " as contacted?", declined: "Decline " + q.reference + "?", cancelled: "Mark " + q.reference + " as withdrawn by the customer?" }[status];
    var note = status === "contacted" ? "" : window.prompt(label + " Optional note (kept with the request, no personal data):", "");
    if (note === null) return;
    if (status === "contacted" && !window.confirm(label)) return;
    api("POST", "/api/admin/agenda", { action: "request_status", id: q.id, status: status, note: note || null }).then(function (r) {
      if (r.status !== 200) { say("rqDetailStatus", errorText(r), "error"); return; }
      state.current = r.json.request;
      render(state.current);
      say("rqDetailStatus", STATUS[status] + ".", "ok");
      list(true);
    });
  }

  /* ---------- confirm as a booking (Recording, Rental, project) ---------- */

  function fillBookingForm(q) {
    var f = $("rqBookingForm");
    f.reset();
    $("rqKindField").hidden = q.kind !== "project";
    $("rq-bkind").value = q.kind === "rental" ? "rental" : "recording";
    $("rq-start-date").value = q.startDate || q.preferredDate || "";
    $("rq-start-time").value = q.startTime || "";
    $("rq-end-date").value = q.endDate || q.startDate || q.preferredDate || "";
    $("rq-end-time").value = q.endTime || "";
    $("rq-price").value = q.grossCents !== null ? (q.grossCents / 100).toFixed(2) : "";
    $("rqShortField").hidden = !q.withinNotice;
    $("rq-short").checked = false;
  }

  $("rqBookingForm").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var q = state.current;
    if (!q || state.busy) return;
    var name = $("rq-name").value.trim();
    if (!name) { say("rqDetailStatus", "Enter the name of the client or artist (from the WhatsApp message).", "error"); $("rq-name").focus(); return; }
    var price = $("rq-price").value.trim();
    var priceCents = price === "" ? null : Math.round(Number(price) * 100);
    if (priceCents !== null && !(priceCents >= 0)) { say("rqDetailStatus", "The amount is not valid.", "error"); return; }
    var start = $("rq-start-date").value, startT = $("rq-start-time").value, end = $("rq-end-date").value, endT = $("rq-end-time").value;
    if (!start || !startT || !end || !endT) { say("rqDetailStatus", "Enter the start and the end of the session.", "error"); return; }
    var kind = q.kind === "project" ? $("rq-bkind").value : q.kind;
    var short = !$("rqShortField").hidden && $("rq-short").checked;
    var changed = (start !== q.startDate || startT !== q.startTime || end !== q.endDate || endT !== q.endTime);
    var text = "Confirm " + q.reference + " as a " + (kind === "rental" ? "studio rental" : "recording session") + "?\n\n" +
      start + " " + startT + " – " + end + " " + endT + (changed ? " (changed from the request)" : "") + "\n" +
      name + " · " + (priceCents === null ? "no amount" : euros(priceCents) + (priceCents !== q.grossCents && q.grossCents !== null ? " (requested " + euros(q.grossCents) + ")" : "")) +
      (short ? "\nShort-notice exception (recorded in the change log)." : "") +
      "\n\nThe room is blocked from now on, plus the 30-minute cleaning buffer.";
    if (!window.confirm(text)) return;
    state.busy = true;
    say("rqDetailStatus", "Checking the agenda and confirming…");
    api("POST", "/api/admin/agenda", {
      action: "request_confirm", id: q.id, bookingKind: q.kind === "project" ? kind : null,
      startDate: start, startTime: startT, endDate: end, endTime: endT,
      name: name, email: $("rq-email").value.trim(), phone: $("rq-phone").value.trim(), note: $("rq-note").value.trim(),
      priceCents: priceCents, shortNotice: short,
    }).then(function (r) {
      state.busy = false;
      if (r.status !== 200) {
        if (errorCode(r) === "REQUEST_SHORT_NOTICE") { $("rqShortField").hidden = false; $("rq-short").focus(); }
        say("rqDetailStatus", errorText(r) + (r.status === 409 ? " Nothing was changed: the request is still open." : ""), "error");
        return;
      }
      state.current = r.json.request;
      render(state.current);
      say("rqDetailStatus", "Confirmed: booking " + (state.current.booking ? state.current.booking.reference : "") + " is in the agenda. Tell the customer on WhatsApp.", "ok");
      list(true);
      document.dispatchEvent(new CustomEvent("mrkll:agenda-changed"));
    });
  });

  /* ---------- confirm a Mix & Master order (no online payment) ---------- */

  function totalOf(serviceId) {
    var s = ORDERS.SERVICES[serviceId];
    return s ? s.grossCents : null; // final price, VAT included
  }

  function fillOrderForm(q) {
    var f = $("rqOrderForm");
    f.reset();
    var sel = $("rq-service");
    sel.textContent = "";
    Object.keys(ORDERS.SERVICES).forEach(function (id) {
      var o = el("option", null, ORDERS.SERVICES[id].name + " · " + euros(totalOf(id)) + " VAT incl.");
      o.value = id;
      if (id === q.serviceId) o.selected = true;
      sel.appendChild(o);
    });
    $("rq-total").value = q.grossCents !== null ? (q.grossCents / 100).toFixed(2) : (totalOf(sel.value) / 100).toFixed(2);
    $("rq-days").value = "60";
  }

  $("rq-service").addEventListener("change", function () {
    var t = totalOf($("rq-service").value);
    if (t !== null) $("rq-total").value = (t / 100).toFixed(2);
  });

  $("rqOrderForm").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var q = state.current;
    if (!q || state.busy) return;
    var name = $("rq-oname").value.trim(), email = $("rq-oemail").value.trim();
    if (name.length < 2) { say("rqDetailStatus", "Enter the customer's name.", "error"); $("rq-oname").focus(); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { say("rqDetailStatus", "Enter a valid e-mail (needed for the order and its updates).", "error"); $("rq-oemail").focus(); return; }
    var totalCents = Math.round(Number($("rq-total").value) * 100);
    if (!(totalCents > 0)) { say("rqDetailStatus", "Confirm the total.", "error"); return; }
    var serviceId = $("rq-service").value;
    var send = state.portal && $("rq-send").checked;
    if (!window.confirm("Confirm order " + q.reference + " — " + (ORDERS.SERVICES[serviceId] ? ORDERS.SERVICES[serviceId].name : serviceId) + ", " + euros(totalCents) + " VAT included?\n\n" +
      "The order becomes “Confirmed — awaiting files”. Nothing is recorded as paid: payment is arranged directly with the customer." +
      (!state.portal ? "\nNo upload link is made on the website: send the customer the link for the files on WhatsApp yourself."
        : send ? "\nThe upload link is e-mailed to " + email + "." : "\nThe upload link is shown here for you to share."))) return;
    state.busy = true;
    say("rqDetailStatus", "Confirming the order…");
    api("POST", "/api/admin/orders", {
      action: "confirm_request", requestId: q.id, serviceId: serviceId, totalCents: totalCents,
      name: name, email: email, phone: $("rq-ophone").value.trim(), track: $("rq-track").value.trim(), artist: $("rq-artist").value.trim(),
      linkDays: Number($("rq-days").value) || 60, sendEmail: send,
    }).then(function (r) {
      state.busy = false;
      if (r.status !== 200) { say("rqDetailStatus", errorText(r), "error"); return; }
      var res = r.json;
      state.current = res.request || state.current;
      render(state.current);
      if (res.filesBy === "whatsapp") {
        $("rqLinkBox").hidden = true;
        say("rqDetailStatus", "Order " + (res.order ? res.order.reference : "") + " confirmed — awaiting files. Now contact the customer on WhatsApp and send them the link for their files.", "ok");
        list(true);
        document.dispatchEvent(new CustomEvent("mrkll:orders-changed"));
        return;
      }
      showLink(res, name, $("rq-ophone").value.trim() || (res.order && res.order.customerPhone) || "");
      var mailed = res.emailed === "sent" || res.emailed === "skipped"; // skipped: already sent before
      say("rqDetailStatus", "Order " + (res.order ? res.order.reference : "") + " confirmed — awaiting files." +
        (mailed ? " The upload link was e-mailed." : send && res.uploadUrl ? " The e-mail could not be sent: share the link below." : ""), send && !mailed ? "error" : "ok");
      list(true);
      document.dispatchEvent(new CustomEvent("mrkll:orders-changed"));
    });
  });

  // The private upload link, shown once to staff to share. Same link
  // mechanism as a paid order (only its hash is stored on the server).
  function showLink(res, name, phone) {
    var box = $("rqLinkBox");
    var order = res.order || {};
    if (!res.uploadUrl) {
      box.hidden = false;
      $("rq-link").value = "";
      $("rqLinkHint").textContent = "No upload link could be made now. Create one from the order (Upload link → Send a new link).";
      $("rqLinkWa").hidden = true;
      return;
    }
    $("rq-link").value = res.uploadUrl;
    $("rqLinkHint").textContent = "Private link for " + (order.reference || "the order") + (order.linkExpiresAt ? ", valid until " + String(order.linkExpiresAt).slice(0, 10) : "") +
      ". Anyone with it can upload to this order: share it only with the customer. Creating a new link later stops this one.";
    var digits = String(phone || "").replace(/[^0-9]/g, "").replace(/^00/, "");
    if (digits.length === 9) digits = "34" + digits;
    var text = "Hello " + name + ", your MRKLL Studios order " + (order.reference || "") + " is confirmed — awaiting your files.\n" +
      "Upload them here (private link, only for you): " + res.uploadUrl + "\n" +
      "No payment is taken through this link: payment is arranged directly with MRKLL Studios.";
    var wa = $("rqLinkWa");
    wa.href = "https://wa.me/" + (digits.length >= 8 ? digits : "") + "?text=" + encodeURIComponent(text);
    wa.hidden = false;
    box.hidden = false;
  }

  $("rqCopy").addEventListener("click", function () {
    var input = $("rq-link");
    if (!input.value) return;
    var done = function () { say("rqDetailStatus", "Link copied.", "ok"); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(input.value).then(done, function () { input.select(); });
    else { input.select(); try { document.execCommand("copy"); done(); } catch (e) { /* selected: copy by hand */ } }
  });

  /* ---------- wiring ---------- */

  Array.prototype.forEach.call(document.querySelectorAll("[data-rq-status]"), function (b) {
    b.addEventListener("click", function () { state.status = b.getAttribute("data-rq-status"); list(); });
  });
  $("rqFilters").addEventListener("submit", function (ev) { ev.preventDefault(); list(); });
  $("rqRefresh").addEventListener("click", function () { list(); });
  $("rqClose").addEventListener("click", function () { $("rqDetail").hidden = true; state.current = null; });
  document.addEventListener("mrkll:admin-signed-in", function (ev) {
    state.portal = Boolean(ev.detail && ev.detail.features && ev.detail.features.uploadPortal === true);
    list();
  });
})();
