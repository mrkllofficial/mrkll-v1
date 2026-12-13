"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const A = require("../../js/audio-analysis.js");
const { wav, aiff, signals } = require("../helpers/synth-audio.js");

const analyse = (buf) => A.analyzeBytes(buf);
const stem = (buf, opts) => { const r = analyse(buf); return A.classifyStem(r.features, r.header, opts); };

test("WAV headers: 16/24/32-bit PCM, float, extensible, extra chunks", () => {
  const s = signals.sine(440, 1, 0.5, 2);
  for (const [opts, enc, bits] of [[{ bits: 16 }, "pcm", 16], [{ bits: 24 }, "pcm", 24], [{ bits: 32 }, "pcm", 32],
    [{ bits: 32, float: true }, "float", 32], [{ bits: 24, extensible: true }, "pcm", 24], [{ bits: 16, extraChunk: true }, "pcm", 16], [{ bits: 8 }, "pcm", 8]]) {
    const r = analyse(wav(s, opts));
    assert.equal(r.header.container, "wav");
    assert.equal(r.header.encoding, enc);
    assert.equal(r.header.bitDepth, bits);
    assert.equal(r.header.channels, 2);
    assert.equal(r.header.sampleRate, 44100);
    assert.equal(r.header.frames, 44100);
    assert.ok(Math.abs(r.features.peakDbfs - -6.02) < 0.2, `peak ${r.features.peakDbfs} for ${JSON.stringify(opts)}`);
    assert.equal(r.features.clipEvents, 0);
  }
});

test("AIFF / AIFC headers (big endian, sowt, fl32) and odd sample rates", () => {
  const s = signals.sine(440, 1, 0.5, 1);
  for (const [opts, container] of [[{ bits: 16 }, "aiff"], [{ bits: 24 }, "aiff"], [{ compression: "sowt" }, "aifc"], [{ compression: "fl32" }, "aifc"]]) {
    const r = analyse(aiff(s, opts));
    assert.equal(r.header.container, container);
    assert.equal(r.header.sampleRate, 44100);
    assert.equal(r.header.channels, 1);
    assert.ok(Math.abs(r.features.peakDbfs - -6.02) < 0.2, `${container} ${r.features.peakDbfs}`);
  }
  const r96 = analyse(aiff({ sampleRate: 96000, channels: signals.sine(440, 0.5, 0.5, 2).channels }, { bits: 24 }));
  assert.equal(r96.header.sampleRate, 96000);
  assert.equal(r96.header.channels, 2);
});

test("headers: wrong, compressed and truncated files are reported, never crash", () => {
  assert.equal(A.parseHeader(Buffer.from("ID3\x04 not a wav file at all")).error, "not_wav_or_aiff");
  assert.equal(A.parseHeader(Buffer.alloc(4)).error, "too_short");
  const mp3inWav = wav(signals.sine(440, 0.1));
  mp3inWav.writeUInt16LE(0x55, 20);                     // format tag: MPEG layer 3
  assert.equal(A.parseHeader(mp3inWav).error, "compressed_wav");
  const full = wav(signals.sine(440, 1));
  const h = A.parseHeader(full.subarray(0, 4096), full.length - 20000);     // file shorter than its header says
  assert.equal(h.truncated, true);
  assert.deepEqual(A.technicalWarnings("a.wav", h, null), ["truncated"]);
  assert.deepEqual(A.technicalWarnings("song.mp3", A.parseHeader(Buffer.from("ID3xxxxxxxxxxxxx")), null), ["format_not_analysed", "lossy_format"]);
  assert.deepEqual(A.technicalWarnings("broken.wav", { container: null, error: "not_wav_or_aiff" }, null), ["unreadable"]);
});

test("streaming analysis gives the same result whatever the chunk size", () => {
  const buf = wav(signals.loop(3), { bits: 24 });
  const whole = analyse(buf).features;
  for (const size of [1, 7, 1000, 65536]) {
    const h = A.parseHeader(buf.subarray(0, 65536), buf.length);
    const a = A.createAnalyzer(h);
    for (let o = 0; o < buf.length; o += size) a.push(buf.subarray(o, o + size));
    assert.deepEqual(a.result(), whole, `chunk ${size}`);
  }
});

