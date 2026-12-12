/* MRKLL — resumable upload core (Phase 5.2 proof of concept).
 *
 * Shared by the browser (studio-upload-test.html) and the Node tests:
 *   - Md5: incremental MD5 (RFC 1321) for files of any size, to compare
 *     with the md5Checksum Google Drive computes after the upload;
 *   - uploadResumable: sends a file to a Google Drive resumable session in
 *     chunks (multiples of 256 KiB), and after any interruption asks the
 *     session how many bytes it really has (Range header) and continues
 *     from exactly there.
 *
 * It never sees an OAuth token: the session URL is created by the server
 * and only allows uploading this one file.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.MrkllUpload = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // ------------------------------------------------------------------ MD5
  var S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
  var K = new Int32Array(64);
  for (var i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
  var G = new Uint8Array(64);
  for (i = 0; i < 64; i++) G[i] = i < 16 ? i : i < 32 ? (5 * i + 1) & 15 : i < 48 ? (3 * i + 5) & 15 : (7 * i) & 15;

  function Md5() {
    this.h = new Int32Array([0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476]);
    this.buf = new Uint8Array(64);
    this.bufLen = 0;
    this.bytes = 0;
    this.x = new Int32Array(16);
  }

  Md5.prototype._block = function (src, off) {
    var x = this.x, h = this.h;
    for (var j = 0; j < 16; j++) {
      var p = off + j * 4;
      x[j] = src[p] | (src[p + 1] << 8) | (src[p + 2] << 16) | (src[p + 3] << 24);
    }
    var a = h[0], b = h[1], c = h[2], d = h[3], f, t, s;
    for (var k = 0; k < 64; k++) {
      if (k < 16) f = (b & c) | (~b & d);
      else if (k < 32) f = (d & b) | (~d & c);
      else if (k < 48) f = b ^ c ^ d;
      else f = c ^ (b | ~d);
      t = d; d = c; c = b;
      s = (a + f + K[k] + x[G[k]]) | 0;
      b = (b + ((s << S[k]) | (s >>> (32 - S[k])))) | 0;
      a = t;
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
  };

  // data: Uint8Array (or ArrayBuffer)
  Md5.prototype.update = function (data) {
    var src = data instanceof Uint8Array ? data : new Uint8Array(data);
    var n = src.length, pos = 0;
    this.bytes += n;
    if (this.bufLen) {
      var take = Math.min(64 - this.bufLen, n);
      this.buf.set(src.subarray(0, take), this.bufLen);
      this.bufLen += take;
      pos = take;
      if (this.bufLen < 64) return this;
      this._block(this.buf, 0);
      this.bufLen = 0;
    }
    for (; pos + 64 <= n; pos += 64) this._block(src, pos);
    if (pos < n) { this.buf.set(src.subarray(pos), 0); this.bufLen = n - pos; }
    return this;
  };

  Md5.prototype.hex = function () {
    var lo = (this.bytes % 0x20000000) * 8;           // low 32 bits of the bit length
    var hi = Math.floor(this.bytes / 0x20000000);     // high 32 bits
    var padLen = (this.bufLen < 56 ? 56 : 120) - this.bufLen;
    var pad = new Uint8Array(padLen + 8);
    pad[0] = 0x80;
    for (var q = 0; q < 4; q++) { pad[padLen + q] = (lo >>> (8 * q)) & 255; pad[padLen + 4 + q] = (hi >>> (8 * q)) & 255; }
    var saved = this.bytes;
    this.update(pad);
    this.bytes = saved;
    var out = "";
    for (var w = 0; w < 4; w++) {
      for (var y = 0; y < 4; y++) out += ((this.h[w] >>> (8 * y)) & 255).toString(16).padStart(2, "0");
    }
    return out;
  };

  // --------------------------------------------------------- resumable upload
  var QUANTUM = 256 * 1024;                 // Drive: chunks are multiples of 256 KiB
  var DEFAULT_CHUNK = 32 * QUANTUM;         // 8 MiB

  // "bytes=0-262143" → 262144 bytes stored; missing header → 0
  function storedBytes(rangeHeader) {
    var m = /^bytes=0-(\d+)$/.exec(String(rangeHeader || "").trim());
    return m ? Number(m[1]) + 1 : 0;
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /*
   * opts:
   *   url        session URL (from the server)
   *   size       file size in bytes (> 0)
   *   read(start, end) → Promise<body for [start, end)>
   *   send(method, url, headers, body, signal) → Promise<{ status, range, json }>
   *                status 0 = network failure / aborted
   *   offset()   optional fallback → Promise<number> when Range is not readable
   *   chunkBytes multiple of 256 KiB (default 8 MiB)
   *   onProgress({ offset, size, event })
   *   signal     AbortSignal-like { aborted } to stop (pause)
   * Resolves { status: "done", file } or { status: "paused", offset }.
   */
  function uploadResumable(opts) {
    var size = opts.size;
    var chunk = opts.chunkBytes || DEFAULT_CHUNK;
    if (!(size > 0)) return Promise.reject(new Error("Empty file"));
    if (chunk % QUANTUM !== 0) return Promise.reject(new Error("Chunk size must be a multiple of 256 KiB"));
    var progress = opts.onProgress || function () {};
    var retries = 0;

    function query() {
      return opts.send("PUT", opts.url, { "Content-Range": "bytes */" + size }, null, null).then(function (r) {
        if (r.status === 200 || r.status === 201) return { done: true, file: r.json };
        if (r.status === 308) {
          if (r.range !== undefined && r.range !== null) return { offset: storedBytes(r.range) };
          if (opts.offset) return opts.offset().then(function (o) { return { offset: o }; });
          return { offset: null };
        }
        if (r.status === 404 || r.status === 410) throw new Error("Upload session expired (" + r.status + ")");
        return { retry: true };
      });
    }

    function step(offset) {
      if (opts.signal && opts.signal.aborted) return Promise.resolve({ status: "paused", offset: offset });
      var end = Math.min(offset + chunk, size);
      return opts.read(offset, end).then(function (body) {
        var headers = { "Content-Range": "bytes " + offset + "-" + (end - 1) + "/" + size };
        return opts.send("PUT", opts.url, headers, body, opts.signal);
      }).then(function (r) {
        if (r.status === 200 || r.status === 201) {
          progress({ offset: size, size: size, event: "done" });
          return { status: "done", file: r.json };
        }
        if (r.status === 308) {
          retries = 0;
          var next = r.range !== undefined && r.range !== null ? Promise.resolve(storedBytes(r.range))
            : opts.offset ? opts.offset() : Promise.resolve(end);
          return next.then(function (o) {
            progress({ offset: o, size: size, event: o < end ? "partial" : "chunk" });
            return step(o);
          });
        }
        if (r.status === 404 || r.status === 410) throw new Error("Upload session expired (" + r.status + ")");
        // 0 (network / aborted), 5xx, 429: ask the session where it is, then continue
        if (opts.signal && opts.signal.aborted) return resume("paused");
        retries += 1;
        if (retries > 8) throw new Error("Too many failed attempts (last status " + r.status + ")");
        progress({ offset: offset, size: size, event: "retry" });
        return sleep(Math.min(30000, 500 * Math.pow(2, retries - 1))).then(function () { return resume(); });
      });
    }

    function resume(mode) {
      return query().then(function (q) {
        if (q.done) return { status: "done", file: q.file };
        if (q.retry || q.offset === null) {
          retries += 1;
          if (retries > 8) throw new Error("Cannot read the upload position");
          return sleep(1000).then(function () { return resume(mode); });
        }
        progress({ offset: q.offset, size: size, event: "resumed" });
        if (mode === "paused") return { status: "paused", offset: q.offset };
        return step(q.offset);
      });
    }

    return opts.resume ? resume() : step(0);
  }

  return { Md5: Md5, uploadResumable: uploadResumable, storedBytes: storedBytes, QUANTUM: QUANTUM, DEFAULT_CHUNK: DEFAULT_CHUNK };
});
