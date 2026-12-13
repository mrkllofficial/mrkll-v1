"use strict";
// Synthetic audio for tests: deterministic signals written as WAV / AIFF.

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296 * 2 - 1; };
}

// gen(t, channelIndex, frameIndex) -> sample in [-1, 1]
function render({ seconds, sampleRate = 44100, channels = 1, gen }) {
  const frames = Math.round(seconds * sampleRate);
  const out = Array.from({ length: channels }, () => new Float64Array(frames));
  for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) out[c][i] = gen(i / sampleRate, c, i);
  return { sampleRate, channels: out };
}

function pcmBytes(signal, bits, floatFmt, littleEndian) {
  const ch = signal.channels.length, frames = signal.channels[0].length, bps = bits / 8;
  const buf = Buffer.alloc(frames * ch * bps);
  let o = 0;
  for (let i = 0; i < frames; i++) for (let c = 0; c < ch; c++) {
    const x = Math.max(-1, Math.min(1, signal.channels[c][i]));
    if (floatFmt) { littleEndian ? buf.writeFloatLE(x, o) : buf.writeFloatBE(x, o); }
    else if (bits === 8) buf[o] = Math.round(x * 127 + 128);
    else {
      const max = 2 ** (bits - 1);
      const v = Math.max(-max, Math.min(max - 1, Math.round(x * max)));
      littleEndian ? buf.writeIntLE(v, o, bps) : buf.writeIntBE(v, o, bps);
    }
    o += bps;
  }
  return buf;
}

function wav(signal, { bits = 16, float = false, extensible = false, extraChunk = false } = {}) {
  const ch = signal.channels.length, data = pcmBytes(signal, bits, float, true);
  const fmt = Buffer.alloc(extensible ? 40 : 16);
  fmt.writeUInt16LE(extensible ? 0xfffe : float ? 3 : 1, 0);
  fmt.writeUInt16LE(ch, 2);
  fmt.writeUInt32LE(signal.sampleRate, 4);
  fmt.writeUInt32LE(signal.sampleRate * ch * bits / 8, 8);
  fmt.writeUInt16LE(ch * bits / 8, 12);
  fmt.writeUInt16LE(bits, 14);
  if (extensible) { fmt.writeUInt16LE(22, 16); fmt.writeUInt16LE(bits, 18); fmt.writeUInt16LE(float ? 3 : 1, 24); }
  const chunk = (id, body) => { const h = Buffer.alloc(8); h.write(id, 0, "ascii"); h.writeUInt32LE(body.length, 4); return Buffer.concat([h, body, body.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]); };
  const parts = [chunk("fmt ", fmt)];
  if (extraChunk) parts.push(chunk("LIST", Buffer.from("INFOISFT\x05\x00\x00\x00test\x00\x00")));
  parts.push(chunk("data", data));
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(12); head.write("RIFF", 0, "ascii"); head.writeUInt32LE(body.length + 4, 4); head.write("WAVE", 8, "ascii");
  return Buffer.concat([head, body]);
}

function ext80(n) {
  const b = Buffer.alloc(10);
  if (!n) return b;
  let exp = Math.floor(Math.log2(n));
  const mant = n / 2 ** exp;               // 1 <= mant < 2
  b.writeUInt16BE(exp + 16383, 0);
  const hi = Math.floor(mant * 2 ** 31), lo = Math.floor((mant * 2 ** 31 - hi) * 2 ** 32);
  b.writeUInt32BE(hi >>> 0, 2); b.writeUInt32BE(lo >>> 0, 6);
  return b;
}

function aiff(signal, { bits = 16, compression = null } = {}) {
  const ch = signal.channels.length, frames = signal.channels[0].length;
  const little = compression === "sowt", isFloat = compression === "fl32";
  const data = pcmBytes(signal, isFloat ? 32 : bits, isFloat, little);
  const comm = Buffer.concat([
    Buffer.from([ch >> 8, ch & 255]), (() => { const b = Buffer.alloc(4); b.writeUInt32BE(frames); return b; })(),
    Buffer.from([0, isFloat ? 32 : bits]), ext80(signal.sampleRate),
    compression ? Buffer.concat([Buffer.from(compression, "ascii"), Buffer.from([0, 0])]) : Buffer.alloc(0),
  ]);
  const ssnd = Buffer.concat([Buffer.alloc(8), data]);
  const chunk = (id, body) => { const h = Buffer.alloc(8); h.write(id, 0, "ascii"); h.writeUInt32BE(body.length, 4); return Buffer.concat([h, body, body.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]); };
  const body = Buffer.concat([chunk("COMM", comm), chunk("SSND", ssnd)]);
  const head = Buffer.alloc(12); head.write("FORM", 0, "ascii"); head.writeUInt32BE(body.length + 4, 4); head.write(compression ? "AIFC" : "AIFF", 8, "ascii");
  return Buffer.concat([head, body]);
}

