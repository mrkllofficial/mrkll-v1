/* MRKLL — Google Drive upload proof of concept (studio-upload-test.html).
 * Staff only. The server creates the resumable session and verifies the
 * result; this page computes the local MD5, sends the bytes directly to
 * Google, interrupts once on purpose and resumes from the offset Google
 * reports. It never holds an OAuth token or any other Google secret.
 */
(function () {
  "use strict";

  var core = window.MrkllUpload;
  var $ = function (id) { return document.getElementById(id); };
  var state = { file: null, uploadUrl: null, md5: null, controller: null, interrupted: false, started: 0, rangeReadable: null };

  function log(text) {
    var li = document.createElement("li");
    li.textContent = new Date().toLocaleTimeString("en-GB") + " · " + text;
    $("pocLog").appendChild(li);
  }
  function status(text, tone) {
    var s = $("pocStatus");
    s.textContent = text || "";
    if (tone) s.setAttribute("data-tone", tone); else s.removeAttribute("data-tone");
  }
  function mb(n) { return (n / 1048576).toFixed(1) + " MiB"; }
  function check(label, value) {
    var dl = $("pocChecks");
    var dt = document.createElement("dt"); dt.textContent = label;
    var dd = document.createElement("dd"); dd.textContent = value;
    dl.appendChild(dt); dl.appendChild(dd);
  }

  // CSRF token of the staff session (cookie set by /api/admin/session),
  // sent back on every change; the server compares it with the session.
  function csrfToken() {
    var m = /(?:^|;\s*)__Host-mrkll_csrf=([^;]+)/.exec(document.cookie);
    return m ? m[1] : "";
  }
  function api(body) {
    return fetch("/api/admin/drive-poc", {
      method: "POST", credentials: "same-origin", cache: "no-store",
      headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfToken() },
      body: JSON.stringify(body),
    }).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (j) { return { status: r.status, json: j }; });
    });
  }

  // Direct request to the Google session URL (cross-origin, no credentials).
  function send(method, url, headers, body, signal) {
    var init = { method: method, headers: headers, body: body, credentials: "omit", cache: "no-store" };
    if (signal) init.signal = signal;
    return fetch(url, init).then(function (r) {
      var range = r.headers.get("Range");
      if (r.status === 308) {
        if (state.rangeReadable === null) {
          state.rangeReadable = range !== null;
          log(range !== null ? "Browser can read Google's Range header (CORS OK)." : "Browser cannot read Google's Range header: using the server to ask for the offset.");
        }
      }
      if (r.status === 200 || r.status === 201) return r.json().then(function (j) { return { status: r.status, range: range, json: j }; });
      return { status: r.status, range: range, json: null };
    }, function (e) {
      return { status: 0, range: null, json: null, error: e && e.name };
    });
  }

  function md5Of(file, onProgress) {
    var m = new core.Md5();
    var step = 16 * 1048576;
    function next(pos) {
      if (pos >= file.size) return Promise.resolve(m.hex());
      return file.slice(pos, Math.min(pos + step, file.size)).arrayBuffer().then(function (buf) {
        m.update(new Uint8Array(buf));
        onProgress(Math.min(pos + step, file.size));
        return next(pos + step);
      });
    }
    return next(0);
  }

  function run(resume) {
    var file = state.file;
    state.controller = new AbortController();
    $("pocPause").disabled = false;
    $("pocResume").disabled = true;
    $("pocStart").disabled = true;
    var interruptAt = $("pocInterrupt").checked && !state.interrupted ? Math.floor(file.size * 0.4) : Infinity;
    return core.uploadResumable({
      url: state.uploadUrl,
      size: file.size,
      resume: resume,
      chunkBytes: core.DEFAULT_CHUNK,
      signal: state.controller.signal,
      read: function (start, end) { return Promise.resolve(file.slice(start, end)); },
      send: send,
      offset: function () {
        return api({ action: "offset", uploadUrl: state.uploadUrl, size: file.size }).then(function (r) {
          if (r.status !== 200) throw new Error("Offset query failed (" + r.status + ")");
          return r.json.offset;
        });
      },
      onProgress: function (p) {
        $("pocProgress").value = Math.floor((p.offset / p.size) * 100);
        var secs = (Date.now() - state.started) / 1000;
        $("pocProgressText").textContent = mb(p.offset) + " of " + mb(p.size) + " confirmed by Google · " + secs.toFixed(0) + " s";
        if (p.event === "resumed") log("Resumed: Google confirms " + p.offset + " bytes stored; continuing from byte " + p.offset + ".");
        if (p.event === "partial") log("Google stored less than sent; continuing from byte " + p.offset + ".");
        if (p.event === "retry") log("Network problem; asking Google where to continue.");
        if (p.offset >= interruptAt && !state.interrupted && p.offset < p.size) {
          state.interrupted = true;
          log("Deliberate interruption at " + p.offset + " bytes (" + mb(p.offset) + ").");
          state.controller.abort();
          setTimeout(function () { if ($("pocResume").disabled === false) $("pocResume").click(); }, 5000);
        }
      },
    }).then(function (r) {
      $("pocPause").disabled = true;
      if (r.status === "paused") {
        $("pocResume").disabled = false;
        status("Interrupted at " + mb(r.offset) + ". Resume continues from the offset Google confirms.");
        log("Paused. Google has " + r.offset + " bytes.");
        return;
      }
      log("Upload complete in " + ((Date.now() - state.started) / 1000).toFixed(0) + " s. Drive file id " + r.file.id + ".");
      return verify(r.file);
    }).catch(function (e) {
      $("pocPause").disabled = true;
      $("pocResume").disabled = false;
      status("Upload stopped: " + e.message, "error");
      log("Error: " + e.message);
    });
  }

  function verify(file) {
    status("Checking the file on Google Drive (server side)…");
    return api({ action: "verify", fileId: file.id, size: state.file.size, md5: state.md5 }).then(function (r) {
      if (r.status !== 200) { status("Verification failed: " + ((r.json && r.json.error && r.json.error.message) || r.status), "error"); return; }
      var c = r.json.checks;
      check("Size", (c.size ? "OK " : "MISMATCH ") + r.json.file.size + " bytes");
      check("MD5", (c.md5 ? "OK " : "MISMATCH ") + r.json.file.md5);
      check("Owned by the MRKLL account", c.ownedByMe ? "yes" : "NO");
      check("In the test folder", c.inFolder ? "yes" : "NO");
      check("Interrupted and resumed", state.interrupted ? "yes" : "no");
      check("Range header readable in the browser", state.rangeReadable ? "yes" : "no (server fallback used)");
      var all = c.size && c.md5 && c.ownedByMe && c.inFolder && c.notTrashed;
      status(all ? "All checks passed." : "Some checks failed — see below.", all ? "ok" : "error");
      log("Verification: " + JSON.stringify(c));
    });
  }

  $("pocFile").addEventListener("change", function () {
    state.file = $("pocFile").files[0] || null;
    $("pocStart").disabled = !state.file;
  });

  $("pocStart").addEventListener("click", function () {
    var file = state.file;
    if (!file) return;
    $("pocChecks").textContent = "";
    $("pocLog").textContent = "";
    state.interrupted = false;
    state.rangeReadable = null;
    $("pocStart").disabled = true;
    status("Computing the local MD5…");
    var t0 = Date.now();
    md5Of(file, function (done) { $("pocProgressText").textContent = "MD5: " + mb(done) + " of " + mb(file.size); }).then(function (md5) {
      state.md5 = md5;
      check("Local file", file.size + " bytes · MD5 " + md5);
      log("Local MD5 " + md5 + " in " + ((Date.now() - t0) / 1000).toFixed(1) + " s.");
      status("Asking the server for an upload session…");
      return api({ action: "start", name: file.name, size: file.size, mimeType: file.type || "application/octet-stream" });
    }).then(function (r) {
      if (!r) return;
      if (r.status !== 200) {
        var e = r.json && r.json.error;
        status((e ? e.message + (e.reason ? " (" + e.reason + ")" : "") + (e.detail ? " " + e.detail : "") : "Error " + r.status), "error");
        $("pocStart").disabled = false;
        return;
      }
      state.uploadUrl = r.json.uploadUrl;
      log("Session created by the server for “" + r.json.name + "” (the browser holds no Google token).");
      status("Uploading directly to Google Drive…");
      state.started = Date.now();
      return run(false);
    });
  });

  $("pocPause").addEventListener("click", function () {
    if (state.controller) { log("Interrupted by hand."); state.controller.abort(); }
  });
  $("pocResume").addEventListener("click", function () {
    $("pocResume").disabled = true;
    status("Resuming…");
    run(true);
  });

  fetch("/api/admin/session", { credentials: "same-origin", cache: "no-store" }).then(function (r) {
    return r.json().catch(function () { return null; }).then(function (j) {
      if (r.status === 200 && j && j.authenticated) $("pocApp").hidden = false;
      else if (r.status === 503) status("The staff area is not enabled on this deployment.");
      else $("pocSignIn").hidden = false;
    });
  });
})();
