/* MRKLL Audio Intelligence — analysis core (no dependencies).
 *
 * One file, three places:
 *   - the customer's browser (upload.html): while the file is read for its
 *     MD5, the samples are measured locally; nothing extra is sent anywhere
 *     except the resulting numbers;
 *   - the API (Node): header check of the file read back from Drive,
 *     product rules, decisions, names of organised copies;
 *   - the studio's analysis worker (worker/audio-worker.js), on the full file.
 *
 * It NEVER changes audio. It reads WAV (PCM 8/16/24/32-bit, 32/64-bit float,
 * WAVE_FORMAT_EXTENSIBLE) and AIFF/AIFC (NONE, sowt, fl32). Other formats
 * (MP3, FLAC…) are stored as they are and reported "not analysed".
 *
 * The stem classifier here is a transparent rule-based BASELINE
 * ("heuristic-baseline-1"). It is not calibrated on MRKLL material, so its
 * scores are not probabilities and it can never classify automatically:
 * every suggestion goes to the technician. A calibrated model can replace
 * it behind the same interface (see docs/mix-master-portal.md).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.MrkllAudio = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var ANALYZER = "mrkll-audio-1";
  var MODEL = "heuristic-baseline-1";
  var MAX_ANALYSED_SECONDS = 20 * 60;     // longer files: first 20 minutes, marked partial
  var THRESHOLDS = { auto: 0.95, review: 0.85, minMargin: 0.15 };

  /* ------------------------------------------------------------------ */
  /* Taxonomy                                                            */
  /* ------------------------------------------------------------------ */

  // code: [family, label, copy name prefix]
  var TAXONOMY = {
    kick: ["drums", "Kick", "KICK"],
    snare: ["drums", "Snare", "SNARE"],
    clap: ["drums", "Clap", "CLAP"],
    closed_hihat: ["drums", "Closed Hi-Hat", "HIHAT_CLOSED"],
    open_hihat: ["drums", "Open Hi-Hat", "HIHAT_OPEN"],
    cymbals: ["drums", "Cymbals", "CYMBALS"],
    toms: ["drums", "Toms", "TOMS"],
    percussion: ["drums", "Percussion", "PERCUSSION"],
    drum_loop: ["drums", "Drum Loop", "DRUM_LOOP"],
    sub_bass: ["bass", "Sub Bass", "SUB_BASS"],
    synth_bass: ["bass", "Synth Bass", "SYNTH_BASS"],
    electric_bass: ["bass", "Electric Bass", "BASS_ELECTRIC"],
    acoustic_bass: ["bass", "Acoustic Bass", "BASS_ACOUSTIC"],
    bass_loop: ["bass", "Bass Loop", "BASS_LOOP"],
    piano: ["melodic", "Piano", "PIANO"],
    electric_piano: ["melodic", "Electric Piano", "ELECTRIC_PIANO"],
    acoustic_guitar: ["melodic", "Acoustic Guitar", "GUITAR_ACOUSTIC"],
    electric_guitar: ["melodic", "Electric Guitar", "GUITAR_ELECTRIC"],
    strings: ["melodic", "Strings", "STRINGS"],
    synth_lead: ["melodic", "Synth Lead", "SYNTH_LEAD"],
    synth_pad: ["melodic", "Synth Pad", "SYNTH_PAD"],
    arpeggio: ["melodic", "Arpeggio", "ARPEGGIO"],
    pluck: ["melodic", "Pluck", "PLUCK"],
    organ: ["melodic", "Organ", "ORGAN"],
    brass: ["melodic", "Brass", "BRASS"],
    woodwinds: ["melodic", "Woodwinds", "WOODWINDS"],
    lead_vocal: ["vocals", "Lead Vocal", "LEAD_VOCAL"],
    backing_vocal: ["vocals", "Backing Vocal", "BACKING_VOCAL"],
    doubles: ["vocals", "Doubles", "DOUBLE"],
    adlibs: ["vocals", "Adlibs", "ADLIB"],
    choir: ["vocals", "Choir", "CHOIR"],
    vocal_chop: ["vocals", "Vocal Chop", "VOCAL_CHOP"],
    spoken_word: ["vocals", "Spoken Word", "SPOKEN_WORD"],
    riser: ["fx", "Riser", "FX_RISER"],
    downlifter: ["fx", "Downlifter", "FX_DOWNLIFTER"],
    impact: ["fx", "Impact", "FX_IMPACT"],
    sweep: ["fx", "Sweep", "FX_SWEEP"],
    transition: ["fx", "Transition", "FX_TRANSITION"],
    noise: ["fx", "Noise", "FX_NOISE"],
    texture: ["fx", "Texture", "FX_TEXTURE"],
    atmosphere: ["fx", "Atmosphere", "FX_ATMOSPHERE"],
    full_instrumental: ["other", "Full Instrumental", "INSTRUMENTAL"],
    full_mix: ["other", "Full Mix", "FULL_MIX"],
    other_instrument: ["other", "Other Instrument", "OTHER"],
    unclassified: ["other", "Unclassified", "UNCLASSIFIED"],
  };

  var FAMILY_FOLDERS = { drums: "02_DRUMS", bass: "03_BASS", melodic: "04_MELODIC", vocals: "05_VOCALS", fx: "06_FX" };
  var CATEGORY_FOLDERS = { full_instrumental: "07_INSTRUMENTAL", full_mix: "10_REVIEW", other_instrument: "10_REVIEW", unclassified: "10_REVIEW" };

  // Beat + Vocals and Mastering: the file type chosen by the customer
  // decides the copy (no instrument classification).
  var ROLE_COPIES = {
    beat: ["07_INSTRUMENTAL", "INSTRUMENTAL"],
    lead_vocals: ["05_VOCALS", "LEAD_VOCAL"],
    backing_vocals: ["05_VOCALS", "BACKING_VOCAL"],
    doubles: ["05_VOCALS", "DOUBLE"],
    adlibs: ["05_VOCALS", "ADLIB"],
    reference_mix: ["08_REFERENCE", "REFERENCE_MIX"],
    stereo_mix: ["07_FINAL_MIX", "FINAL_MIX"],
    reference_track: ["08_REFERENCE", "REFERENCE_TRACK"],
  };
  // File types whose files are classified (Full Stems only).
  var CLASSIFIED_SLOTS = { instrument_stems: true, vocal_stems: true };

  function analysisKindFor(profile) {
    return profile === "stems" ? "stem_classification" : profile === "beat_vocals" ? "role_validation" : "master_validation";
  }

  function folderFor(category) {
    var t = TAXONOMY[category];
    if (!t) return null;
    return CATEGORY_FOLDERS[category] || FAMILY_FOLDERS[t[0]];
  }

  function extensionOf(name) {
    var m = /\.([A-Za-z0-9]{1,5})$/.exec(String(name || ""));
    return m ? m[1].toLowerCase() : "";
  }

  // KICK_01.wav — the original name is kept in the database, never lost.
  function copyName(prefix, index, originalName) {
    var ext = extensionOf(originalName);
    return prefix + "_" + (index < 10 ? "0" : "") + index + (ext ? "." + ext : "");
  }

  /* ------------------------------------------------------------------ */
  /* Headers                                                             */
  /* ------------------------------------------------------------------ */

  function ascii(b, o, n) {
    var s = "";
    for (var i = 0; i < n && o + i < b.length; i++) s += String.fromCharCode(b[o + i]);
    return s;
  }
  function u16le(b, o) { return b[o] | (b[o + 1] << 8); }
  function u32le(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 16777216; }
  function u16be(b, o) { return (b[o] << 8) | b[o + 1]; }
  function u32be(b, o) { return b[o] * 16777216 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]); }
  function ext80(b, o) {
    var exp = ((b[o] & 0x7f) << 8) | b[o + 1];
    var mant = u32be(b, o + 2) * 4294967296 + u32be(b, o + 6);
    if (!exp && !mant) return 0;
    return mant * Math.pow(2, exp - 16383 - 63);
  }

  // First bytes of a file (64 KiB are plenty) -> format description, or
  // { container: null, error } when it is not a readable WAV / AIFF.
  function parseHeader(bytes, totalSize) {
    var b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (b.length < 12) return { container: null, error: "too_short" };
    var id = ascii(b, 0, 4), kind = ascii(b, 8, 4);
    if (id === "RIFF" && kind === "WAVE") return parseWav(b, totalSize);
    if (id === "RF64" && kind === "WAVE") return { container: "wav", error: "rf64_not_supported" };
    if (id === "FORM" && (kind === "AIFF" || kind === "AIFC")) return parseAiff(b, kind === "AIFC", totalSize);
    return { container: null, error: "not_wav_or_aiff" };
  }

  function finish(h, totalSize) {
    if (!h.sampleRate || !h.channels || !h.bitDepth) return { container: h.container, error: "incomplete_format" };
    if (h.channels > 32 || h.sampleRate < 1000 || h.sampleRate > 768000) return { container: h.container, error: "implausible_format" };
    if ([8, 16, 24, 32, 64].indexOf(h.bitDepth) < 0 || (h.encoding === "float" && h.bitDepth !== 32 && h.bitDepth !== 64)) {
      return { container: h.container, error: "unsupported_sample_format" };
    }
    if (h.dataOffset == null) return { container: h.container, error: "no_audio_data" };
    var frameBytes = h.channels * h.bitDepth / 8;
    var available = totalSize ? Math.max(0, totalSize - h.dataOffset) : h.dataBytes;
    var bytes = h.dataBytes == null || h.dataBytes > available ? available : h.dataBytes;
    h.truncated = Boolean(totalSize && h.dataBytes != null && h.dataBytes > available);
    h.dataBytes = bytes;
    h.frames = bytes != null ? Math.floor(bytes / frameBytes) : null;
    h.durationSec = h.frames != null ? h.frames / h.sampleRate : null;
    h.frameBytes = frameBytes;
    return h;
  }

  function parseWav(b, totalSize) {
    var h = { container: "wav", encoding: null, littleEndian: true, dataOffset: null, dataBytes: null };
    var pos = 12;
    while (pos + 8 <= b.length) {
      var cid = ascii(b, pos, 4), size = u32le(b, pos + 4), body = pos + 8;
      if (cid === "fmt ") {
        if (body + 16 > b.length) break;
        var tag = u16le(b, body);
        h.channels = u16le(b, body + 2);
        h.sampleRate = u32le(b, body + 4);
        h.bitDepth = u16le(b, body + 14);
        if (tag === 0xfffe && size >= 40 && body + 26 <= b.length) tag = u16le(b, body + 24);
        if (tag === 1) h.encoding = "pcm";
        else if (tag === 3) h.encoding = "float";
        else return { container: "wav", error: "compressed_wav" };
      } else if (cid === "data") {
        h.dataOffset = body;
        h.dataBytes = size === 0xffffffff ? null : size;
        break;
      }
      pos = body + size + (size & 1);
    }
    if (!h.encoding) return { container: "wav", error: h.dataOffset == null ? "header_incomplete" : "no_format_chunk" };
    return finish(h, totalSize);
  }

  function parseAiff(b, isAifc, totalSize) {
    var h = { container: isAifc ? "aifc" : "aiff", encoding: "pcm", littleEndian: false, dataOffset: null, dataBytes: null };
    var pos = 12;
    while (pos + 8 <= b.length) {
      var cid = ascii(b, pos, 4), size = u32be(b, pos + 4), body = pos + 8;
      if (cid === "COMM") {
        if (body + 18 > b.length) break;
        h.channels = u16be(b, body);
        h.bitDepth = u16be(b, body + 6);
        h.sampleRate = Math.round(ext80(b, body + 8));
        if (isAifc && body + 22 <= b.length) {
          var comp = ascii(b, body + 18, 4);
          if (comp === "sowt") h.littleEndian = true;
          else if (comp === "fl32" || comp === "FL32") { h.encoding = "float"; h.bitDepth = 32; }
          else if (comp === "fl64" || comp === "FL64") { h.encoding = "float"; h.bitDepth = 64; }
          else if (comp !== "NONE") return { container: h.container, error: "compressed_aiff" };
        }
      } else if (cid === "SSND") {
        if (body + 8 > b.length) break;
        var offset = u32be(b, body);
        h.dataOffset = body + 8 + offset;
        h.dataBytes = Math.max(0, size - 8 - offset);
        break;
      }
      pos = body + size + (size & 1);
    }
    if (!h.channels) return { container: h.container, error: "no_format_chunk" };
    return finish(h, totalSize);
  }

  /* ------------------------------------------------------------------ */
  /* Signal measurements (streaming)                                     */
  /* ------------------------------------------------------------------ */

  function db(x) { return x > 0 ? 10 * Math.log(x) / Math.LN10 : -200; }
  function round(x, n) { var p = Math.pow(10, n || 2); return Math.round(x * p) / p; }

  // Feed the file's bytes from the start, in order, in any chunk size.
  function createAnalyzer(h) {
    var ch = h.channels, sr = h.sampleRate, bps = h.bitDepth / 8, fb = h.frameBytes;
    var maxFrames = Math.min(h.frames || Infinity, Math.floor(MAX_ANALYSED_SECONDS * sr));
    var start = h.dataOffset, end = h.dataOffset + maxFrames * fb;
    var pos = 0;                 // absolute position of the next byte pushed
    var carry = null;            // bytes of an incomplete frame
    var frames = 0;
    var peak = new Float64Array(ch), sumSq = new Float64Array(ch), run = new Int32Array(ch);
    var clipped = 0, clipEvents = 0;
    var sLL = 0, sRR = 0, sLR = 0, sSide = 0, total = 0, low = 0, high = 0, zc = 0, prevSign = 0;
    var lp = 0, lp5 = 0, aLow = 1 - Math.exp(-2 * Math.PI * 150 / sr), aHigh = 1 - Math.exp(-2 * Math.PI * 5000 / sr);
    var win = Math.max(1, Math.round(sr * 0.05)), wFrames = 0, wEnergy = 0, wDetail = 0, windows = [], details = [], onsets = 0, onsetsHi = 0;
    var view = null;
    var intMax = Math.pow(2, h.bitDepth - 1), clipLevel = 0.9999;

    function sampleAt(bytes, o) {
      var le = h.littleEndian;
      if (h.encoding === "float") {
        if (!view || view.buffer !== bytes.buffer) view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return bps === 4 ? view.getFloat32(o, le) : view.getFloat64(o, le);
      }
      var v;
      if (bps === 1) return (bytes[o] - 128) / 128;             // 8-bit WAV is unsigned
      if (bps === 2) v = le ? bytes[o] | (bytes[o + 1] << 8) : (bytes[o] << 8) | bytes[o + 1];
      else if (bps === 3) v = le ? bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) : (bytes[o] << 16) | (bytes[o + 1] << 8) | bytes[o + 2];
      else v = le ? bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)
                  : (bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3];
      var bits = bps * 8;
      if (bits < 32 && v >= intMax) v -= intMax * 2;
      return v / intMax;
    }

    function frame(bytes, o) {
      var mono = 0, l = 0, r = 0;
      for (var c = 0; c < ch; c++) {
        var x = sampleAt(bytes, o + c * bps);
        if (x !== x) x = 0;
        var a = x < 0 ? -x : x;
        if (a > peak[c]) peak[c] = a;
        sumSq[c] += x * x;
        if (a >= clipLevel) { clipped++; run[c]++; if (run[c] === 3) clipEvents++; } else run[c] = 0;
        mono += x;
        if (c === 0) l = x; else if (c === 1) r = x;
      }
      mono /= ch;
      if (ch >= 2) { sLL += l * l; sRR += r * r; sLR += l * r; var s = (l - r) / 2; sSide += s * s; }
      total += mono * mono;
      lp += aLow * (mono - lp); low += lp * lp;
      lp5 += aHigh * (mono - lp5); var hp = mono - lp5; high += hp * hp;
      var sign = mono > 1e-4 ? 1 : mono < -1e-4 ? -1 : 0;
      if (sign && prevSign && sign !== prevSign) zc++;
      if (sign) prevSign = sign;
      wEnergy += mono * mono;
      wDetail += hp * hp;                           // high band: hats over a sustained bass / chord
      if (++wFrames === win) {
        var e = wEnergy / win, ed = wDetail / win;
        if (isOnset(windows, e)) onsets++;
        if (isOnset(details, ed)) onsetsHi++;
        windows.push(e); details.push(ed);
        wFrames = 0; wEnergy = 0; wDetail = 0;
      }
      frames++;
    }

    function isOnset(list, e) {
      var n = list.length;
      if (n < 4 || e <= 1e-5) return false;
      var avg = (list[n - 1] + list[n - 2] + list[n - 3] + list[n - 4]) / 4;
      return e > 4 * avg && list[n - 1] * 2 < e;
    }

    function push(chunk) {
      var bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      var from = pos, to = pos + bytes.length;
      pos = to;
      if (to <= start || from >= end) return;
      var a = Math.max(start, from) - from, z = Math.min(end, to) - from;
      var part = bytes.subarray(a, z);
      if (carry) {
        var need = fb - carry.length;
        var joined = new Uint8Array(carry.length + Math.min(need, part.length));
        joined.set(carry); joined.set(part.subarray(0, need), carry.length);
        if (joined.length < fb) { carry = joined; return; }
        frame(joined, 0);
        part = part.subarray(need);
        carry = null;
      }
      var whole = Math.floor(part.length / fb) * fb;
      for (var o = 0; o < whole; o += fb) frame(part, o);
      if (whole < part.length) carry = part.slice(whole);
    }

    function result() {
      var dur = frames / sr;
      var peakAll = 0, energy = 0;
      for (var c = 0; c < ch; c++) { if (peak[c] > peakAll) peakAll = peak[c]; energy += sumSq[c]; }
      var rms = frames ? energy / (frames * ch) : 0;
      var silentWin = 0;
      for (var i = 0; i < windows.length; i++) if (windows[i] < 1e-5) silentWin++;     // below -50 dBFS
      var third = Math.floor(windows.length / 3), first = 0, last = 0;
      for (var j = 0; j < third; j++) { first += windows[j]; last += windows[windows.length - 1 - j]; }
      var corr = ch >= 2 && sLL > 0 && sRR > 0 ? sLR / Math.sqrt(sLL * sRR) : null;
      var out = {
        analyzer: ANALYZER,
        analysedSeconds: round(dur, 2),
        partial: Boolean(h.frames && frames < h.frames),
        peakDbfs: round(db(peakAll * peakAll), 2),
        rmsDbfs: round(db(rms), 2),
        crestDb: round(db(peakAll * peakAll) - db(rms), 2),
        clippedSamples: clipped,
        clipEvents: clipEvents,
        silent: peakAll < 0.001 || rms < 1e-7,
        silentFraction: windows.length ? round(silentWin / windows.length, 4) : 1,
        lowRatio: total > 0 ? round(low / total, 4) : 0,
        highRatio: total > 0 ? round(high / total, 4) : 0,
        zeroCrossingsPerSecond: dur > 0 ? round(zc / dur, 1) : 0,
        onsetsPerSecond: dur > 0 ? round(Math.max(onsets, onsetsHi) / dur, 3) : 0,
        levelTrendDb: third > 0 && first > 0 && last > 0 ? round(db(last / third) - db(first / third), 2) : 0,
        channelCorrelation: corr == null ? null : round(corr, 5),
        sideToMidDb: ch >= 2 && total > 0 ? round(db(sSide) - db(total), 2) : null,
      };
      out.effectivelyMono = ch === 1 || (corr != null && corr > 0.999 && out.sideToMidDb < -40);
      return out;
    }

    return { push: push, result: result, get done() { return pos >= end; } };
  }

  // Convenience: a whole file already in memory.
  function analyzeBytes(bytes, totalSize) {
    var b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    var h = parseHeader(b.subarray(0, Math.min(b.length, 1048576)), totalSize || b.length);
    if (!h.sampleRate) return { header: h, features: null };
    var a = createAnalyzer(h);
    a.push(b);
    return { header: h, features: a.result() };
  }

  /* ------------------------------------------------------------------ */
  /* Technical checks                                                    */
  /* ------------------------------------------------------------------ */

  var LOSSY = { mp3: 1, m4a: 1, aac: 1, ogg: 1, opus: 1, wma: 1 };
  var WARNING_TEXT = {
    unreadable: "The file could not be read as WAV/AIFF — it may be damaged or mislabelled.",
    format_not_analysed: "Format not analysed automatically (only WAV and AIFF are measured).",
    lossy_format: "Compressed format (e.g. MP3): please send WAV or AIFF if you have it.",
    truncated: "The file seems shorter than its header says — it may be incomplete.",
    silent: "The file is silent.",
    clipping: "Clipping detected (samples at full scale).",
    mono_file: "Mono file — a final mix is normally stereo.",
    mono_content: "Both channels are identical (mono content in a stereo file).",
    low_sample_rate: "Sample rate below 44.1 kHz.",
    low_bit_depth: "Bit depth below 16-bit.",
    very_short: "Very short file.",
    very_quiet: "Very low level (peak below −30 dBFS).",
    analysed_partially: "Only the first 20 minutes were measured.",
    looks_like_vocal: "This sounds like a vocal recording, not an instrumental — check the file type.",
    looks_like_instrumental: "This sounds like an instrumental or a full mix, not a vocal — check the file type.",
    header_mismatch: "The file on our side does not match what your browser measured.",
  };
  // Warnings the technician must look at before production.
  var BLOCKING = { unreadable: 1, truncated: 1, silent: 1, header_mismatch: 1 };

  // expect: { finalMix: bool }  (mastering: one stereo final mix)
  function technicalWarnings(fileName, header, features, expect) {
    var w = [];
    var ext = extensionOf(fileName);
    if (!header || !header.sampleRate) {
      if (ext === "wav" || ext === "wave" || ext === "aif" || ext === "aiff" || ext === "aifc") w.push("unreadable");
      else w.push("format_not_analysed");
      if (LOSSY[ext]) w.push("lossy_format");
      return w;
    }
    if (header.truncated) w.push("truncated");
    if (header.sampleRate < 44100) w.push("low_sample_rate");
    if (header.bitDepth < 16) w.push("low_bit_depth");
    if (expect && expect.finalMix && header.channels === 1) w.push("mono_file");
    if (!features) return w;
    if (features.silent) { w.push("silent"); return w; }
    if (features.clipEvents > 0) w.push("clipping");
    if (expect && expect.finalMix && header.channels >= 2 && features.effectivelyMono) w.push("mono_content");
    if (features.analysedSeconds < (expect && expect.finalMix ? 10 : 0.05)) w.push("very_short");
    if (features.peakDbfs < -30) w.push("very_quiet");
    if (features.partial) w.push("analysed_partially");
    return w;
  }

  // Beat + Vocals: does a file sound like a vocal or an instrumental?
  // Deliberately cautious: "unclear" unless several signs agree.
  function roleEvidence(features, header) {
    if (!features || features.silent) return { likely: "unclear", vocal: 0, instrumental: 0 };
    var vocal = 0, inst = 0;
    if (features.silentFraction > 0.15) vocal++;            // phrases with gaps
    if (features.lowRatio < 0.25) vocal++;                  // little energy below ~150 Hz
    if (features.highRatio < 0.15) vocal++;                 // not a cymbal / noise track
    if (features.effectivelyMono) vocal++;
    if (features.silentFraction < 0.05) inst++;             // continuous
    if (features.lowRatio > 0.35) inst++;                   // bass / kick
    if (header && header.channels >= 2 && !features.effectivelyMono) inst++;
    var likely = vocal === 4 && inst === 0 ? "vocal" : inst === 3 && vocal <= 1 ? "instrumental" : "unclear";
    return { likely: likely, vocal: vocal, instrumental: inst };
  }

  function roleWarnings(slot, features, header) {
    var e = roleEvidence(features, header);
    if (slot === "beat" && e.likely === "vocal") return ["looks_like_vocal"];
    if ((slot === "lead_vocals" || slot === "backing_vocals" || slot === "doubles" || slot === "adlibs") && e.likely === "instrumental") {
      return ["looks_like_instrumental"];
    }
    return [];
  }

  /* ------------------------------------------------------------------ */
  /* Stem classification (Full Stems only)                               */
  /* ------------------------------------------------------------------ */

  // Raw rule scores (0..1). Overlapping rules on purpose: when the signal
  // does not separate two instruments, both score and the margin is small.
  function stemScores(f, header) {
    var s = {};
    function add(k, v) { if (v > 0) s[k] = Math.max(s[k] || 0, Math.min(1, v)); }
    var L = f.lowRatio, H = f.highRatio, S = f.silentFraction, O = f.onsetsPerSecond, C = f.crestDb, T = f.levelTrendDb;
    var stereo = header && header.channels >= 2 && !f.effectivelyMono;
    var dur = f.analysedSeconds;

    if (L > 0.5 && O >= 0.3 && S > 0.3 && C > 10) add("kick", 0.9);
    if (L > 0.6 && S < 0.5 && C < 14 && O < 1.5) add("sub_bass", stereo ? 0.4 : 0.85);
    if (L > 0.3 && L <= 0.7 && S < 0.6 && O < 3) { add("synth_bass", 0.5); add("electric_bass", 0.45); }
    if (H > 0.3 && O > 2 && S > 0.3) add("closed_hihat", 0.8);
    if (H > 0.3 && S <= 0.3 && Math.abs(T) < 6) { add("open_hihat", 0.45); add("cymbals", 0.4); }
    if (L < 0.2 && H > 0.08 && H <= 0.3 && O > 0.3 && S > 0.3 && C > 10) { add("snare", 0.55); add("clap", 0.5); }
    if (O > 2 && H > 0.05 && H <= 0.3 && L < 0.3) add("percussion", 0.4);
    if (O > 1.5 && L > 0.15 && S < 0.3) { add("drum_loop", 0.6); add("bass_loop", 0.3); }
    if (L < 0.25 && H > 0.005 && H < 0.15 && S > 0.1 && S < 0.8 && f.effectivelyMono) {
      add("lead_vocal", 0.55); add("backing_vocal", 0.45); add("doubles", 0.35);
      if (S >= 0.6) add("adlibs", 0.5);
    }
    if (stereo && L > 0.12 && S < 0.05 && dur > 60) { add("full_instrumental", 0.6); add("full_mix", 0.5); }
    if (T > 12) add("riser", 0.9);
    if (T < -12) add("downlifter", 0.9);
    if (O < 0.3 && C > 15 && S > 0.5 && dur < 10) add("impact", 0.5);
    if (H > 0.3 && O < 0.3 && S < 0.2 && Math.abs(T) < 6) { add("atmosphere", 0.4); add("noise", 0.4); add("texture", 0.3); }
    if (L < 0.3 && H < 0.3 && S < 0.1 && O < 3 && L > 0.01) {
      add("electric_guitar", 0.45); add("synth_lead", 0.45); add("synth_pad", 0.35); add("piano", 0.3); add("strings", 0.3);
    }
    return s;
  }

  // -> { category, family, confidence, margin, alternatives, decision, reasons, model, calibrated }
  function classifyStem(features, header, opts) {
    var calibrated = Boolean(opts && opts.calibrated);
    if (!header || !header.sampleRate) return decide([], { calibrated: calibrated, quality: "unreadable" });
    if (!features) return decide([], { calibrated: calibrated, quality: "not_measured" });
    if (features.silent) return decide([], { calibrated: calibrated, quality: "silent" });
    var s = stemScores(features, header);
    var keys = Object.keys(s);
    var sum = 0.1;                                       // "something else" mass
    keys.forEach(function (k) { sum += s[k]; });
    var cands = keys.map(function (k) { return { category: k, score: s[k] / sum }; })
      .sort(function (a, b) { return b.score - a.score || (a.category < b.category ? -1 : 1); });
    return decide(cands, { calibrated: calibrated, quality: features.clipEvents > 0 ? "clipping" : "ok" });
  }

  // Decision policy. Thresholds are TARGETS for a calibrated model; a raw
  // score is never treated as a probability: without calibration nothing is
  // automatic.
  function decide(candidates, opts) {
    opts = opts || {};
    var reasons = [];
    var top = candidates[0], second = candidates[1];
    var model = opts.model || MODEL;
    if (!top) {
      reasons.push(/^(silent|unreadable|not_measured)$/.test(opts.quality || "") ? opts.quality : "no_match");
      return { category: "unclassified", family: "other", confidence: 0, margin: 0, alternatives: [], decision: "unclassified",
        reasons: reasons, model: model, calibrated: Boolean(opts.calibrated) };
    }
    var conf = round(top.score, 4);
    var margin = round(top.score - (second ? second.score : 0), 4);
    var supported = Object.prototype.hasOwnProperty.call(TAXONOMY, top.category) && (!opts.supported || opts.supported.indexOf(top.category) >= 0);
    var decision;
    if (!supported) { decision = "unclassified"; reasons.push("class_not_supported"); }
    else if (conf >= THRESHOLDS.auto && margin >= THRESHOLDS.minMargin && opts.calibrated && (opts.quality || "ok") === "ok") decision = "auto";
    else if (conf >= THRESHOLDS.review) decision = "review";
    else decision = "unclassified";
    if (decision !== "auto") {
      if (!opts.calibrated) reasons.push("not_calibrated");
      if (margin < THRESHOLDS.minMargin) reasons.push("ambiguous");
      if (conf < THRESHOLDS.review) reasons.push("low_confidence");
      else if (conf < THRESHOLDS.auto) reasons.push("below_auto_threshold");
      if (opts.quality && opts.quality !== "ok") reasons.push("quality_" + opts.quality);
    }
    return {
      category: supported ? top.category : "unclassified",
      family: supported ? TAXONOMY[top.category][0] : "other",
      confidence: conf,
      margin: margin,
      alternatives: candidates.slice(1, 4).map(function (c) { return { category: c.category, score: round(c.score, 4) }; }),
      decision: decision,
      reasons: reasons,
      model: model,
      calibrated: Boolean(opts.calibrated),
    };
  }

  /* ------------------------------------------------------------------ */
  /* Analysis of one order (pure: input = stored measurements)           */
  /* ------------------------------------------------------------------ */

  // files: [{ id, slot, fileName, header, features }]
  // -> { kind, files: [{ fileId, warnings, role?, classification? }], needsReview, summary }
  function analyseOrder(profile, files, opts) {
    var kind = analysisKindFor(profile);
    var out = [];
    var counts = { auto: 0, review: 0, unclassified: 0, warnings: 0 };
    (files || []).forEach(function (f) {
      var expect = { finalMix: kind === "master_validation" && f.slot === "stereo_mix" };
      var warnings = technicalWarnings(f.fileName, f.header, f.features, expect);
      var entry = { fileId: f.id, slot: f.slot };
      if (kind === "role_validation") {
        entry.role = roleEvidence(f.features, f.header);
        warnings = warnings.concat(roleWarnings(f.slot, f.features, f.header));
      }
      if (kind === "stem_classification" && CLASSIFIED_SLOTS[f.slot]) {
        entry.classification = classifyStem(f.features, f.header, opts);
        counts[entry.classification.decision]++;
      }
      entry.warnings = warnings;
      if (warnings.length) counts.warnings++;
      out.push(entry);
    });
    var blocking = out.some(function (e) { return e.warnings.some(function (w) { return BLOCKING[w] || w === "clipping" || /^looks_like_/.test(w) || w === "mono_file" || w === "mono_content"; }); });
    return { kind: kind, files: out, needsReview: blocking || counts.review + counts.unclassified > 0, summary: counts };
  }

  /* ------------------------------------------------------------------ */
  /* Input hygiene (server side)                                         */
  /* ------------------------------------------------------------------ */

  // Keeps only known numeric / boolean measurements in plausible ranges.
  // Browser numbers are informative only: they are never trusted for
  // anything but suggestions to the customer and the technician.
  var FEATURE_RANGES = {
    analysedSeconds: [0, 86400], peakDbfs: [-200, 10], rmsDbfs: [-200, 10], crestDb: [-10, 250],
    clippedSamples: [0, 1e12], clipEvents: [0, 1e12], silentFraction: [0, 1], lowRatio: [0, 2], highRatio: [0, 2],
    zeroCrossingsPerSecond: [0, 1e7], onsetsPerSecond: [0, 1000], levelTrendDb: [-300, 300],
    channelCorrelation: [-1.01, 1.01], sideToMidDb: [-300, 100],
  };
  var HEADER_RANGES = { sampleRate: [1000, 768000], bitDepth: [8, 64], channels: [1, 32], durationSec: [0, 86400], frames: [0, 1e13] };

  function cleanNumbers(input, ranges) {
    var out = {};
    if (!input || typeof input !== "object") return out;
    Object.keys(ranges).forEach(function (k) {
      var v = input[k];
      if (typeof v === "number" && isFinite(v) && v >= ranges[k][0] && v <= ranges[k][1]) out[k] = v;
    });
    return out;
  }
  function sanitizeMeasurement(m) {
    if (!m || typeof m !== "object") return null;
    var header = cleanNumbers(m.header, HEADER_RANGES);
    if (m.header && typeof m.header.container === "string" && /^(wav|aiff|aifc)$/.test(m.header.container)) header.container = m.header.container;
    if (m.header && typeof m.header.encoding === "string" && /^(pcm|float)$/.test(m.header.encoding)) header.encoding = m.header.encoding;
    if (m.header && typeof m.header.error === "string" && /^[a-z_0-9]{1,40}$/.test(m.header.error)) header.error = m.header.error;
    var features = m.features ? cleanNumbers(m.features, FEATURE_RANGES) : null;
    if (features) {
      ["silent", "partial", "effectivelyMono"].forEach(function (k) { if (typeof m.features[k] === "boolean") features[k] = m.features[k]; });
      if (Object.keys(features).length < 8) features = null;
    }
    return { header: header, features: features };
  }

  // Header from the browser vs header read back from Drive.
  function headerMismatch(browser, server) {
    if (!browser || !server || !server.sampleRate || !browser.sampleRate) return false;
    return browser.sampleRate !== server.sampleRate || browser.channels !== server.channels || browser.bitDepth !== server.bitDepth;
  }

  function publicHeader(h) {
    if (!h) return null;
    if (!h.sampleRate) return { container: h.container || null, error: h.error || "unreadable" };
    return { container: h.container, encoding: h.encoding, sampleRate: h.sampleRate, bitDepth: h.bitDepth, channels: h.channels,
      durationSec: h.durationSec == null ? null : round(h.durationSec, 3), frames: h.frames, truncated: Boolean(h.truncated) };
  }

  return {
    ANALYZER: ANALYZER, MODEL: MODEL, THRESHOLDS: THRESHOLDS, TAXONOMY: TAXONOMY, ROLE_COPIES: ROLE_COPIES,
    CLASSIFIED_SLOTS: CLASSIFIED_SLOTS, FAMILY_FOLDERS: FAMILY_FOLDERS, WARNING_TEXT: WARNING_TEXT, BLOCKING: BLOCKING,
    analysisKindFor: analysisKindFor, folderFor: folderFor, copyName: copyName, extensionOf: extensionOf,
    parseHeader: parseHeader, createAnalyzer: createAnalyzer, analyzeBytes: analyzeBytes,
    technicalWarnings: technicalWarnings, roleEvidence: roleEvidence, roleWarnings: roleWarnings,
    stemScores: stemScores, classifyStem: classifyStem, decide: decide, analyseOrder: analyseOrder,
    sanitizeMeasurement: sanitizeMeasurement, headerMismatch: headerMismatch, publicHeader: publicHeader,
  };
});
