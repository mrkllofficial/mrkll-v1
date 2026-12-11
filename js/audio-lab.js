/* MRKLL — A/B audio player (Studios, Mixing).
   Two <audio> elements (#audioRaw, #audioMixed) play the same demo; RAW /
   MRKLL switches between them at the same position, so the comparison is
   instant. Contract with the page: #audioRaw #audioMixed #play #restart
   #rawBtn #mixedBtn #current #duration #projectDuration #projectTitle
   #changesList .audio-tab[data-demo] .timeline .timeline-progress
   .timeline-handle (and .ab-player for the playing state). */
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

  var DEMOS = {
    fulltrack: {
      title: "Full track",
      raw: "audio/fulltrack-raw.mp3",
      mixed: "audio/fulltrack-mixed.mp3",
      changes: ["Punch", "Stereo image", "Controlled low end", "Clarity"],
    },
    vocals: {
      title: "Vocals",
      raw: "audio/vocals-raw.mp3",
      mixed: "audio/vocals-mixed.mp3",
      changes: ["Cleaner vocal", "Controlled dynamics", "Presence", "Ambience"],
    },
  };

  var currentAudio = rawAudio;
  var playing = false;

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
    if (attempt && typeof attempt.catch === "function") attempt.catch(function () { pauseCurrent(); });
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
    audio.addEventListener("loadedmetadata", function () { if (audio === currentAudio) updateTime(); });
    audio.addEventListener("timeupdate", function () { if (audio === currentAudio) updateTime(); });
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
    if (next === currentAudio) return;
    var time = currentAudio.currentTime;
    currentAudio.pause();
    currentAudio = next;
    try { currentAudio.currentTime = time; } catch (e) { /* metadata not loaded yet */ }
    if (playing) playCurrent();
    updateTime();
  }
  rawBtn.addEventListener("click", function () { choose("raw"); });
  mixedBtn.addEventListener("click", function () { choose("mixed"); });

  /* Demo tabs (Full track / Vocals). */
  function selectDemo(tab, focus) {
    var demo = DEMOS[tab.dataset.demo];
    if (!demo) return;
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
