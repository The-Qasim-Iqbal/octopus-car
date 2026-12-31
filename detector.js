// Blink detector and Octopus 16 packet parser. No page code here, so it can also be tested in Node.
// The detector is a line-by-line port of blink_counter.py (BlinkCounter and learn_weights).
(function (root) {
'use strict';
const FS = 250, NCH = 16, PKT = 51;
const SCALE = 1.2 / 4 / 8388607 * 1e6;            // raw count -> uV
const FULL_SCALE_UV = 8388607 * SCALE;

// 0.3-6 Hz band-pass, order 2, 250 Hz (scipy.signal.butter, sos form)
const SOS = [[0.004652199713037586, 0.009304399426075171, 0.004652199713037586, -1.8063901273557286, 0.8252666485122657],
             [1, -2, 1, -1.9894487300762318, 0.9895108154177457]];
const ZI = [[0.98116498014936, -0.808909840357817], [-0.9858171798623978, 0.9858171798623978]];

class BlinkBand {                                  // causal, per channel
  constructor() { this.z = null; }
  step(v, out) {
    if (!this.z) {
      this.z = new Float64Array(NCH * 4);
      for (let c = 0; c < NCH; c++) for (let s = 0; s < 2; s++) for (let k = 0; k < 2; k++) this.z[c * 4 + s * 2 + k] = ZI[s][k] * v[c];
    }
    const z = this.z;
    for (let c = 0; c < NCH; c++) {
      let x = v[c];
      for (let s = 0; s < 2; s++) {
        const q = SOS[s], o = c * 4 + s * 2, y = q[0] * x + z[o];
        z[o] = q[1] * x - q[3] * y + z[o + 1];
        z[o + 1] = q[2] * x - q[4] * y;
        x = y;
      }
      out[c] = x;
    }
    return out;
  }
}

// Frozen 2026-12-26 rules. single_min_frac is new: a lone blink must also peak above this share of the calibration blink.
const RULES = {hi_frac: 0.5, lo_frac: 0.25, gap_max_s: 0.9, min_gap_s: 0.15, max_blink_s: 0.7, refractory_s: 1.0, single_min_frac: 0};
const COMMANDS = {1: 'FORWARD', 2: 'RIGHT', 3: 'LEFT'};

class BlinkCounter {                               // feed it band-passed samples, one at a time
  constructor(profile, rules) {
    this.w = profile.weights; this.amp = profile.blink_amp; this.r = Object.assign({}, RULES, rules);
    this.n = 0; this.base = 0; this.lockUntil = 0; this.x = 0; this.reset();
  }
  reset() { this.inBlink = false; this.group = []; this.peaks = []; }
  step(y) {
    const p = this.r, hi = p.hi_frac * this.amp, lo = p.lo_frac * this.amp, i = this.n++;
    let v = 0; for (let c = 0; c < NCH; c++) v += y[c] * this.w[c];
    const x = this.x = v - this.base;
    let ev = null;
    if (!this.inBlink) {
      this.base += (v - this.base) / (2 * FS);
      if (x > hi) { this.inBlink = true; this.start = i; this.peak = x; this.peakN = i; }
    } else {
      if (x > this.peak) { this.peak = x; this.peakN = i; }
      if (x < lo) {
        this.inBlink = false;
        const dur = (i - this.start) / FS;
        if (dur <= p.max_blink_s && i >= this.lockUntil) {
          const last = this.group[this.group.length - 1];
          if (!(this.group.length && (this.peakN - last) / FS < p.min_gap_s)) {
            this.group.push(this.peakN); this.peaks.push(this.peak);
            ev = {type: 'blink', n: i, count: this.group.length, peak: this.peak / this.amp};
          }
        } else if (dur > p.max_blink_s) { this.group = []; this.peaks = []; }
      }
    }
    if (this.group.length && !this.inBlink && (i - this.group[this.group.length - 1]) / FS > p.gap_max_s) {
      const k = this.group.length, peak = Math.max(...this.peaks) / this.amp;
      this.group = []; this.peaks = [];
      if (k === 1 && peak < p.single_min_frac) return {type: 'soft', n: i, blinks: 1, peak};
      if (COMMANDS[k]) { this.lockUntil = i + Math.trunc(p.refractory_s * FS); return {type: 'command', command: COMMANDS[k], n: i, blinks: k, peak}; }
      return {type: 'rejected', n: i, blinks: k, peak};
    }
    return ev;
  }
}

// Fills lost readings. Mains hum is far bigger than a blink, so joining the ends with a straight line breaks the hum
// and leaves a false spike. 25 readings are exactly 6 cycles of 60 Hz, so the hum is continued from 25 readings ago
// and then tilted to meet the next real reading.
class GapFiller {
  constructor(out) { this.out = out; this.h = []; }
  push(v, ctr, gap) {
    const h = this.h, P = 25, k = h.length;
    if (gap && k >= P) {
      for (let i = 0; i <= gap; i++) h.push(h[h.length - P]);
      const e = h.pop().map((x, c) => v[c] - x);                      // where the continued hum misses the real reading
      for (let i = 1; i <= gap; i++) {
        const f = h[k + i - 1].map((x, c) => x + e[c] * i / (gap + 1));
        h[k + i - 1] = f; this.out(f, (ctr - gap - 1 + i + 512) & 255, true);
      }
    }
    h.push(v); if (h.length > 4 * P) h.splice(0, h.length - P);
    this.out(v, ctr, false);
  }
}

function median(a) { const s = Array.from(a).sort((x, y) => x - y), m = s.length >> 1; return !s.length ? NaN : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }

// Y: array of band-passed 16-channel samples. cues: sample index of each cued single blink. dead: channels to leave out.
function learnProfile(Y, cues, dead) {
  dead = dead || [];
  const win = 2 * FS, baseOf = (a, get) => { const b = []; for (let i = Math.max(0, a - 60); i < a; i++) b.push(get(Y[i])); return median(b); };
  const vecs = [];
  for (const a of cues) {
    const med = Array.from({length: NCH}, (_, c) => baseOf(a, y => y[c]));
    let best = -1, k = a;
    for (let i = a; i < Math.min(Y.length, a + win); i++) {
      let s = 0; for (let c = 0; c < NCH; c++) if (!dead.includes(c)) s += Math.abs(Y[i][c] - med[c]);
      if (s > best) { best = s; k = i; }
    }
    vecs.push(med.map((m, c) => dead.includes(c) ? 0 : Y[k][c] - m));
  }
  if (vecs.length < 3) throw new Error('Not enough blinks to learn from');
  let v = Array.from({length: NCH}, (_, c) => median(vecs.map(x => x[c])));
  const norm = Math.hypot(...v); if (!(norm > 0)) throw new Error('No blink signal found');
  v = v.map(x => x / norm);
  const dot = y => { let s = 0; for (let c = 0; c < NCH; c++) s += y[c] * v[c]; return s; };
  let amps = cues.map(a => {
    const b = baseOf(a, dot); let mx = -Infinity, mn = Infinity;
    for (let i = a; i < Math.min(Y.length, a + win); i++) { const s = dot(Y[i]) - b; if (s > mx) mx = s; if (s < mn) mn = s; }
    return Math.abs(mx) >= Math.abs(mn) ? mx : mn;
  });
  if (median(amps) < 0) { v = v.map(x => -x); amps = amps.map(x => -x); }
  const match = vecs.map(x => { const n = Math.hypot(...x); return n ? Math.abs(x.reduce((s, q, c) => s + q * v[c], 0)) / n : 0; });
  return {weights: v, blink_amp: median(amps), amps, match};
}

// Judges each cued blink: 'good', 'none' (nothing above the noise), 'moving' (signal not calm) or 'odd' (unlike the others).
function judgeCues(Y, cues, dead) {
  dead = dead || [];
  const q = cues.map(a => {
    const pre = Y.slice(Math.max(0, a - FS), a), med = Array.from({length: NCH}, (_, c) => median(pre.slice(-60).map(y => y[c])));
    const size = y => { let s = 0; for (let c = 0; c < NCH; c++) if (!dead.includes(c)) s += (y[c] - med[c]) ** 2; return Math.sqrt(s); };
    const noise = median(pre.map(size)); let best = 0, k = a;
    for (let i = a; i < Math.min(Y.length, a + 2 * FS); i++) { const s = size(Y[i]); if (s > best) { best = s; k = i; } }
    return {noise, size: best, u: med.map((m, c) => dead.includes(c) ? 0 : (Y[k][c] - m) / (best || 1))};
  });
  const st = q.map(x => x.noise > 150 ? 'moving' : x.size < 200 || x.size < 4 * x.noise ? 'none' : 'odd');
  const cos = (a, b) => { let s = 0; for (let c = 0; c < NCH; c++) s += a.u[c] * b.u[c]; return s; };
  let group = [];
  q.forEach((x, i) => { if (st[i] !== 'odd') return; const g = q.map((y, j) => j).filter(j => st[j] === 'odd' && cos(x, q[j]) > 0.7 && q[j].size < 4 * x.size && q[j].size > x.size / 4); if (g.length >= group.length) group = g; });
  if (group.length > 1 || cues.length === 1) group.forEach(j => st[j] = 'good');
  return {status: st, good: group.map(j => cues[j]), detail: q};
}

class PacketParser {                               // also handles packets split across notifications
  constructor(onSample) { this.on = onSample; this.reset(); }
  reset() { this.buf = new Uint8Array(0); this.last = -1; this.got = 0; this.lost = 0; this.bad = 0; }
  push(bytes) {
    let b = bytes;
    if (this.buf.length) { b = new Uint8Array(this.buf.length + bytes.length); b.set(this.buf); b.set(bytes, this.buf.length); }
    let i = 0, skipped = false;
    while (i + PKT <= b.length) {
      if (b[i] !== 0xA0 || b[i + PKT - 1] !== 0xC0) { i++; this.bad++; skipped = true; continue; }
      const ctr = b[i + 1], gap = this.last < 0 ? 0 : (ctr - this.last - 1 + 256) & 255;
      if (skipped && this.last >= 0 && gap > 60) { i++; this.bad++; continue; }      // chance match inside the data
      skipped = false;
      if (gap === 255) { i += PKT; continue; }                                        // the same packet twice
      const v = new Float64Array(NCH);
      for (let c = 0; c < NCH; c++) { const o = i + 2 + c * 3; let r = (b[o] << 16) | (b[o + 1] << 8) | b[o + 2]; if (r & 0x800000) r -= 0x1000000; v[c] = r * SCALE; }
      this.last = ctr; this.got++; this.lost += gap;
      this.on(v, ctr, gap);
      i += PKT;
    }
    this.buf = b.slice(i);
  }
}

const api = {FS, NCH, PKT, SCALE, FULL_SCALE_UV, RULES, COMMANDS, BlinkBand, BlinkCounter, learnProfile, judgeCues, GapFiller, PacketParser, median};
if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Octo = api;
})(typeof self !== 'undefined' ? self : this);
