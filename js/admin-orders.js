/* MRKLL staff — Mixing & Mastering orders (studio-admin.html#orders).
   Reads and changes orders only through /api/admin/orders (signed staff
   session). Production never starts by itself: the technician checks the
   files and moves each order forward here.
   Audio analysis (js/audio-analysis.js): technical checks for every file,
   role checks for Beat + Vocals, instrument SUGGESTIONS for Full Stems.
   Suggestions are never final until the technician approves or corrects
   them (every decision is audited); the technician can always override. */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  if (!$("orders")) return;
  var current = null;
  var A = window.MrkllAudio || { WARNING_TEXT: {}, TAXONOMY: {} };
  var LIFE = {
    pending_payment: "Awaiting payment", payment_review: "CHECK PAYMENT", paid_awaiting_files: "Paid — awaiting files",
    upload_in_progress: "Upload in progress", awaiting_analysis: "Awaiting analysis", analysis_in_progress: "Analysis running",
    awaiting_technician_review: "REVIEW NEEDED", files_received: "Analysed — check & accept files", ready_for_production: "Ready for production",
    in_production: "In production", completed: "Completed", cancelled: "Cancelled", refunded: "Refunded", archived: "Archived",
  };
  var JOB = { role_validation: "Role validation (Beat + Vocals)", stem_classification: "Stem classification (Full Stems)", master_validation: "Mastering validation" };
  var FAMILY = { drums: "Drums", bass: "Bass", melodic: "Melodic", vocals: "Vocals", fx: "FX", other: "Other" };
  var REASON = { not_calibrated: "model not calibrated on MRKLL material", ambiguous: "two classes too close", low_confidence: "low confidence",
    below_auto_threshold: "below the automatic threshold", silent: "silent file", unreadable: "not a readable WAV/AIFF", not_measured: "not measured",
    no_match: "no rule matched", class_not_supported: "class not supported", quality_clipping: "clipping" };

  var PAY = { pending_payment: "Awaiting payment", paid: "Paid online", confirmed: "Confirmed by staff (no online payment)", needs_review: "CHECK PAYMENT", expired: "Expired", cancelled: "Cancelled", refunded: "Refunded" };
  // Paid online (Stripe webhook) or confirmed by staff after a WhatsApp
  // request: both open the portal and the technician's steps.
  function active(o) { return o.status === "paid" || o.status === "confirmed"; }
  function lifeLabel(o, lifecycle) {
    if (o.paymentMethod === "manual" && lifecycle === "paid_awaiting_files") return "Confirmed — awaiting files";
    return LIFE[lifecycle] || lifecycle;
  }
  var PROD = { awaiting_files: "Waiting for files", files_submitted: "Files submitted — check them", files_received: "Files received", in_production: "In production", completed: "Completed" };
  var FILE = { uploading: "Uploading / interrupted", received: "Received — not checked", accepted: "Accepted", rejected: "Rejected" };
  var SLOT = { beat: "Instrumental / beat", lead_vocals: "Lead vocals", backing_vocals: "Backing vocals", doubles: "Doubles", adlibs: "Adlibs", reference_mix: "Reference mix",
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
  function button(label, cls, onClick) {
    var b = el("button", "btn btn--small " + (cls || "btn--secondary"), label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  }
  function link(text, href) {
    var a = el("a", "inline-link", text);
    a.href = href; a.target = "_blank"; a.rel = "noopener noreferrer";
    return a;
  }
  function catLabel(code) { var t = A.TAXONOMY[code]; return t ? t[1] : code; }
  function pct(x) { return Math.round(Number(x) * 100) + " %"; }
  function fmt(h) {
    if (!h || !h.sampleRate) return h && h.error ? "format: " + h.error.replace(/_/g, " ") : "";
    var sec = h.durationSec == null ? null : Math.round(h.durationSec);
    return [h.container ? h.container.toUpperCase() : "", (h.sampleRate / 1000) + " kHz", h.bitDepth + "-bit" + (h.encoding === "float" ? " float" : ""),
      h.channels === 1 ? "mono" : h.channels === 2 ? "stereo" : h.channels + " ch", sec == null ? "" : Math.floor(sec / 60) + ":" + ("0" + (sec % 60)).slice(-2)]
      .filter(Boolean).join(" · ");
  }
  function measures(f) {
    if (!f) return "";
    var out = [];
    if (typeof f.peakDbfs === "number") out.push("peak " + f.peakDbfs.toFixed(1) + " dBFS");
    if (typeof f.rmsDbfs === "number") out.push("RMS " + f.rmsDbfs.toFixed(1) + " dBFS");
    if (f.clipEvents) out.push(f.clipEvents + " clipping events");
    if (typeof f.silentFraction === "number") out.push(Math.round(f.silentFraction * 100) + " % silence");
    if (f.effectivelyMono) out.push("mono content");
    return out.join(" · ");
  }
  // Analysis rows of a file, most trusted first: worker > server header > browser.
  function analysisOf(fileId) {
    var rows = ((current.extras && current.extras.analysis) || []).filter(function (a) { return a.fileId === fileId; });
    var by = {};
    rows.forEach(function (a) { by[a.source] = a; });
    return by;
  }
  function latestJob() { return ((current.extras && current.extras.jobs) || [])[0] || null; }
  function jobEntry(fileId) {
    var j = ((current.extras && current.extras.jobs) || []).filter(function (x) { return x.status === "done" && x.result; })[0];
    return j && j.result.files ? j.result.files.filter(function (f) { return f.fileId === fileId; })[0] : null;
  }
  function categorySelect(selected) {
    var sel = el("select");
    sel.setAttribute("aria-label", "Category");
    var groups = {};
    Object.keys(A.TAXONOMY).forEach(function (code) {
      var fam = A.TAXONOMY[code][0];
      if (!groups[fam]) { groups[fam] = el("optgroup"); groups[fam].label = FAMILY[fam] || fam; sel.appendChild(groups[fam]); }
      var o = el("option", null, A.TAXONOMY[code][1]);
      o.value = code;
      if (code === selected) o.selected = true;
      groups[fam].appendChild(o);
    });
    return sel;
  }

  function list(keepMessage) {
    if (keepMessage !== true) say("Loading orders…");
    return api("GET", "/api/admin/orders" + ($("orArchived").checked ? "?archived=1" : "")).then(function (r) {
      if (r.status !== 200) { say(errorText(r), "error"); return; }
      if (keepMessage !== true) say(r.json.orders.length ? "" : "No orders yet.");
      var body = $("orList");
      body.textContent = "";
      r.json.orders.forEach(function (o) {
        var tr = el("tr");
        var attention = o.status === "needs_review" || o.productionStatus === "files_submitted" || o.lifecycle === "awaiting_technician_review";
        tr.setAttribute("data-attention", String(attention));
        var c1 = el("td"); c1.appendChild(el("strong", null, o.reference)); c1.appendChild(el("small", null, o.serviceName + (o.artistName ? " · " + o.artistName : "") + (o.trackTitle ? " · " + o.trackTitle : ""))); c1.appendChild(el("small", null, when(o.createdAt)));
        var c2 = el("td"); c2.appendChild(el("span", null, o.customerName || "(personal data removed)")); c2.appendChild(el("small", null, o.customerEmail || ""));
        var c3 = el("td"); c3.appendChild(el("span", null, PAY[o.status] || o.status)); c3.appendChild(el("small", null, euros(o.totalCents)));
        var c4 = el("td", null, o.filesReceived + " received" + (o.missingRequired ? " · " + o.missingRequired + " required missing" : "") + (o.toReview ? " · " + o.toReview + " to review" : ""));
        var c5 = el("td", null, o.lifecycle ? lifeLabel(o, o.lifecycle) : active(o) ? PROD[o.productionStatus] || o.productionStatus : "—");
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
      if (r.json.organized === "failed") note += " The organised copy on Drive FAILED — use “Retry copy”.";
      if (r.json.renamedOnDrive === false) note += " Renaming on Drive FAILED — the new name is saved here only.";
      var bad = r.json.emailed === "failed" || r.json.organized === "failed" || r.json.renamedOnDrive === false;
      say((done || "Saved.") + note, bad ? "error" : "ok");
      return open(current.order.id).then(function () { return list(true); });
    });
  }

  function render() {
    var o = current.order;
    $("or-detail-title").textContent = o.reference + " · " + o.serviceName;
    var facts = $("orFacts");
    facts.textContent = "";
    var x = current.extras || {};
    [["Customer", o.customerName || "(personal data removed)"], ["E-mail", o.customerEmail || "—"], ["Phone", o.customerPhone || "—"],
      ["Artist", x.artistName || "—"], ["Track", o.trackTitle || "—"], ["Status", x.lifecycle ? lifeLabel(o, x.lifecycle) : "—"],
      ["Payment", o.paymentMethod === "manual"
        ? (PAY[o.status] || o.status) + " · total " + euros(o.totalCents) + " VAT included (of which VAT " + euros(o.vatCents) + ", net " + euros(o.totalCents - o.vatCents) + ") · confirmed by " + (o.confirmedBy || "staff") + " " + when(o.confirmedAt) + " · nothing recorded as paid"
        : (PAY[o.status] || o.status) + " · " + euros(o.amountPaidCents || 0) + " of " + euros(o.totalCents) + " VAT included (of which VAT " + euros(o.vatCents) + ", net " + euros(o.totalCents - o.vatCents) + ")" + (o.paidAt ? " · " + when(o.paidAt) : "")],
      ["Production", PROD[o.productionStatus] || o.productionStatus], ["Files submitted", when(o.filesSubmittedAt)],
      ["Upload link", o.linkRevokedAt ? "Revoked " + when(o.linkRevokedAt) : "Valid until " + when(o.linkExpiresAt) + " (version " + o.linkVersion + ")"],
      ["Delivery", o.deliveryUrl || "—"]].forEach(function (p) {
      facts.appendChild(el("dt", null, p[0]));
      facts.appendChild(el("dd", null, p[1]));
    });
    if (current.driveFolderUrl) {
      facts.appendChild(el("dt", null, "Drive folder"));
      var dd = el("dd");
      dd.appendChild(link("Open in Google Drive", current.driveFolderUrl));
      if (x.originalsFolderUrl) { dd.appendChild(document.createTextNode(" · ")); dd.appendChild(link("01_ORIGINALS", x.originalsFolderUrl)); }
      (x.folders || []).forEach(function (f) { dd.appendChild(document.createTextNode(" · ")); dd.appendChild(link(f.key, f.url)); });
      if (x.notesFileUrl) { dd.appendChild(document.createTextNode(" · ")); dd.appendChild(link("PROJECT_NOTES.txt", x.notesFileUrl)); }
      facts.appendChild(dd);
    }
    renderAnalysis(o, x);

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
        fileAnalysis(box, o, f);
        if (["received", "accepted", "rejected"].indexOf(f.status) >= 0 && ["completed", "in_production"].indexOf(o.productionStatus) < 0) {
          var row = el("div", "form-actions");
          if (f.driveFileId) row.appendChild(link("Preview on Drive", "https://drive.google.com/file/d/" + encodeURIComponent(f.driveFileId) + "/view"));
          if ((o.slots || []).length > 1 && active(o)) row.appendChild(roleSelect(o, f));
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
    $("orArchive").hidden = Boolean(x.archivedAt) || !(["refunded", "expired", "cancelled"].indexOf(o.status) >= 0 || o.productionStatus === "completed");
    var dec = $("orDecisions");
    dec.textContent = "";
    var names = {};
    (o.files || []).forEach(function (f) { names[f.id] = f.fileName; });
    (x.decisions || []).slice().reverse().forEach(function (d) {
      dec.appendChild(el("li", null, when(d.at) + " · " + d.actor + " · " + d.action + (d.fileId ? " · " + (names[d.fileId] || "file") : "") +
        " · " + JSON.stringify(d.before) + " → " + JSON.stringify(d.after)));
    });
    if (!dec.childNodes.length) dec.appendChild(el("li", null, "No manual decisions yet."));

    var steps = $("orSteps");
    steps.textContent = "";
    $("orDeliveryBox").hidden = true;
    if (active(o)) {
      if (o.productionStatus === "awaiting_files") {
        steps.appendChild(el("p", "admin-hint", "Waiting for the customer to upload and confirm the files."));
        if (o.paymentMethod === "manual" && !(o.files || []).length) {
          steps.appendChild(button("Cancel order (customer will not go ahead)", null, function () {
            if (window.confirm("Cancel order " + o.reference + "? Its upload link stops working. Nothing is deleted.")) post({ action: "cancel_manual", id: o.id }, "Order cancelled.");
          }));
        }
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
      steps.appendChild(el("p", "admin-hint", o.status === "needs_review" ? "The amount paid does not match the order: check it in the Stripe Dashboard before doing anything." : "Not active (not paid online, not confirmed by staff): nothing to do."));
    }
    var events = $("orEvents");
    events.textContent = "";
    (current.events || []).slice().reverse().forEach(function (e) {
      events.appendChild(el("li", null, when(e.at) + " · " + (e.actor || "system") + " · " + e.action + (e.detail && Object.keys(e.detail).length ? " " + JSON.stringify(e.detail) : "")));
    });
  }

  function renderAnalysis(o, x) {
    var box = $("orAnalysis");
    box.textContent = "";
    var j = latestJob();
    if (!j) {
      box.appendChild(el("p", "admin-hint", o.productionStatus === "awaiting_files" ? "Runs when the customer confirms the files." : "Not analysed yet."));
    } else {
      var line = (JOB[j.kind] || j.kind) + " · " + j.status + (j.attempts ? " · attempt " + j.attempts : "") + (j.finishedAt ? " · " + when(j.finishedAt) : "");
      box.appendChild(el("p", null, line));
      if (j.lastError) box.appendChild(el("p", "admin-hint", "Last error: " + j.lastError));
      if (j.result && j.result.summary && j.kind === "stem_classification") {
        var s = j.result.summary;
        box.appendChild(el("p", "admin-hint", "Suggestions: " + s.auto + " automatic · " + s.review + " to review · " + s.unclassified + " unclassified" +
          (j.result.source ? " · by " + j.result.source : "")));
      }
      var pending = ((x.classifications || []).filter(function (c) { return c.status === "pending" && c.decision !== "auto"; })).length;
      if (pending) box.appendChild(el("p", "admin-hint", pending + " file(s) wait for your decision below."));
    }
    box.appendChild(el("p", "admin-hint", "No model is calibrated on MRKLL material yet: suggestions are rule-based hints, never applied automatically. Customer audio is not sent to any third-party service."));
    if (active(o) && ["files_submitted", "files_received"].indexOf(o.productionStatus) >= 0) {
      var row = el("div", "form-actions");
      row.appendChild(button("Analyse again", null, function () { post({ action: "reprocess", id: o.id }, current.workerEnabled ? "Analysis queued for the studio worker." : "Analysis done."); }));
      if (current.workerEnabled) row.appendChild(button("Quick analysis now (no worker)", null, function () { post({ action: "reprocess", id: o.id, inline: true }, "Quick analysis done."); }));
      box.appendChild(row);
    }
  }

  function roleSelect(o, f) {
    var wrap = el("label", "admin-hint or-role");
    wrap.appendChild(document.createTextNode("Type "));
    var sel = el("select");
    (o.slots || []).forEach(function (s) {
      var opt = el("option", null, SLOT[s.slot] || s.slot);
      opt.value = s.slot;
      if (s.slot === f.slot) opt.selected = true;
      sel.appendChild(opt);
    });
    sel.addEventListener("change", function () {
      if (window.confirm("Change the type of “" + f.fileName + "” to " + (SLOT[sel.value] || sel.value) + "? This is recorded.")) post({ action: "role", id: o.id, fileId: f.id, slot: sel.value }, "File type changed.");
      else sel.value = f.slot;
    });
    wrap.appendChild(sel);
    return wrap;
  }

  function fileAnalysis(box, o, f) {
    var by = analysisOf(f.id);
    var best = by.worker || by.server_header || by.browser;
    var header = best && best.metadata ? best.metadata.header : null;
    var feats = (by.worker && by.worker.metadata.features) || (by.browser && by.browser.metadata.features) || null;
    var meta = [fmt(header), measures(feats)].filter(Boolean).join(" · ");
    if (meta) box.appendChild(el("span", "admin-hint or-meta", meta + (by.worker ? " (studio worker)" : by.server_header ? " (header checked on Drive)" : " (measured in the customer's browser)")));
    var warns = {};
    [by.worker, by.server_header, by.browser].forEach(function (a) { if (a) (a.warnings || []).forEach(function (w) { warns[w] = true; }); });
    var entry = jobEntry(f.id);
    if (entry) (entry.warnings || []).forEach(function (w) { warns[w] = true; });
    var codes = Object.keys(warns);
    if (codes.length) {
      var ul = el("ul", "or-warnings");
      codes.forEach(function (w) { ul.appendChild(el("li", null, A.WARNING_TEXT[w] || w)); });
      box.appendChild(ul);
    }
    if (entry && entry.role && o.fileProfile === "beat_vocals") box.appendChild(el("span", "admin-hint", "Role check: sounds " + (entry.role === "unclear" ? "unclear (no strong sign either way)" : "like " + (entry.role === "vocal" ? "a vocal" : "an instrumental"))));
    var c = ((current.extras && current.extras.classifications) || []).filter(function (k) { return k.fileId === f.id; })[0];
    if (c) box.appendChild(classificationBox(o, f, c));
    var copies = ((current.extras && current.extras.copies) || []).filter(function (k) { return k.fileId === f.id; });
    copies.forEach(function (k) {
      var r = el("div", "form-actions or-copy");
      r.appendChild(el("span", "admin-hint", "Copy: " + k.folderKey + "/"));
      r.appendChild(link(k.destName, k.url));
      r.appendChild(button("Rename", null, function () {
        var name = window.prompt("New name for the copy (the original keeps its name):", k.destName);
        if (name && name.trim() && name.trim() !== k.destName) post({ action: "rename_copy", copyId: k.id, name: name.trim() }, "Copy renamed.");
      }));
      box.appendChild(r);
    });
    var wantsCopy = (c && c.status !== "pending") || (!c && f.status === "accepted" && A.ROLE_COPIES && A.ROLE_COPIES[f.slot]);
    if (wantsCopy && !copies.length && ["received", "accepted"].indexOf(f.status) >= 0) {
      box.appendChild(button("Retry copy", null, function () { post({ action: "organize", id: o.id, fileId: f.id }, "Copy made."); }));
    }
  }

  function classificationBox(o, f, c) {
    var wrap = el("div", "or-class");
    var decided = c.status !== "pending";
    var head = decided
      ? (c.status === "approved" ? "Approved" : "Corrected") + ": " + catLabel(c.finalCategory) + " (" + (FAMILY[c.finalFamily] || c.finalFamily) + ")" + (c.decidedBy ? " by " + c.decidedBy : "")
      : "Suggestion: " + catLabel(c.category) + " (" + (FAMILY[c.family] || c.family) + ") · score " + pct(c.confidence) + " · margin " + pct(c.margin) + " · " +
        (c.decision === "auto" ? "automatic (calibrated model)" : c.decision === "review" ? "to review" : "unclassified");
    wrap.appendChild(el("strong", null, head));
    if (!decided) {
      var why = (c.reasons || []).map(function (r) { return REASON[r] || r; }).join(", ");
      if (why) wrap.appendChild(el("span", "admin-hint", "Why not automatic: " + why));
      if ((c.alternatives || []).length) wrap.appendChild(el("span", "admin-hint", "Alternatives: " + c.alternatives.map(function (a) { return catLabel(a.category) + " " + pct(a.score); }).join(" · ")));
      wrap.appendChild(el("span", "admin-hint", "Model: " + c.model + (c.calibrated ? " (calibrated)" : " (not calibrated — scores are not probabilities)")));
    }
    if (active(o) && ["in_production", "completed"].indexOf(o.productionStatus) < 0) {
      var row = el("div", "form-actions");
      if (!decided) row.appendChild(button("Approve " + catLabel(c.category), "btn--primary", function () { post({ action: "classify", classificationId: c.id, decision: "approve" }, "Suggestion approved."); }));
      var sel = categorySelect(decided ? c.finalCategory : c.category);
      row.appendChild(sel);
      row.appendChild(button(decided ? "Change" : "Correct", null, function () { post({ action: "classify", classificationId: c.id, decision: "correct", category: sel.value }, "Category set to " + catLabel(sel.value) + "."); }));
      wrap.appendChild(row);
    }
    return wrap;
  }

  $("orArchived").addEventListener("change", function () { list(); });
  $("orArchive").addEventListener("click", function () {
    if (current && window.confirm("Archive this order? It disappears from the default list. Nothing is deleted.")) post({ action: "archive", id: current.order.id }, "Order archived.");
  });
  $("orRefresh").addEventListener("click", function () { list(); });
  $("orClose").addEventListener("click", function () { $("orDetail").hidden = true; current = null; });
  $("orRenew").addEventListener("click", function () {
    if (current && window.confirm("Send " + current.order.customerEmail + " a new upload link? The current link stops working.")) post({ action: "link", id: current.order.id, mode: "renew", days: 30 }, "New link created.");
  });
  $("orRevoke").addEventListener("click", function () {
    if (current && window.confirm("Revoke the upload link? The customer can no longer upload until you send a new one.")) post({ action: "link", id: current.order.id, mode: "revoke" }, "Link revoked.");
  });
  document.addEventListener("mrkll:admin-signed-in", function () { list(); });
  // An order confirmed from a WhatsApp request (js/admin-requests.js).
  document.addEventListener("mrkll:orders-changed", function () { list(true); });
})();