test("technical checks: silence, clipping, mono, quiet, low resolution", () => {
  const silent = analyse(wav(signals.silence(2)));
  assert.equal(silent.features.silent, true);
  assert.deepEqual(A.technicalWarnings("s.wav", silent.header, silent.features), ["silent"]);

  const clip = analyse(wav(signals.clipped()));
  assert.ok(clip.features.clipEvents > 10);
  assert.ok(A.technicalWarnings("c.wav", clip.header, clip.features).includes("clipping"));

  const dual = analyse(wav(signals.dualMono()));
  assert.equal(dual.features.effectivelyMono, true);
  assert.ok(A.technicalWarnings("m.wav", dual.header, dual.features, { finalMix: true }).includes("mono_content"));
  assert.ok(!A.technicalWarnings("m.wav", dual.header, dual.features).includes("mono_content"), "only a final mix must be stereo");

  const monoFile = analyse(wav(signals.sine(200, 12)));
  assert.ok(A.technicalWarnings("m.wav", monoFile.header, monoFile.features, { finalMix: true }).includes("mono_file"));

  const stereo = analyse(wav(signals.instrumental(15)));
  assert.equal(stereo.features.effectivelyMono, false);
  assert.deepEqual(A.technicalWarnings("mix.wav", stereo.header, stereo.features, { finalMix: true }), []);

  const quiet = analyse(wav(signals.sine(440, 1, 0.01)));
  assert.ok(A.technicalWarnings("q.wav", quiet.header, quiet.features).includes("very_quiet"));

  const lo = { ...signals.sine(440, 1), sampleRate: 22050 };
  const loR = analyse(wav(lo, { bits: 8 }));
  const w = A.technicalWarnings("lo.wav", loR.header, loR.features);
  assert.ok(w.includes("low_sample_rate") && w.includes("low_bit_depth"));
});

test("Beat + Vocals: role validation only (no instrument classification)", () => {
  const voc = analyse(wav(signals.vocal()));
  const inst = analyse(wav(signals.instrumental()));
  assert.equal(A.roleEvidence(voc.features, voc.header).likely, "vocal");
  assert.equal(A.roleEvidence(inst.features, inst.header).likely, "instrumental");
  assert.deepEqual(A.roleWarnings("beat", voc.features, voc.header), ["looks_like_vocal"]);
  assert.deepEqual(A.roleWarnings("lead_vocals", inst.features, inst.header), ["looks_like_instrumental"]);
  assert.deepEqual(A.roleWarnings("lead_vocals", voc.features, voc.header), []);
  assert.deepEqual(A.roleWarnings("beat", inst.features, inst.header), []);
  // A hi-hat is neither: unclear, no warning either way.
  const hat = analyse(wav(signals.hihat()));
  assert.equal(A.roleEvidence(hat.features, hat.header).likely, "unclear");

  const files = [
    { id: "a", slot: "beat", fileName: "beat.wav", ...inst },
    { id: "b", slot: "lead_vocals", fileName: "vox.wav", ...voc },
  ];
  const out = A.analyseOrder("beat_vocals", files);
  assert.equal(out.kind, "role_validation");
  assert.ok(out.files.every((f) => !f.classification), "no instrument classification for Beat + Vocals");
  assert.equal(out.needsReview, false);
  const swapped = A.analyseOrder("beat_vocals", [{ ...files[0], slot: "lead_vocals" }, { ...files[1], slot: "beat" }]);
  assert.equal(swapped.needsReview, true);
});

test("Full Stems: representative stems get the right suggestion, never automatic without calibration", () => {
  const expected = { kick: "kick", hihat: "closed_hihat", sub: "sub_bass", riser: "riser", vocal: "lead_vocal", instrumental: "full_instrumental" };
  for (const [sig, category] of Object.entries(expected)) {
    const c = stem(wav(signals[sig]()));
    assert.equal(c.category, category, sig);
    assert.equal(c.family, A.TAXONOMY[category][0]);
    assert.notEqual(c.decision, "auto", `${sig}: uncalibrated baseline must never decide alone`);
    assert.ok(c.reasons.includes("not_calibrated"));
    assert.equal(c.calibrated, false);
    assert.equal(c.model, A.MODEL);
  }
});

test("Full Stems: guitar vs synth is never forced", () => {
  const c = stem(wav(signals.harmonic()));
  assert.notEqual(c.decision, "auto");
  assert.ok(c.reasons.includes("ambiguous"));
  const names = [c.category, ...c.alternatives.map((a) => a.category)];
  assert.ok(names.includes("electric_guitar") && names.includes("synth_lead"), names.join());
  // Even a calibrated model must not auto-decide with no margin.
  const forced = A.decide([{ category: "electric_guitar", score: 0.96 }, { category: "synth_lead", score: 0.9 }], { calibrated: true });
  assert.equal(forced.decision, "review");
  assert.ok(forced.reasons.includes("ambiguous"));
});

test("Full Stems: multi-instrument loop is flagged as a loop for review", () => {
  const c = stem(wav(signals.loop()));
  assert.equal(c.family, "drums");
  assert.equal(c.category, "drum_loop");
  assert.notEqual(c.decision, "auto");
  assert.ok(c.alternatives.length >= 1);
});

test("silent or unreadable stems are unclassified, not guessed", () => {
  assert.equal(stem(wav(signals.silence())).decision, "unclassified");
  assert.deepEqual(A.classifyStem(null, { container: null, error: "x" }).reasons, ["unreadable"]);
});

test("decision policy thresholds (for a calibrated model)", () => {
  const d = (score, second, opts) => A.decide([{ category: "kick", score }, ...(second ? [{ category: "snare", score: second }] : [])], { calibrated: true, ...opts });
  assert.equal(d(0.97).decision, "auto");
  assert.equal(d(0.95).decision, "auto");
  assert.equal(d(0.94).decision, "review");
  assert.equal(d(0.85).decision, "review");
  assert.equal(d(0.849).decision, "unclassified");
  assert.equal(d(0.97, undefined, { quality: "clipping" }).decision, "review");
  assert.equal(d(0.97, undefined, { calibrated: false }).decision, "review");
  assert.equal(A.decide([{ category: "theremin", score: 0.99 }], { calibrated: true }).decision, "unclassified");
  assert.equal(A.decide([{ category: "kick", score: 0.99 }], { calibrated: true, supported: ["snare"] }).decision, "unclassified");
});

