// Rolling replay recorder for a camera phone (3apes.club/live).
// The phone records its own camera all the time with MediaRecorder (WebM), keeps only the last few minutes in memory,
// and on a Record press cuts any stretch of that out as a stand-alone WebM file, without re-encoding.
// How the cut works: Chrome writes WebM as a header (EBML + Segment + Info + Tracks) followed by Clusters, and every
// Cluster carries its own start time. This reads the clusters as they arrive, remembers which ones start on a video
// key frame, and a clip is the header + the clusters from the last key frame at or before the start, with each
// cluster's time shifted so the clip starts at 0. Nothing is decoded, so it costs the phone almost nothing.
// Needs a browser that records WebM (Chrome and Edge on Android and computers, Firefox, newer Safari).

const ID = { EBML: 0x1A45DFA3, SEGMENT: 0x18538067, CLUSTER: 0x1F43B675, TIMECODE: 0xE7, SIMPLEBLOCK: 0xA3, BLOCKGROUP: 0xA0,
  BLOCK: 0xA1, TRACKS: 0x1654AE6B, TRACKENTRY: 0xAE, TRACKNUMBER: 0xD7, TRACKTYPE: 0x83, INFO: 0x1549A966, SCALE: 0x2AD7B1 };
const CLUSTER_KIDS = new Set([ID.TIMECODE, ID.SIMPLEBLOCK, ID.BLOCKGROUP, 0xA7, 0xAB, 0x5854]);

export const rollType = () => {
  if (!window.MediaRecorder) return "";
  return ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8", "video/webm"]
    .find(t => { try { return MediaRecorder.isTypeSupported(t); } catch (e) { return false; } }) || "";
};

// EBML variable-length numbers. readId keeps the length marker (that is how IDs are written); readSize drops it.
function vlen(b) { for (let i = 0; i < 8; i++) if (b & (0x80 >> i)) return i + 1; return 0; }
function readId(a, p) {
  if (p >= a.length) return null; const n = vlen(a[p]); if (!n || n > 4 || p + n > a.length) return n > 4 || !n ? { bad: true } : null;
  let v = 0; for (let i = 0; i < n; i++) v = v * 256 + a[p + i]; return { v, n };
}
function readSize(a, p) {
  if (p >= a.length) return null; const n = vlen(a[p]); if (!n) return { bad: true }; if (p + n > a.length) return null;
  let v = a[p] & (0xFF >> n), ones = v === (0xFF >> n);
  for (let i = 1; i < n; i++) { v = v * 256 + a[p + i]; if (a[p + i] !== 0xFF) ones = false; }
  return { v: ones ? -1 : v, n };   // -1 = unknown size (live recordings)
}
const uint = (a, p, n) => { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + a[p + i]; return v; };
function cat(parts) { let n = 0; for (const x of parts) n += x.length; const o = new Uint8Array(n); let p = 0; for (const x of parts) { o.set(x, p); p += x.length; } return o; }

// Which track number is the video? Read from the Tracks element.
function videoTrack(a) {
  let p = 0, out = 1;
  while (p < a.length) {
    const id = readId(a, p); if (!id || id.bad) break; const sz = readSize(a, p + id.n); if (!sz || sz.bad || sz.v < 0) break;
    const s = p + id.n + sz.n;
    if (id.v === ID.TRACKENTRY) {
      let q = s, num = 0, type = 0;
      while (q < s + sz.v) { const i2 = readId(a, q); if (!i2 || i2.bad) break; const z2 = readSize(a, q + i2.n); if (!z2 || z2.bad) break; const d = q + i2.n + z2.n;
        if (i2.v === ID.TRACKNUMBER) num = uint(a, d, z2.v); if (i2.v === ID.TRACKTYPE) type = uint(a, d, z2.v); q = d + z2.v; }
      if (type === 1 && num) return num;
    }
    p = s + sz.v;
  }
  return out;
}

