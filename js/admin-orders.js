/* MRKLL staff — Mixing & Mastering orders (studio-admin.html#orders).
   Reads and changes orders only through /api/admin/orders (signed staff
   session). Production never starts by itself: the technician checks the
   files and moves each order forward here. */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  if (!$("orders")) return;
  var current = null;

  var PAY = { pending_payment: "Awaiting payment", paid: "Paid", needs_review: "CHECK PAYMENT", expired: "Expired", cancelled: "Cancelled", refunded: "Refunded" };
  var PROD = { awaiting_files: "Waiting for files", files_submitted: "Files submitted — check them", files_received: "Files received", in_production: "In production", completed: "Completed" };
  var FILE = { uploading: "Uploading / interrupted", received: "Received — not checked", accepted: "Accepted", rejected: "Rejected" };
  var SLOT = { beat: "Instrumental / beat", lead_vocals: "Lead vocals", backing_vocals: "Backing vocals", adlibs: "Adlibs", reference_mix: "Reference mix",
    instrument_stems: "Instrumental stems", vocal_stems: "Vocal tracks", stereo_mix: "Final stereo mix", reference_track: "Reference track" };

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }
  function euros(c) { return "€" + (c / 100).toFixed(2); }
  function when(iso) { return iso ? new Date(iso).toLocaleString("en-GB", { timeZone: "Europe/Madrid", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "—"; }
  function mb(n) { return (Number(n) / 1048576).toFixed(1) + " MB"; }
  function say(text, tone) { $("orStatus").textContent = text || ""; $("orStatus").setAttribute("data-tone", tone || ""); }
  function api(method, url, body) {
    var opts = { method: method, credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } };
    if (body) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
    return fetch(url, opts).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (j) { return { status: r.status, json: j }; });
    }, function () { return { status: 0, json: null }; });
  }
  function errorText(r) {
    if (r.status === 0) return "No connection.";
    return (r.json && r.json.error && r.json.error.message) || "Something went wrong (" + r.status + ").";
  }
  function button(label, cls, onClick) {
    var b = el("button", "btn btn--small " + (cls || "btn--secondary"), label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  }

  function list(keepMessage) {
    if (keepMessage !== true) say("Loading orders…");
    return api("GET", "/api/admin/orders").then(function (r) {
      if (r.status !== 200) { say(errorText(r), "error"); return; }
      if (keepMessage !== true) say(r.json.orders.length ? "" : "No orders yet.");
      var body = $("orList");
      body.textContent = "";
      r.json.orders.forEach(function (o) {
        var tr = el("tr");
        var attention = o.status === "needs_review" || o.productionStatus === "files_submitted";
        tr.setAttribute("data-attention", String(attention));
        var c1 = el("td"); c1.appendChild(el("strong", null, o.reference)); c1.appendChild(el("small", null, o.serviceName + (o.trackTitle ? " · " + o.trackTitle : ""))); c1.appendChild(el("small", null, when(o.createdAt)));
        var c2 = el("td"); c2.appendChild(el("span", null, o.customerName || "(personal data removed)")); c2.appendChild(el("small", null, o.customerEmail || ""));
        var c3 = el("td"); c3.appendChild(el("span", null, PAY[o.status] || o.status)); c3.appendChild(el("small", null, euros(o.totalCents)));
        var c4 = el("td", null, o.filesReceived + " received" + (o.missingRequired ? " · " + o.missingRequired + " required missing" : ""));
        var c5 = el("td", null, o.status === "paid" ? PROD[o.productionStatus] || o.productionStatus : "—");
        var c6 = el("td"); c6.appendChild(button("Open", null, function () { open(o.id); }));
        [c1, c2, c3, c4, c5, c6].forEach(function (c) { tr.appendChild(c); });
        body.appendChild(tr);
      });
    });
  }

  function open(id) {
    return api("GET", "/api/admin/orders?id=" + encodeURIComponent(id)).then(function (r) {
      if (r.status !== 200) { say(errorText(r), "error"); return; }
      current = r.json;
      render();
      $("orDetail").hidden = false;
      $("orDetail").focus();
    });
  }

  function post(body, done) {
    return api("POST", "/api/admin/orders", body).then(function (r) {
      if (r.status !== 200) { window.alert(errorText(r)); return; }
      var note = r.json.emailed === "sent" ? " The customer was e-mailed." : r.json.emailed === "failed" ? " The customer e-mail FAILED — contact them directly." : "";
      say((done || "Saved.") + note, r.json.emailed === "failed" ? "error" : "ok");
      return open(current.order.id).then(function () { return list(true); });
    });
  }

  function render() {
    var o = current.order;
    $("or-detail-title").textContent = o.reference + " · " + o.serviceName;
    var facts = $("orFacts");
    facts.textContent = "";
    [["Customer", o.customerName || "(personal data removed)"], ["E-mail", o.customerEmail || "—"], ["Phone", o.customerPhone || "—"], ["Track", o.trackTitle || "—"],
      ["Payment", (PAY[o.status] || o.status) + " · " + euros(o.amountPaidCents || 0) + " of " + euros(o.totalCents) + " (VAT " + euros(o.vatCents) + ")" + (o.paidAt ? " · " + when(o.paidAt) : "")],
      ["Production", PROD[o.productionStatus] || o.productionStatus], ["Files submitted", when(o.filesSubmittedAt)],
      ["Upload link", o.linkRevokedAt ? "Revoked " + when(o.linkRevokedAt) : "Valid until " + when(o.linkExpiresAt) + " (version " + o.linkVersion + ")"],
      ["Delivery", o.deliveryUrl || "—"]].forEach(function (p) {
      facts.appendChild(el("dt", null, p[0]));
      facts.appendChild(el("dd", null, p[1]));
    });
    if (current.driveFolderUrl) {
      facts.appendChild(el("dt", null, "Drive folder"));
      var dd = el("dd");
      var a = el("a", "inline-link", "Open in Google Drive");
      a.href = current.driveFolderUrl; a.target = "_blank"; a.rel = "noopener noreferrer";
      dd.appendChild(a);
      facts.appendChild(dd);
    }

    var files = $("orFiles");
    files.textContent = "";
    (o.slots || []).forEach(function (s) {
      var mine = (o.files || []).filter(function (f) { return f.slot === s.slot; });
      if (!mine.length) {
        files.appendChild(el("p", "admin-hint", (SLOT[s.slot] || s.slot) + ": " + (s.required ? "REQUIRED — missing" : "optional — none")));
        return;
      }
      mine.forEach(function (f) {
        var box = el("div", "ag-entry or-file");
        box.appendChild(el("strong", null, (SLOT[f.slot] || f.slot) + ": " + f.fileName));
        box.appendChild(el("span", "admin-hint", mb(f.sizeBytes) + " · " + (FILE[f.status] || f.status) + (f.checkedBy ? " by " + f.checkedBy : "") + (f.checkNote ? " — “" + f.checkNote + "”" : "")));
        // Exact size and the checksum Google computed, compared with the one
        // computed in the customer's browser before the upload.
        if (f.driveMd5) {
          var same = String(f.driveMd5).toLowerCase() === String(f.clientMd5 || "").toLowerCase();
          box.appendChild(el("span", "admin-hint or-md5", Number(f.sizeBytes).toLocaleString("en-GB") + " bytes · MD5 " + f.driveMd5 +
            (same ? " (Drive = upload ✓)" : " (does not match the upload!)")));
        }
        if (["received", "accepted", "rejected"].indexOf(f.status) >= 0 && ["completed", "in_production"].indexOf(o.productionStatus) < 0) {
          var row = el("div", "form-actions");
          if (f.status !== "accepted") row.appendChild(button("Accept", "btn--primary", function () { post({ action: "check_file", fileId: f.id, accept: true }, "File accepted."); }));
          if (f.status !== "rejected") row.appendChild(button("Ask for a new export", null, function () {
            var note = window.prompt("What is wrong with “" + f.fileName + "”? The customer receives this note by e-mail.");
            if (note && note.trim().length >= 3) post({ action: "check_file", fileId: f.id, accept: false, note: note.trim() }, "File rejected.");
          }));
          box.appendChild(row);
        }
        files.appendChild(box);
      });
    });
    $("orNotes").textContent = o.customerNotes || "—";

    var steps = $("orSteps");
    steps.textContent = "";
    $("orDeliveryBox").hidden = true;
    if (o.status === "paid") {
      if (o.productionStatus === "awaiting_files") {
        steps.appendChild(el("p", "admin-hint", "Waiting for the customer to upload and confirm the files."));
      }
      if (o.productionStatus === "files_submitted") {
        steps.appendChild(button("Mark files received (all required accepted)", "btn--primary", function () { post({ action: "set_status", id: o.id, status: "files_received" }, "Files marked as received."); }));
      }
      if (o.productionStatus === "files_received") {
        steps.appendChild(button("Start production", "btn--primary", function () { post({ action: "set_status", id: o.id, status: "in_production" }, "Production started."); }));
      }
      if (o.productionStatus === "in_production") {
        $("orDeliveryBox").hidden = false;
        steps.appendChild(button("Complete and send delivery link", "btn--primary", function () {
          var url = $("or-delivery").value.trim();
          if (!/^https:\/\//.test(url)) { window.alert("Enter the https delivery link first."); return; }
          if (window.confirm("Send the delivery link to " + o.customerEmail + " and mark the order completed?")) post({ action: "set_status", id: o.id, status: "completed", deliveryUrl: url }, "Order completed.");
        }));
      }
      if (o.productionStatus !== "awaiting_files" && o.productionStatus !== "completed") {
        steps.appendChild(button("Reopen uploads", null, function () {
          if (window.confirm("Let the customer change files again?")) post({ action: "set_status", id: o.id, status: "awaiting_files" }, "Uploads reopened.");
        }));
      }
    } else {
      steps.appendChild(el("p", "admin-hint", o.status === "needs_review" ? "The amount paid does not match the order: check it in the Stripe Dashboard before doing anything." : "Not paid: nothing to do."));
    }
    var events = $("orEvents");
    events.textContent = "";
    (current.events || []).slice().reverse().forEach(function (e) {
      events.appendChild(el("li", null, when(e.at) + " · " + (e.actor || "system") + " · " + e.action + (e.detail && Object.keys(e.detail).length ? " " + JSON.stringify(e.detail) : "")));
    });
  }

  $("orRefresh").addEventListener("click", function () { list(); });
  $("orClose").addEventListener("click", function () { $("orDetail").hidden = true; current = null; });
  $("orRenew").addEventListener("click", function () {
    if (current && window.confirm("Send " + current.order.customerEmail + " a new upload link? The current link stops working.")) post({ action: "link", id: current.order.id, mode: "renew", days: 30 }, "New link sent.");
  });
  $("orRevoke").addEventListener("click", function () {
    if (current && window.confirm("Revoke the upload link? The customer can no longer upload until you send a new one.")) post({ action: "link", id: current.order.id, mode: "revoke" }, "Link revoked.");
  });
  document.addEventListener("mrkll:admin-signed-in", function () { list(); });
})();
