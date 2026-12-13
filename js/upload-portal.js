/* MRKLL — private upload portal for a Mixing & Mastering order (upload.html#t=…).
 *
 * The link token stays in the URL fragment and is only sent in the body of
 * POST /api/mix-orders?op=upload. For each file the page
 *   1. computes the MD5 locally,
 *   2. asks the server for a one-file Google Drive upload session,
 *   3. sends the bytes DIRECTLY to Google in 8 MiB chunks (nothing passes
 *      through our servers), resuming from the offset Google confirms after
 *      any interruption — also after a reload, when the same file is chosen
 *      again (the session URL is remembered in this browser only),
 *   4. asks the server to verify the file on Drive (folder, size, MD5).
 * Files are uploaded one at a time; the customer confirms when every
 * required file has arrived. No Google token ever reaches this page.
 */
(function () {
  "use strict";

  var core = window.MrkllUpload;
  var cfg = window.MrkllOrders || { SLOT_HINTS: {} };
  var $ = function (id) { return document.getElementById(id); };
  var m = /[#&]t=([A-Za-z0-9_-]{51})(?:&|$)/.exec(window.location.hash || "");
  var token = m ? m[1] : null;

  var STATUS = {
    awaiting_files: "Waiting for your files",
    files_submitted: "Files sent — being checked",
    files_received: "Files checked — production starts soon",
    in_production: "In production",
    completed: "Completed",
  };

  var state = { order: null, chunk: 8 * 1048576, max: 5 * 1073741824, jobs: [], running: false, seq: 0 };

  /* ---------- helpers ---------- */

  function mb(n) { return n >= 1073741824 ? (n / 1073741824).toFixed(2) + " GB" : (n / 1048576).toFixed(1) + " MB"; }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }
  function notice(text, tone) {
    var n = $("portalNotice");
    n.textContent = text || "";
    n.setAttribute("data-tone", tone || "");
    n.hidden = !text;
  }
  function storeKey() { return "mrkll.uploads." + (state.order ? state.order.reference : "x"); }
  function readStore() {
    try { return JSON.parse(window.localStorage.getItem(storeKey()) || "{}") || {}; } catch (e) { return {}; }
  }
  function writeStore(fileId, value) {
    try {
      var s = readStore();
      if (value) s[fileId] = value; else delete s[fileId];
      window.localStorage.setItem(storeKey(), JSON.stringify(s));
    } catch (e) { /* private mode: resuming after a reload is not possible */ }
  }
  function editable() {
    return state.order && (state.order.productionStatus === "awaiting_files" || state.order.productionStatus === "files_submitted");
  }
  function busy() {
    return state.jobs.some(function (j) { return ["hashing", "queued", "starting", "uploading", "verifying"].indexOf(j.status) >= 0; });
  }

  function api(action, extra) {
    var body = { token: token, action: action };
    for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) body[k] = extra[k];
    return fetch("/api/mix-orders?op=upload", {
      method: "POST", cache: "no-store", credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    }).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (j) { return { status: r.status, json: j }; });
    }, function () { return { status: 0, json: null }; });
  }
  function errorText(r, fallback) {
    var e = r.json && r.json.error;
    if (r.status === 0) return "No connection. Check your internet and try again.";
    var text = (e && e.message) || fallback || "Something went wrong. Please try again.";
    var d = e && e.diagnostic;
    if (d && d.reason) text += " [Preview diagnostic: " + d.reason + (d.providerStatus ? " · HTTP " + d.providerStatus : "") + (d.detail ? " · " + d.detail : "") + "]";
    return text;
  }
  var LINK_CODES = ["LINK_INVALID", "LINK_REVOKED", "LINK_EXPIRED", "ORDER_NOT_PAID", "ORDER_UNDER_REVIEW", "ORDER_REFUNDED"];
  function linkFailure(r) {
    var code = r.json && r.json.error && r.json.error.code;
    if (LINK_CODES.indexOf(code) < 0) return false;
    state.order = null;
    state.jobs.forEach(function (j) { if (j.controller) j.controller.abort(); });
    state.jobs = [];
    $("portalLead").textContent = "This upload page is not available.";
    notice(errorText(r), "error");
    ["portalSlots"].forEach(function (id) { $(id).textContent = ""; });
    $("portalNotesBox").hidden = true;
    $("portalSubmitBox").hidden = true;
    return true;
  }

  // Direct request to the Google session URL (cross-origin, no cookies).
  function send(method, url, headers, body, signal) {
    var init = { method: method, headers: headers, body: body, credentials: "omit", cache: "no-store" };
    if (signal) init.signal = signal;
    return fetch(url, init).then(function (r) {
      var range = r.headers.get("Range");
      if (r.status === 200 || r.status === 201) return r.json().then(function (j) { return { status: r.status, range: range, json: j }; });
      return { status: r.status, range: range, json: null };
    }, function () { return { status: 0, range: null, json: null }; });
  }

  function md5Of(file, onProgress) {
    var h = new core.Md5();
    var step = 16 * 1048576;
    function next(pos) {
      if (pos >= file.size) return Promise.resolve(h.hex());
      return file.slice(pos, Math.min(pos + step, file.size)).arrayBuffer().then(function (buf) {
        h.update(new Uint8Array(buf));
        onProgress(Math.min(pos + step, file.size));
        return next(pos + step);
      });
    }
    return next(0);
  }

  /* ---------- jobs (one upload at a time) ---------- */

  function jobFor(fileId) {
    for (var i = 0; i < state.jobs.length; i++) if (state.jobs[i].fileId === fileId) return state.jobs[i];
    return null;
  }
  function setJob(job, status, text, tone) {
    job.status = status;
    job.text = text;
    job.tone = tone || "";
    paintJob(job);
  }
  function dropJob(job) {
    state.jobs = state.jobs.filter(function (j) { return j !== job; });
  }

  function addFiles(slot, files) {
    Array.prototype.forEach.call(files, function (file) {
      var job = { key: "j" + (++state.seq), slot: slot, file: file, name: file.name, size: file.size, fileId: null, progress: 0 };
      state.jobs.push(job);
      if (!(file.size > 0)) { setJob(job, "error", "This file is empty.", "error"); job.fatal = true; return; }
      if (file.size > state.max) { setJob(job, "error", "Larger than " + mb(state.max) + ". Contact us for very large files.", "error"); job.fatal = true; return; }
      job.status = "queued";
      job.text = "Waiting…";
    });
    render();
    pump();
  }

  function pump() {
    if (state.running) return;
    var job = null;
    for (var i = 0; i < state.jobs.length; i++) if (state.jobs[i].status === "queued") { job = state.jobs[i]; break; }
    if (!job) { render(); return; }
    state.running = true;
    run(job).then(function () { state.running = false; pump(); }, function () { state.running = false; pump(); });
  }

  function run(job) {
    var steps = Promise.resolve();
    if (!job.fileId) {
      steps = steps.then(function () {
        setJob(job, "hashing", "Preparing (checksum)… 0 %");
        var t = 0;
        return md5Of(job.file, function (done) {
          var now = Date.now();
          if (now - t < 150) return;
          t = now;
          job.progress = done / job.size;
          setJob(job, "hashing", "Preparing (checksum)… " + Math.floor(job.progress * 100) + " %");
        });
      }).then(function (md5) {
        job.md5 = md5;
        setJob(job, "starting", "Starting the upload…");
        return api("start", { slot: job.slot, name: job.name, size: job.size, mimeType: job.file.type || "application/octet-stream", md5: md5 });
      }).then(function (r) {
        if (linkFailure(r)) throw new Error("link");
        if (r.status !== 200) { job.fatal = true; setJob(job, "error", errorText(r, "The upload could not start."), "error"); throw new Error("start"); }
        job.fileId = r.json.fileId;
        job.uploadUrl = r.json.uploadUrl;
        job.chunk = r.json.chunkBytes || state.chunk;
        writeStore(job.fileId, { uploadUrl: job.uploadUrl, name: job.name, size: job.size, lastModified: job.file.lastModified, md5: job.md5, slot: job.slot });
        return refresh();
      });
    }
    return steps.then(function () { return upload(job, Boolean(job.resume)); }).catch(function () { /* shown on the job */ });
  }

  function upload(job, resume) {
    job.controller = new AbortController();
    job.resume = false;
    setJob(job, "uploading", resume ? "Resuming…" : "Uploading… 0 %");
    var t = 0;
    return core.uploadResumable({
      url: job.uploadUrl,
      size: job.size,
      resume: resume,
      chunkBytes: job.chunk || state.chunk,
      signal: job.controller.signal,
      read: function (start, end) { return Promise.resolve(job.file.slice(start, end)); },
      send: send,
      offset: function () {
        return api("offset", { uploadUrl: job.uploadUrl, size: job.size }).then(function (r) {
          if (r.status !== 200) throw new Error(errorText(r, "Could not read the upload position."));
          return r.json.offset;
        });
      },
      onProgress: function (p) {
        job.progress = p.offset / p.size;
        var now = Date.now();
        if (p.event === "retry") return setJob(job, "uploading", "Connection problem — retrying… " + Math.floor(job.progress * 100) + " %");
        if (now - t < 150 && p.event !== "done") return;
        t = now;
        setJob(job, "uploading", "Uploading… " + Math.floor(job.progress * 100) + " % · " + mb(p.offset) + " of " + mb(p.size));
      },
    }).then(function (r) {
      job.controller = null;
      if (r.status === "paused") { job.progress = r.offset / job.size; setJob(job, "paused", "Paused at " + Math.floor(job.progress * 100) + " %."); return; }
      setJob(job, "verifying", "Checking the file on our side…");
      return api("complete", { fileId: job.fileId, driveFileId: r.file && r.file.id, md5: job.md5 }).then(function (c) {
        if (linkFailure(c)) return;
        if (c.status === 200) {
          writeStore(job.fileId, null);
          dropJob(job);
          state.order = c.json.order;
          render();
          return;
        }
        if (c.json && c.json.error && c.json.error.code === "UPLOAD_VERIFY_FAILED") {
          writeStore(job.fileId, null);
          job.fatal = true;
          job.gone = true;     // the server removed the file: upload it again
          setJob(job, "error", errorText(c), "error");
          return refresh();
        }
        job.verifyOnly = r.file && r.file.id;
        setJob(job, "error", errorText(c, "The file arrived but could not be checked. Try again."), "error");
      });
    }, function (e) {
      job.controller = null;
      var expired = /expired/i.test(e && e.message);
      if (expired) { writeStore(job.fileId, null); job.fatal = true; }
      setJob(job, "error", expired ? "This upload can no longer be resumed. Remove it and upload the file again."
        : "The upload stopped: " + ((e && e.message) || "connection problem") + ". Press Retry to continue where it stopped.", "error");
    });
  }

  function retry(job) {
    if (job.verifyOnly) {
      var id = job.verifyOnly;
      job.verifyOnly = null;
      setJob(job, "verifying", "Checking the file on our side…");
      return api("complete", { fileId: job.fileId, driveFileId: id, md5: job.md5 }).then(function (c) {
        if (linkFailure(c)) return;
        if (c.status === 200) { writeStore(job.fileId, null); dropJob(job); state.order = c.json.order; render(); return; }
        job.verifyOnly = id;
        setJob(job, "error", errorText(c), "error");
      });
    }
    job.resume = Boolean(job.uploadUrl);
    job.status = "queued";
    job.text = "Waiting…";
    paintJob(job);
    pump();
  }

  // After a reload: the same file chosen again continues the upload.
  function reattach(row, file) {
    var saved = readStore()[row.id];
    if (!saved) {
      notice("This upload was started in another browser or device, so it cannot continue here. Remove it and upload the file again.", "error");
      return;
    }
    if (file.size !== saved.size || file.size !== row.sizeBytes || file.name !== saved.name) {
      notice("That is not the same file (“" + saved.name + "”, " + mb(saved.size) + "). Choose the same file to continue, or remove the interrupted upload.", "error");
      return;
    }
    notice("");
    var job = { key: "j" + (++state.seq), slot: row.slot, file: file, name: file.name, size: file.size, fileId: row.id,
      uploadUrl: saved.uploadUrl, md5: saved.md5, progress: 0, resume: true, status: "queued", text: "Waiting…" };
    state.jobs.push(job);
    render();
    pump();
  }

  /* ---------- server actions ---------- */

  function refresh() {
    return api("get", {}).then(function (r) {
      if (linkFailure(r)) return;
      if (r.status !== 200) { notice(errorText(r, "Your order could not be loaded."), "error"); return; }
      state.order = r.json.order;
      if (r.json.chunkBytes) state.chunk = r.json.chunkBytes;
      if (r.json.maxFileBytes) state.max = r.json.maxFileBytes;
      render();
    });
  }

  function removeFile(fileId, label) {
    if (!window.confirm("Remove “" + label + "” from your order?")) return;
    var job = jobFor(fileId);
    if (job && job.controller) job.controller.abort();
    api("remove", { fileId: fileId }).then(function (r) {
      if (linkFailure(r)) return;
      if (r.status !== 200) { notice(errorText(r), "error"); return; }
      writeStore(fileId, null);
      if (job) dropJob(job);
      state.order = r.json.order;
      notice("");
      render();
    });
  }

  /* ---------- rendering ---------- */

  function picker(label, multiple, onFiles) {
    var wrap = el("label", "file-pick");
    var input = el("input");
    input.type = "file";
    input.multiple = multiple;
    input.setAttribute("aria-label", label);
    var btn = el("span", "btn btn--secondary btn--small", label);
    btn.setAttribute("aria-hidden", "true");
    input.addEventListener("change", function () {
      var files = Array.prototype.slice.call(input.files || []);
      input.value = "";
      if (files.length) onFiles(files);
    });
    wrap.appendChild(input);
    wrap.appendChild(btn);
    return wrap;
  }
  function button(label, cls, onClick) {
    var b = el("button", "btn btn--small " + (cls || "btn--secondary"), label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  }

  function jobRow(job) {
    var row = el("div", "slot-file");
    row.setAttribute("data-job", job.key);
    row.appendChild(el("p", "slot-file-name", job.name + " · " + mb(job.size)));
    var actions = el("div", "slot-file-actions");
    row.appendChild(actions);
    var stateText = el("p", "slot-file-state");
    row.appendChild(stateText);
    var bar = el("progress");
    bar.max = 100;
    row.appendChild(bar);
    fillJob(row, job);
    return row;
  }
  function fillJob(row, job) {
    var stateText = row.querySelector(".slot-file-state");
    stateText.textContent = job.text || "";
    stateText.setAttribute("data-tone", job.tone || "");
    var bar = row.querySelector("progress");
    bar.value = Math.floor((job.progress || 0) * 100);
    bar.hidden = job.status === "queued" || (job.status === "error" && job.fatal);
    var actions = row.querySelector(".slot-file-actions");
    var want = job.status + (job.fatal ? "!" : "") + (job.gone ? "x" : "");
    if (actions.getAttribute("data-for") === want) return;
    actions.setAttribute("data-for", want);
    actions.textContent = "";
    if (job.status === "uploading") actions.appendChild(button("Pause", null, function () { if (job.controller) job.controller.abort(); }));
    if (job.status === "paused") actions.appendChild(button("Resume", "btn--primary", function () { retry(job); }));
    if (job.status === "error" && !job.fatal) actions.appendChild(button("Retry", "btn--primary", function () { retry(job); }));
    if (job.fileId && !job.gone && (job.status === "paused" || job.status === "error")) actions.appendChild(button("Remove", null, function () { removeFile(job.fileId, job.name); }));
    if ((!job.fileId || job.gone) && job.status === "error") actions.appendChild(button("Dismiss", null, function () { dropJob(job); render(); }));
  }
  function paintJob(job) {
    var row = document.querySelector('[data-job="' + job.key + '"]');
    if (row) fillJob(row, job); else render();
    paintSubmit();
  }

  function fileRow(f, canEdit) {
    var job = jobFor(f.id);
    if (job) return jobRow(job);
    var row = el("div", "slot-file");
    row.appendChild(el("p", "slot-file-name", f.fileName + " · " + mb(f.sizeBytes)));
    var actions = el("div", "slot-file-actions");
    row.appendChild(actions);
    var st = el("p", "slot-file-state");
    row.appendChild(st);
    if (f.status === "received") { st.textContent = "Received ✓"; st.setAttribute("data-tone", "ok"); }
    if (f.status === "accepted") { st.textContent = "Checked by the engineer ✓"; st.setAttribute("data-tone", "ok"); }
    if (f.status === "rejected") {
      st.textContent = "Needs a new export" + (f.checkNote ? ": " + f.checkNote : "") + " — upload a corrected file.";
      st.setAttribute("data-tone", "error");
    }
    if (f.status === "uploading") {
      st.textContent = "Interrupted. Choose the same file again to continue where it stopped.";
      st.setAttribute("data-tone", "error");
      if (canEdit) actions.appendChild(picker("Continue", false, function (files) { reattach(f, files[0]); }));
    }
    if (canEdit && f.status !== "accepted") actions.appendChild(button("Remove", null, function () { removeFile(f.id, f.fileName); }));
    return row;
  }

  function render() {
    var o = state.order;
    if (!o) return;
    var canEdit = editable();
    $("po-title").textContent = o.serviceName;
    $("poRef").textContent = o.reference;
    $("poTrack").textContent = o.trackTitle || "—";
    $("poStatus").textContent = STATUS[o.productionStatus] || o.productionStatus;
    $("poExpires").textContent = o.linkExpiresAt ? new Date(o.linkExpiresAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" }) : "—";
    $("poDelivery").hidden = !o.deliveryUrl;
    if (o.deliveryUrl) $("poDelivery").href = o.deliveryUrl;

    $("portalLead").textContent = canEdit
      ? "Hi " + o.customerName + " — upload the files for your order. Required files are marked; add notes for the engineer, then confirm."
      : o.productionStatus === "completed"
        ? "Hi " + o.customerName + " — your order is complete. Your final files are ready to download."
        : "Hi " + o.customerName + " — your files have been checked and uploads are closed. We will e-mail you about the next steps.";

    var box = $("portalSlots");
    box.textContent = "";
    (o.slots || []).forEach(function (s) {
      var card = el("section", "slot-card" + (s.required && !s.received && canEdit ? " is-missing" : ""));
      card.setAttribute("data-slot", s.slot);
      var head = el("div", "slot-card-head");
      head.appendChild(el("h3", null, s.label));
      var tag = s.received ? el("em", "tag tag--ok", "Received") : s.required ? el("em", "tag tag--req", "Required") : el("em", "tag", "Optional");
      head.appendChild(tag);
      card.appendChild(head);
      if (cfg.SLOT_HINTS[s.slot]) card.appendChild(el("p", "slot-card-hint", cfg.SLOT_HINTS[s.slot]));
      var list = el("div", "slot-files");
      (o.files || []).filter(function (f) { return f.slot === s.slot; }).forEach(function (f) { list.appendChild(fileRow(f, canEdit)); });
      state.jobs.filter(function (j) { return j.slot === s.slot && (!j.fileId || !(o.files || []).some(function (f) { return f.id === j.fileId; })); })
        .forEach(function (j) { list.appendChild(jobRow(j)); });
      if (list.childNodes.length) card.appendChild(list);
      if (canEdit) card.appendChild(picker(s.received ? "Add another file" : "Choose file", true, function (files) { addFiles(s.slot, files); }));
      box.appendChild(card);
    });

    $("portalNotesBox").hidden = !canEdit;
    if (canEdit && document.activeElement !== $("portalNotes") && !$("portalNotes").dataset.dirty) $("portalNotes").value = o.notes || "";
    paintSubmit();
  }

  function paintSubmit() {
    var o = state.order;
    if (!o) return;
    var canEdit = editable();
    $("portalSubmitBox").hidden = !canEdit;
    if (!canEdit) return;
    var missing = (o.slots || []).filter(function (s) { return s.required && !s.received; });
    var running = busy() || (o.files || []).some(function (f) { return f.status === "uploading"; });
    var list = $("portalMissing");
    list.textContent = "";
    missing.forEach(function (s) { list.appendChild(el("em", "tag tag--req", "Missing: " + s.label)); });
    var text;
    if (o.productionStatus === "files_submitted") text = "You confirmed your files" + (o.filesSubmittedAt ? " on " + new Date(o.filesSubmittedAt).toLocaleDateString("en-GB", { day: "numeric", month: "long" }) : "") + ". We are checking them and will e-mail you. You can still add or replace a file.";
    else if (missing.length) text = "Upload every required file, then confirm.";
    else if (running) text = "Wait until every upload has finished (or remove interrupted ones), then confirm.";
    else text = "Everything required is here. Add notes if you like, then confirm — we check the files and e-mail you.";
    $("portalSubmitText").textContent = text;
    $("portalSubmit").disabled = Boolean(missing.length || running || o.productionStatus === "files_submitted");
  }

  /* ---------- events ---------- */

  $("portalNotes").addEventListener("input", function () { $("portalNotes").dataset.dirty = "1"; $("portalNotesState").textContent = "Not saved yet."; });
  $("portalNotesSave").addEventListener("click", function () {
    $("portalNotesState").textContent = "Saving…";
    api("notes", { notes: $("portalNotes").value }).then(function (r) {
      if (linkFailure(r)) return;
      if (r.status !== 200) { $("portalNotesState").textContent = errorText(r); return; }
      delete $("portalNotes").dataset.dirty;
      state.order = r.json.order;
      $("portalNotesState").textContent = "Notes saved.";
    });
  });
  $("portalSubmit").addEventListener("click", function () {
    var save = $("portalNotes").dataset.dirty ? api("notes", { notes: $("portalNotes").value }) : Promise.resolve({ status: 200 });
    $("portalSubmit").disabled = true;
    save.then(function (n) {
      if (n.status === 200) delete $("portalNotes").dataset.dirty;
      return api("submit", {});
    }).then(function (r) {
      if (linkFailure(r)) return;
      if (r.status !== 200) { notice(errorText(r), "error"); paintSubmit(); return; }
      state.order = r.json.order;
      notice("Thank you — your files are confirmed. We check them and e-mail you when production starts.", "ok");
      render();
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  });
  window.addEventListener("beforeunload", function (e) {
    if (!busy()) return;
    e.preventDefault();
    e.returnValue = "";
  });

  if (!token || !core || typeof fetch !== "function") {
    $("portalLead").textContent = "This upload page is not available.";
    notice(!token ? "This page needs the full private link from your order e-mail." : "Your browser cannot upload files here. Please use an up-to-date browser.", "error");
    return;
  }
  refresh();
})();