const TAU = 2 * Math.PI;
const signals = {
  silence: (seconds = 2, channels = 1) => render({ seconds, channels, gen: () => 0 }),
  sine: (freq, seconds = 2, amp = 0.5, channels = 1) => render({ seconds, channels, gen: (t) => amp * Math.sin(TAU * freq * t) }),
  // Kick: 50 ms pitched-down thump every 0.5 s.
  kick: (seconds = 8) => render({ seconds, gen: (t) => { const p = t % 0.5; return p < 0.15 ? 0.9 * Math.exp(-p * 30) * Math.sin(TAU * (50 + 80 * Math.exp(-p * 40)) * p) : 0; } }),
  // Closed hi-hat: 20 ms noise bursts every 1/8 s.
  hihat: (seconds = 8) => { const r = rng(7); let prev = 0; return render({ seconds, gen: (t) => { const p = t % 0.125; const n = r(); const hp = n - prev; prev = n; return p < 0.03 ? 0.4 * Math.exp(-p * 150) * hp : 0; } }); },
  // Sub bass: continuous 45 Hz.
  sub: (seconds = 8) => render({ seconds, gen: (t) => 0.6 * Math.sin(TAU * 45 * t) }),
  // Sustained harmonic tone (guitar / synth ambiguity): 330 Hz with harmonics, notes every second.
  harmonic: (seconds = 8) => render({ seconds, gen: (t) => { const p = t % 1; const env = Math.min(1, p * 50) * Math.exp(-p * 1.5); return 0.3 * env * (Math.sin(TAU * 330 * t) + 0.5 * Math.sin(TAU * 660 * t) + 0.25 * Math.sin(TAU * 990 * t)); } }),
  // Vocal-like: mono phrases with gaps, mid-range formant-ish tone with vibrato.
  vocal: (seconds = 12) => render({ seconds, gen: (t) => { const p = t % 3; if (p > 2) return 0; const f = 220 + 6 * Math.sin(TAU * 5 * t); return 0.35 * Math.min(1, p * 10) * (Math.sin(TAU * f * t) + 0.6 * Math.sin(TAU * 2 * f * t) + 0.3 * Math.sin(TAU * 3 * f * t)); } }),
  // Stereo instrumental: kick + sub + decorrelated pad, no gaps.
  instrumental: (seconds = 70) => { const rl = rng(3), rr = rng(11); return render({ seconds, channels: 2, gen: (t, c) => { const p = t % 0.5; const kick = p < 0.15 ? 0.5 * Math.exp(-p * 30) * Math.sin(TAU * 55 * p) : 0; const pad = 0.15 * Math.sin(TAU * (c ? 442 : 440) * t); const air = 0.03 * (c ? rr() : rl()); return kick + 0.25 * Math.sin(TAU * 50 * t) + pad + air; } }); },
  // Multi-instrument loop: kick + hat + bass + chord in one mono file.
  loop: (seconds = 8) => { const r = rng(5); return render({ seconds, gen: (t) => { const p = t % 0.5, q = t % 0.125; const kick = p < 0.12 ? 0.5 * Math.exp(-p * 30) * Math.sin(TAU * 55 * p) : 0; const hat = q < 0.02 ? 0.15 * r() : 0; return kick + hat + 0.2 * Math.sin(TAU * 82 * t) + 0.1 * Math.sin(TAU * 330 * t); } }); },
  riser: (seconds = 6) => { const r = rng(9); return render({ seconds, gen: (t) => 0.6 * (t / seconds) ** 2 * r() }); },
  clipped: (seconds = 2) => render({ seconds, gen: (t) => Math.max(-1, Math.min(1, 1.6 * Math.sin(TAU * 100 * t))) }),
  dualMono: (seconds = 15) => render({ seconds, channels: 2, gen: (t) => 0.4 * Math.sin(TAU * 200 * t) + 0.2 * Math.sin(TAU * 60 * t) }),
};

module.exports = { render, wav, aiff, signals, rng };
