/* MRKLL — Mixing & Mastering catalogue for the order and upload pages.
   Display copy only: the server (api/_lib/catalog.js, migration 16)
   decides the price. Tests keep these three in step.
   Prices in euro cents: the final price the customer pays, nothing on top. */
(function (root) {
  "use strict";
  var SERVICES = {
    "mix-bv": { name: "Mix — Beat + Vocals", grossCents: 8900, profile: "beat_vocals", page: "mixing-beat-vocals.html", time: "Usually 5–7 working days after your files are checked." },
    "mix-stems": { name: "Mix — Full Stems", grossCents: 14900, profile: "stems", page: "mixing-full-stems.html", time: "Usually 7–10 working days after your files are checked." },
    master: { name: "Mastering", grossCents: 4900, profile: "stereo", page: "mastering.html", time: "Usually 2–3 working days after your mix is checked." },
    "mixmaster-bv": { name: "Mix + Master — Beat + Vocals", grossCents: 11900, profile: "beat_vocals", page: "mixing-beat-vocals.html", time: "Usually 7–9 working days after your files are checked." },
    "mixmaster-stems": { name: "Mix + Master — Full Stems", grossCents: 17900, profile: "stems", page: "mixing-full-stems.html", time: "Usually 9–12 working days after your files are checked." },
  };
  var SLOT_HINTS = {
    beat: "The stereo beat without vocals — one WAV or AIFF file.",
    lead_vocals: "Each lead vocal track as its own dry file.",
    backing_vocals: "Harmonies and stacks, one file per track.",
    doubles: "Double tracks of the lead vocal, one file per track.",
    adlibs: "Adlib tracks, one file per track.",
    reference_mix: "Your rough mix or a song with the sound you're after.",
    instrument_stems: "Every drum, bass, instrument and FX track as its own file — no ZIP needed.",
    vocal_stems: "Lead, backing and adlib vocals, one dry file per track.",
    stereo_mix: "One stereo WAV or AIFF of the finished mix, without a loudness limiter.",
    reference_track: "A released song with the loudness and tone you're after.",
  };
  // "€89" for whole euros, "€89.50" otherwise.
  function euros(cents) { return cents % 100 === 0 ? "€" + cents / 100 : "€" + (cents / 100).toFixed(2); }
  root.MrkllOrders = { SERVICES: SERVICES, SLOT_HINTS: SLOT_HINTS, euros: euros };
})(typeof window !== "undefined" ? window : globalThis);