test("product -> pipeline: only Full Stems is classified, Mastering validates one stereo mix", () => {
  assert.equal(A.analysisKindFor("stems"), "stem_classification");
  assert.equal(A.analysisKindFor("beat_vocals"), "role_validation");
  assert.equal(A.analysisKindFor("stereo"), "master_validation");
  const mix = analyse(wav(signals.instrumental(15)));
  const out = A.analyseOrder("stereo", [{ id: "m", slot: "stereo_mix", fileName: "final.wav", ...mix }]);
  assert.equal(out.kind, "master_validation");
  assert.ok(!out.files[0].classification && !out.files[0].role, "mastering: no splitting, no classification");
  assert.deepEqual(out.files[0].warnings, []);
  const mono = analyse(wav(signals.vocal()));
  assert.equal(A.analyseOrder("stereo", [{ id: "m", slot: "stereo_mix", fileName: "final.wav", ...mono }]).needsReview, true);
  const stems = A.analyseOrder("stems", [
    { id: "1", slot: "instrument_stems", fileName: "k.wav", ...analyse(wav(signals.kick())) },
    { id: "2", slot: "reference_mix", fileName: "ref.wav", ...mix },
  ]);
  assert.ok(stems.files[0].classification);
  assert.ok(!stems.files[1].classification, "reference files are not classified");
  assert.equal(stems.needsReview, true);
});

test("names and folders of organised copies", () => {
  assert.equal(A.copyName("KICK", 1, "My Kick (final).WAV"), "KICK_01.wav");
  assert.equal(A.copyName("LEAD_VOCAL", 12, "vox.aif"), "LEAD_VOCAL_12.aif");
  assert.equal(A.copyName("OTHER", 3, "noext"), "OTHER_03");
  assert.equal(A.folderFor("kick"), "02_DRUMS");
  assert.equal(A.folderFor("sub_bass"), "03_BASS");
  assert.equal(A.folderFor("electric_guitar"), "04_MELODIC");
  assert.equal(A.folderFor("adlibs"), "05_VOCALS");
  assert.equal(A.folderFor("riser"), "06_FX");
  assert.equal(A.folderFor("full_instrumental"), "07_INSTRUMENTAL");
  assert.equal(A.folderFor("unclassified"), "10_REVIEW");
  assert.equal(A.folderFor("nope"), null);
  for (const [code, [family, label, prefix]] of Object.entries(A.TAXONOMY)) {
    assert.match(code, /^[a-z_]{2,40}$/);
    assert.match(prefix, /^[A-Z_]{2,24}$/);
    assert.ok(["drums", "bass", "melodic", "vocals", "fx", "other"].includes(family));
    assert.ok(label);
    assert.match(A.folderFor(code), /^[0-9]{2}_[A-Z_]+$/);
  }
  assert.deepEqual(A.ROLE_COPIES.beat, ["07_INSTRUMENTAL", "INSTRUMENTAL"]);
  assert.deepEqual(A.ROLE_COPIES.stereo_mix, ["07_FINAL_MIX", "FINAL_MIX"]);
  assert.deepEqual(A.ROLE_COPIES.reference_track, ["08_REFERENCE", "REFERENCE_TRACK"]);
});

test("browser measurements are sanitised and compared with the server's header", () => {
  const r = analyse(wav(signals.kick(2)));
  const clean = A.sanitizeMeasurement({ header: { ...r.header, sampleRate: 44100, evil: "<script>" }, features: { ...r.features, peakDbfs: "loud", extra: 1 } });
  assert.equal(clean.header.evil, undefined);
  assert.equal(clean.features.extra, undefined);
  assert.equal(clean.features.peakDbfs, undefined);
  assert.equal(clean.features.silent, false);
  assert.equal(A.sanitizeMeasurement({ header: { sampleRate: 1e12 } }).header.sampleRate, undefined);
  assert.equal(A.sanitizeMeasurement("x"), null);
  assert.equal(A.sanitizeMeasurement({ header: {}, features: { peakDbfs: 0 } }).features, null, "too few measurements");
  assert.equal(A.headerMismatch({ sampleRate: 44100, channels: 2, bitDepth: 24 }, { sampleRate: 48000, channels: 2, bitDepth: 24 }), true);
  assert.equal(A.headerMismatch({ sampleRate: 44100, channels: 2, bitDepth: 24 }, { sampleRate: 44100, channels: 2, bitDepth: 24 }), false);
  assert.equal(A.headerMismatch(null, { sampleRate: 44100 }), false);
  const pub = A.publicHeader(r.header);
  assert.deepEqual(Object.keys(pub).sort(), ["bitDepth", "channels", "container", "durationSec", "encoding", "frames", "sampleRate", "truncated"]);
});