export class Roll {
  // keepMs: how much to keep (older clusters are dropped).
  constructor(stream, keepMs) {
    this.stream = stream; this.keepMs = keepMs; this.type = rollType();
    this.buf = new Uint8Array(0); this.head = []; this.headDone = false; this.vtrack = 1; this.scale = 1;
    this.clusters = []; this.cur = null; this.wall0 = 0; this.rec = null; this.bytes = 0; this.failed = "";
  }
  start() {
    if (!this.type) { this.failed = "This phone's browser can't record WebM."; return false; }
    const o = { mimeType: this.type, videoBitsPerSecond: 1500000, audioBitsPerSecond: 64000, videoKeyFrameIntervalDuration: 1000 };
    try { this.rec = new MediaRecorder(this.stream, o); } catch (e) { this.failed = "Couldn't start recording."; return false; }
    this.rec.onstart = () => { this.wall0 = Date.now(); };
    this.rec.ondataavailable = e => { if (e.data && e.data.size) e.data.arrayBuffer().then(b => this.feed(new Uint8Array(b))).catch(() => {}); };
    this.rec.onerror = () => { this.failed = "Recording stopped."; };
    this.wall0 = Date.now();
    this.rec.start(1000);
    return true;
  }
  stop() { try { if (this.rec && this.rec.state !== "inactive") this.rec.stop(); } catch (e) {} this.rec = null; this.clusters = []; this.cur = null; this.buf = new Uint8Array(0); }
  setKeep(ms) { this.keepMs = ms; }
  // Ask for what's been recorded so far (the last second) and wait for it to be read.
  flush() {
    return new Promise(res => {
      if (!this.rec || this.rec.state !== "recording") return res();
      const done = () => { this.rec && this.rec.removeEventListener("dataavailable", on); setTimeout(res, 50); };
      const on = () => done(); this.rec.addEventListener("dataavailable", on); try { this.rec.requestData(); } catch (e) { done(); }
      setTimeout(done, 1500);
    });
  }
  feed(chunk) {
    const a = this.buf.length ? cat([this.buf, chunk]) : chunk; let p = 0;
    for (;;) {
      const id = readId(a, p); if (!id) break; if (id.bad) { this.failed = "Unreadable recording."; p = a.length; break; }
      const sz = readSize(a, p + id.n); if (!sz) break; if (sz.bad) { this.failed = "Unreadable recording."; p = a.length; break; }
      const hl = id.n + sz.n;
      if (id.v === ID.SEGMENT || (sz.v < 0 && id.v !== ID.CLUSTER)) {   // step inside
        if (!this.headDone) this.head.push(a.slice(p, p + hl)); p += hl; continue;
      }
      if (id.v === ID.CLUSTER) {
        this.close(); this.headDone = true;
        this.cur = { parts: [a.slice(p, p + hl)], size: hl, tc: -1, tcAt: 0, tcLen: 0, key: null, end: 0 }; p += hl; continue;
      }
      if (sz.v < 0 || p + hl + sz.v > a.length) break;                  // wait for the rest of this element
      const el = a.slice(p, p + hl + sz.v);
      if (this.cur && CLUSTER_KIDS.has(id.v)) {
        const c = this.cur;
        if (id.v === ID.TIMECODE) { c.tc = uint(el, hl, sz.v) * this.scale; c.tcAt = c.size + hl; c.tcLen = sz.v; }
        else if (id.v === ID.SIMPLEBLOCK || id.v === ID.BLOCKGROUP) {
          let b = el, q = hl, simple = id.v === ID.SIMPLEBLOCK;
          if (!simple) { const i2 = readId(el, hl), z2 = i2 && !i2.bad && readSize(el, hl + i2.n); if (i2 && i2.v === ID.BLOCK && z2 && !z2.bad) q = hl + i2.n + z2.n; else q = -1; }
          if (q > 0) {
            const tn = readSize(b, q); const track = tn && !tn.bad ? tn.v : 0; const r = q + (tn ? tn.n : 1);
            const rel = ((b[r] << 8) | b[r + 1]) << 16 >> 16, flags = b[r + 2];
            if (c.tc >= 0) c.end = Math.max(c.end, c.tc + rel * this.scale);
            if (track === this.vtrack && c.key === null) c.key = simple ? !!(flags & 0x80) : false;
          }
        }
        c.parts.push(el); c.size += el.length;
      } else {
        this.close();
        if (!this.headDone) {
          this.head.push(el);
          if (id.v === ID.TRACKS) this.vtrack = videoTrack(el.subarray(hl));
          if (id.v === ID.INFO) { this.infoAt = this.head.length - 1; this.infoHl = hl; let q = hl; while (q < el.length) { const i2 = readId(el, q); if (!i2 || i2.bad) break; const z2 = readSize(el, q + i2.n); if (!z2 || z2.bad) break;
            if (i2.v === ID.SCALE) this.scale = uint(el, q + i2.n + z2.n, z2.v) / 1e6; q += i2.n + z2.n + z2.v; } }
        }
      }
      p += hl + sz.v;
    }
    this.buf = a.slice(p);
  }
  close() {
    const c = this.cur; this.cur = null; if (!c || c.tc < 0) return;
    c.bytes = cat(c.parts); c.parts = null; this.clusters.push(c); this.bytes += c.bytes.length;
    const last = c.end || c.tc;
    while (this.clusters.length > 2 && this.clusters[1].tc < last - this.keepMs) this.bytes -= this.clusters.shift().bytes.length;
  }
  // The oldest moment still held, as a wall clock time.
  heldFrom() { return this.clusters.length ? this.wall0 + this.clusters[0].tc : 0; }
  // Cut [from, to] (wall clock ms on this phone) into a WebM Blob. Returns null if nothing usable is held.
  cut(from, to) {
    const list = this.clusters.slice();
    if (this.cur && this.cur.tc >= 0) list.push(Object.assign({}, this.cur, { bytes: cat(this.cur.parts) }));
    if (!list.length || !this.head.length) return null;
    const f = from - this.wall0, t = to - this.wall0;
    let s = -1;
    for (let i = 0; i < list.length; i++) if (list[i].key && list[i].tc <= f) s = i;
    if (s < 0) s = list.findIndex(c => c.key && c.tc < t);
    if (s < 0) return null;
    const base = list[s].tc, out = [...this.head];
    let end = base;
    for (let i = s; i < list.length && list[i].tc < t; i++) {
      const c = list[i], b = c.bytes.slice(), v = Math.round((c.tc - base) / this.scale);
      for (let k = 0; k < c.tcLen; k++) b[c.tcAt + k] = Math.floor(v / Math.pow(256, c.tcLen - 1 - k)) & 0xFF;
      out.push(b); end = Math.max(end, c.end || c.tc);
    }
    // Live recordings carry no length, so players can't show one or scrub well: write Duration into the Info element.
    if (this.infoAt != null) {
      const old = this.head[this.infoAt], body = old.subarray(this.infoHl), dur = new Uint8Array(11);
      dur.set([0x44, 0x89, 0x88]); new DataView(dur.buffer).setFloat64(3, Math.max(1, (end - base) / this.scale));
      const n = body.length + dur.length, info = new Uint8Array(4 + 8 + n);
      info.set([0x15, 0x49, 0xA9, 0x66, 0x01]); for (let k = 0; k < 7; k++) info[5 + k] = Math.floor(n / Math.pow(256, 6 - k)) & 0xFF;
      info.set(body, 12); info.set(dur, 12 + body.length);
      out[this.infoAt] = info;
    }
    return { blob: new Blob(out, { type: "video/webm" }), start: this.wall0 + base, dur: Math.max(0, Math.min(end, t) - base) / 1000, end: this.wall0 + end };
  }
}
