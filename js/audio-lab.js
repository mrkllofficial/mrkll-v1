/* MRKLL — A/B audio player (Studios, Mixing).
   Two <audio> elements (#audioRaw, #audioMixed) play the same demo; RAW /
   MRKLL switches between them at the same position, so the comparison is
   instant. Contract with the page: #audioRaw #audioMixed #play #restart
   #rawBtn #mixedBtn #current #duration #projectDuration #projectTitle
   #changesList .audio-tab[data-demo] .timeline .timeline-progress
   .timeline-handle (and .ab-player for the playing state and data-version).
   Optional: #abStatus (load / playback errors) and #abDesc (what the MRKLL
   version changes, per demo). */
(function () {
  "use strict";

  var rawAudio = document.getElementById("audioRaw");
  var mixedAudio = document.getElementById("audioMixed");
  var playButton = document.getElementById("play");
  if (!rawAudio || !mixedAudio || !playButton) return;

  var player = document.querySelector(".ab-player") || playButton.parentNode;
  var restart = document.getElementById("restart");
  var rawBtn = document.getElementById("rawBtn");
  var mixedBtn = document.getElementById("mixedBtn");
  var currentTime = document.getElementById("current");
  var remaining = document.getElementById("duration");
  var projectDuration = document.getElementById("projectDuration");
  var projectTitle = document.getElementById("projectTitle");
  var changesList = document.getElementById("changesList");
  var timeline = document.querySelector(".timeline");
  var progress = document.querySelector(".timeline-progress");
  var handle = document.querySelector(".timeline-handle");
  var tabs = Array.prototype.slice.call(document.querySelectorAll(".audio-tab"));
  var panel = document.getElementById("abPanel");
  var statusLine = document.getElementById("abStatus");
  var description = document.getElementById("abDesc");

  // Each pair was analysed with ffmpeg on the files exactly as published (never
  // normalised or edited): EBU R128 loudness and true peak, band levels, stereo
  // width, and the timing between the two versions (sample cross-correlation and
  // onset envelopes). The descriptions state measured differences only.
  //
  // mixedOffset (seconds): where the same musical moment sits in the MRKLL file
  // relative to the RAW one. Switching versions adds or removes it, so the
  // comparison lands on the same beat; the audio itself is not altered.
  var DEMOS = {
    fulltrack: {
      title: "Full Track",
      // africasongdemonotmix = RAW (rough mix), africasongdemomix = MRKLL (mix and
      // master). Same length (815,616 samples, 18.49 s, 44.1 kHz); the MRKLL file
      // runs about 10 ms ahead of RAW.
      raw: "audio/africasongdemonotmix.mp3",
      mixed: "audio/africasongdemomix.mp3",
      mixedOffset: -0.01,
      changes: ["Fuller low end", "Wider stereo image", "More top-end air", "Tighter dynamics"],
      description: "The MRKLL version is the full track mixed and mastered. Next to the rough mix, the low end is fuller and better controlled, the top end opens up, the stereo image is wider so every element has its own place, and the dynamics are tighter and more consistent: one finished, cohesive track.",
    },
    vocals: {
      title: "Vocals",
      // The first 20 s of vocals-raw.mp3 / vocals-mixed.mp3 (64.05 s each, kept
      // unchanged): cut losslessly (MP3 frames copied, not re-encoded) to the
      // same length, 882,432 samples (20.01 s, 44.1 kHz), sample-identical to
      // the start of the originals. The MRKLL file runs 60 ms behind RAW, as in
      // the originals; RAW has 0.65 s of silence at the start.
      raw: "audio/vocals-raw-20s.mp3",
      mixed: "audio/vocals-mixed-20s.mp3",
      mixedOffset: 0.06,
      changes: ["Consistent level", "Controlled peaks", "Presence and air", "Fuller low end"],
      description: "The vocal treatment keeps the voice steady from phrase to phrase: the level is far more consistent, the peaks that went over 0 dB in the raw take are under control, and the voice gains presence and air at the top, with a fuller low end in the mix.",
    },
  };

  var activeTab = tabs.filter(function (t) { return t.classList.contains("active"); })[0];
  var currentDemo = (activeTab && DEMOS[activeTab.dataset.demo]) || null;
  var currentAudio = rawAudio;
  var playing = false;
  var pendingTime = null; // position to restore once the other file has its metadata

  function setStatus(message) {
    if (!statusLine) return;
    statusLine.textContent = message || "";
    statusLine.hidden = !message;
  }
  setStatus("");

  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "00:00"; // before metadata: never "NaN"
    var m = Math.floor(seconds / 60);
    var s = Math.floor(seconds % 60);
    return String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
  }

  function hasDuration() {
    return Number.isFinite(currentAudio.duration) && currentAudio.duration > 0;
  }

  function updateTime() {
    var d = currentAudio.duration;
    var t = currentAudio.currentTime;
    var ratio = hasDuration() ? Math.min(1, t / d) : 0;
    currentTime.textContent = formatTime(t);
    remaining.textContent = "-" + formatTime(hasDuration() ? d - t : 0);
    projectDuration.textContent = formatTime(d);
    progress.style.width = ratio * 100 + "%";
    handle.style.left = ratio * 100 + "%";
    if (timeline) {
      timeline.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
      timeline.setAttribute("aria-valuetext", formatTime(t) + " of " + formatTime(d));
    }
  }

  function setPlaying(on) {
    playing = on;
    player.classList.toggle("is-playing", on);
    playButton.setAttribute("aria-label", on ? "Pause" : "Play");
  }

  function playCurrent() {
    var attempt = currentAudio.play();
    setPlaying(true);
    // File not loaded yet or playback refused: show the real state.
    if (attempt && typeof attempt.catch === "function") {
      attempt.then(function () { setStatus(""); }, function (err) {
        pauseCurrent();
        // An autoplay refusal needs no message; a missing or broken file does.
        if (err && err.name !== "NotAllowedError" && err.name !== "AbortError") setStatus("This demo could not be played. Please try again.");
      });
    }
  }

  function pauseCurrent() {
    currentAudio.pause();
    setPlaying(false);
  }

  function seekTo(seconds) {
    if (!hasDuration()) return;
    currentAudio.currentTime = Math.max(0, Math.min(currentAudio.duration, seconds));
    updateTime();
  }

  playButton.addEventListener("click", function () {
    if (playing) pauseCurrent();
    else playCurrent();
  });

  if (restart) {
    restart.addEventListener("click", function () {
      currentAudio.currentTime = 0;
      updateTime();
    });
  }

  [rawAudio, mixedAudio].forEach(function (audio) {
    audio.addEventListener("loadedmetadata", function () {
      if (audio !== currentAudio) return;
      if (pendingTime !== null) {
        try { audio.currentTime = Math.min(pendingTime, audio.duration || pendingTime); } catch (e) { /* ignore */ }
        pendingTime = null;
      }
      updateTime();
    });
    audio.addEventListener("error", function () {
      if (audio !== currentAudio) return;
      pauseCurrent();
      setStatus("This demo could not be loaded. Please try again later.");
    });
    audio.addEventListener("timeupdate", function () { if (audio === currentAudio) updateTime(); });
    // Both versions loop over the same boundaries (the pairs have identical
    // lengths); "ended" only fires if a browser ignores the loop attribute.
    audio.loop = true;
    audio.addEventListener("ended", function () {
      if (audio !== currentAudio) return;
      pauseCurrent();
      currentAudio.currentTime = 0;
      updateTime();
    });
  });

  /* A/B: same position, no interruption. */
  function choose(version) {
    var next = version === "mixed" ? mixedAudio : rawAudio;
    rawBtn.classList.toggle("active", next === rawAudio);
    mixedBtn.classList.toggle("active", next === mixedAudio);
    rawBtn.setAttribute("aria-pressed", String(next === rawAudio));
    mixedBtn.setAttribute("aria-pressed", String(next === mixedAudio));
    player.setAttribute("data-version", next === mixedAudio ? "mrkll" : "raw");
    if (next === currentAudio) return;
    var offset = (currentDemo && currentDemo.mixedOffset) || 0;
    var time = currentAudio.currentTime + (next === mixedAudio ? offset : -offset);
    var length = currentAudio.duration;
    if (Number.isFinite(length) && length > 0) time = ((time % length) + length) % length; // stay inside the loop
    else time = Math.max(0, time);
    currentAudio.pause();
    currentAudio = next;
    if (next.readyState >= 1) {
      try { currentAudio.currentTime = time; } catch (e) { pendingTime = time; }
    } else {
      pendingTime = time; // restored on loadedmetadata
    }
    if (next.error) setStatus("This demo could not be loaded. Please try again later.");
    if (playing) playCurrent();
    updateTime();
  }
  rawBtn.addEventListener("click", function () { choose("raw"); });
  mixedBtn.addEventListener("click", function () { choose("mixed"); });

  /* Demo tabs (Full Track / Vocals). */
  function selectDemo(tab, focus) {
    var demo = DEMOS[tab.dataset.demo];
    if (!demo) return;
    currentDemo = demo;
    tabs.forEach(function (t) {
      var on = t === tab;
      t.classList.toggle("active", on);
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
    });
    if (focus) tab.focus();
    if (panel && tab.id) panel.setAttribute("aria-labelledby", tab.id);
    if (projectTitle) projectTitle.textContent = demo.title;
    rawAudio.pause();
    mixedAudio.pause();
    setPlaying(false);
    setStatus("");
    pendingTime = null;
    rawAudio.src = demo.raw;
    mixedAudio.src = demo.mixed;
    rawAudio.load();
    mixedAudio.load();
    currentAudio = rawAudio;
    choose("raw");
    if (changesList) {
      changesList.textContent = "";
      demo.changes.forEach(function (change) {
        var li = document.createElement("li");
        li.textContent = change;
        changesList.appendChild(li);
      });
    }
    if (description) description.textContent = demo.description || "";
    updateTime();
  }

  tabs.forEach(function (tab, i) {
    tab.addEventListener("click", function () {
      if (!tab.classList.contains("active")) selectDemo(tab, false);
    });
    tab.addEventListener("keydown", function (event) {
      var next = null;
      if (event.key === "ArrowRight") next = tabs[(i + 1) % tabs.length];
      if (event.key === "ArrowLeft") next = tabs[(i - 1 + tabs.length) % tabs.length];
      if (event.key === "Home") next = tabs[0];
      if (event.key === "End") next = tabs[tabs.length - 1];
      if (!next) return;
      event.preventDefault();
      selectDemo(next, true);
    });
  });

  /* Progress bar: click, drag (mouse / touch / pen) and keyboard. */
  if (timeline) {
    var dragging = false;
    var seekFromPointer = function (event) {
      var rect = timeline.getBoundingClientRect();
      var ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
      if (hasDuration()) seekTo(ratio * currentAudio.duration);
    };
    timeline.addEventListener("pointerdown", function (event) {
      dragging = true;
      timeline.classList.add("is-dragging");
      if (timeline.setPointerCapture) timeline.setPointerCapture(event.pointerId);
      seekFromPointer(event);
    });
    timeline.addEventListener("pointermove", function (event) { if (dragging) seekFromPointer(event); });
    var stop = function () { dragging = false; timeline.classList.remove("is-dragging"); };
    timeline.addEventListener("pointerup", stop);
    timeline.addEventListener("pointercancel", stop);

    timeline.addEventListener("keydown", function (event) {
      if (!hasDuration()) return;
      var d = currentAudio.duration;
      var t = currentAudio.currentTime;
      var target = null;
      if (event.key === "ArrowRight" || event.key === "ArrowUp") target = t + 5;
      if (event.key === "ArrowLeft" || event.key === "ArrowDown") target = t - 5;
      if (event.key === "PageUp") target = t + d * 0.1;
      if (event.key === "PageDown") target = t - d * 0.1;
      if (event.key === "Home") target = 0;
      if (event.key === "End") target = d;
      if (target === null) return;
      event.preventDefault();
      seekTo(target);
    });
  }

  updateTime();
})();
