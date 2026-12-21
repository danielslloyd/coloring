// Loss-driven fitting of a stroke graph to a raster line drawing.
//
// Model: nodes (shared end points) and strokes (cubic Béziers between two nodes, with a width).
// Objective, as separate weighted terms:
//   missed ink   wMiss  * sum of (target - coverage)^2 where coverage < target
//   extra ink    wExtra * sum of (coverage - target)^2 where coverage > target
//   per curve    lambda (the Simplicity slider) per cubic
//   per point    wPoint per node (end points and joins)
//   loose ends   wEnd   per node with one curve
//   length       wLen   per pixel of curve
//   bend         wBend  per radian a curve turns along its length
// Coverage is a soft rendering of the strokes (round caps, like SVG). An optional per-pixel
// weight `Wt` (from the color pipeline) makes some pixels matter more. The painted
// simplify/detail map scales the complexity terms (all of them, or only the per-curve cost).
// Continuous parameters are optimized with Adam (analytic gradients for the pixel terms,
// finite differences for length and bend); structural edits (prune, merge, join loose ends)
// are accepted only when they lower the whole objective.

import * as B from './bezier.js';
import { components, distanceTo } from './raster.js';
import { thin, traceSkeleton } from './skeleton.js';

const sigmoid = (x) => 1 / (1 + Math.exp(-x));
const BINS = 8;
const S_LO = 0.28; // final edge softness (about one pixel of antialiasing)
const GEO_N = 16;  // samples per curve for length and bend

/** Length and total turning (radians) of a cubic, from GEO_N samples. */
function curveGeom(c) {
  let len = 0, turn = 0, px = c[0], py = c[1], pdx = 0, pdy = 0, has = false;
  for (let j = 1; j <= GEO_N; j++) {
    const t = j / GEO_N, mt = 1 - t;
    const a = mt * mt * mt, b = 3 * t * mt * mt, d = 3 * t * t * mt, e = t * t * t;
    const x = a * c[0] + b * c[2] + d * c[4] + e * c[6], y = a * c[1] + b * c[3] + d * c[5] + e * c[7];
    const dx = x - px, dy = y - py, l = Math.hypot(dx, dy);
    len += l;
    if (l > 1e-6) {
      if (has) turn += Math.abs(Math.atan2(pdx * dy - pdy * dx, pdx * dx + pdy * dy));
      pdx = dx; pdy = dy; has = true;
    }
    px = x; py = y;
  }
  return { len, turn };
}

/** The objective's terms, in display order: [key, label, unit]. */
export const TERMS = [
  ['missed', 'Missed ink', 'px²'], ['extra', 'Extra ink', 'px²'], ['curves', 'Per curve', 'curves'],
  ['points', 'Per point', 'points'], ['ends', 'Loose ends', 'ends'], ['length', 'Length', 'px'], ['bend', 'Bend', 'rad'],
];

function makeBuf(n) {
  return {
    w: 0, ox: 0, oy: 0, cur: 0, nt: 0,
    score: new Float32Array(n), sid: new Int32Array(n), tt: new Float32Array(n),
    qx: new Float32Array(n), qy: new Float32Array(n), stamp: new Int32Array(n), touched: new Int32Array(n),
  };
}

export class Fitter {
  /**
   * @param {{T: Float32Array, ink: Uint8Array}} target
   * @param {number} W
   * @param {number} H
   * @param {object} opts
   */
  constructor(target, W, H, opts = {}) {
    this.W = W; this.H = H;
    this.setTarget(target);
    this.opts = Object.assign({
      lambda: 6,            // complexity cost per stroke, in pixel-error units
      wMiss: 1, wExtra: 1,  // pixel error weights, below and above the target
      wPoint: 0,            // cost per node
      wEnd: 0,              // cost per loose end (node with one curve)
      wLen: 0,              // cost per pixel of curve length
      wBend: 0,             // cost per radian of turning along a curve
      brushAll: true,       // the painted simplify/detail map scales every complexity term (else only per curve)
      widthMode: 'free',    // 'free' | 'one' | 'two'
      widths: null,         // fixed class widths, or null to optimize them
      minWidth: 0.8,
      initTol: 1.0,
    }, opts);
    this.buf = makeBuf(W * H);
    this.scratch = makeBuf(W * H);
    this.nodes = [];   // {x, y, m:Float64Array(2), v:Float64Array(2), n}
    this.strokes = []; // {a, b, c:[c1x,c1y,c2x,c2y], w, cls, m, v, n}
    this.classW = [];  // class widths for fixed-width modes
    this.step = 0;
    this.lastLoss = NaN;
  }

  /** What to trace: coverage T, its ink mask, and an optional per-pixel loss weight. */
  setTarget(target) {
    const { W, H } = this;
    this.T = target.T;
    this.ink = target.ink;
    this.Wt = target.Wt || null; // per-pixel loss weight, 1 when absent
    let s = 0;
    for (let i = 0; i < this.T.length; i++) s += (this.Wt ? this.Wt[i] : 1) * this.T[i] * this.T[i];
    this.sumT2 = s;
    // Distance inside ink to the background (stroke half-width estimate) and outside ink to the ink.
    const bg = new Uint8Array(W * H);
    for (let i = 0; i < bg.length; i++) bg[i] = this.ink[i] ? 0 : 1;
    this.dtIn = distanceTo(bg, W, H);
    this.dtOut = distanceTo(this.ink, W, H);
  }

  // ---------- model helpers ----------

  addNode(x, y) {
    this.nodes.push({ x, y, m: new Float64Array(2), v: new Float64Array(2), n: 0, alive: true });
    return this.nodes.length - 1;
  }

  addStroke(a, b, c, w, cls = 0, locked = false) {
    // locked strokes were drawn or placed by hand: the fitter never moves, merges or removes them.
    const st = { a, b, c: [c[2], c[3], c[4], c[5]], w, cls, locked, m: new Float64Array(5), v: new Float64Array(5), n: 0, alive: true };
    this.strokes.push(st);
    return st;
  }

  ctrl(st) {
    const A = this.nodes[st.a], Bn = this.nodes[st.b];
    return [A.x, A.y, st.c[0], st.c[1], st.c[2], st.c[3], Bn.x, Bn.y];
  }

  width(st) {
    return this.opts.widthMode === 'free' || st.locked ? st.w : this.classW[st.cls];
  }

  degrees() {
    const deg = new Int32Array(this.nodes.length);
    for (const st of this.strokes) if (st.alive) { deg[st.a]++; deg[st.b]++; }
    return deg;
  }

  /** Remove dead strokes and nodes and reindex. */
  compact() {
    const deg = this.degrees();
    const map = new Int32Array(this.nodes.length).fill(-1);
    const nodes = [];
    this.nodes.forEach((n, i) => { if (deg[i] > 0) { map[i] = nodes.length; nodes.push(n); } });
    this.nodes = nodes;
    this.strokes = this.strokes.filter((s) => s.alive);
    for (const s of this.strokes) { s.a = map[s.a]; s.b = map[s.b]; }
  }

  // ---------- rendering ----------

  /**
   * Rasterize one stroke into buf (only pixels within its influence radius).
   * score = distance - w/2 (smaller = more covered); keeps the best stroke per pixel.
   */
  raster(buf, k, c, w, s, bh, samplesOut) {
    const R = w / 2 + 3 * s + 0.75;
    // Flatten adaptively: enough segments for ~0.05px chord error, and short enough that
    // each segment's bounding box stays close to its influence band.
    const L = Math.max(Math.hypot(c[0] - 2 * c[2] + c[4], c[1] - 2 * c[3] + c[5]),
                       Math.hypot(c[2] - 2 * c[4] + c[6], c[3] - 2 * c[5] + c[7]));
    const n = Math.max(2, Math.min(4000, Math.max(Math.ceil(Math.sqrt(L / 0.05)), Math.ceil(B.polyLength(c) / Math.max(6, 4 * R)))));
    const { xs, ys, ts } = B.sample(c, n);
    if (samplesOut) samplesOut.push(xs, ys, ts);
    const bw = buf.w, ox = buf.ox, oy = buf.oy;
    const { score, sid, tt, qx, qy, stamp, touched } = buf;
    const cur = buf.cur;
    const half = w / 2;
    for (let j = 0; j < n; j++) {
      const ax = xs[j], ay = ys[j], bx = xs[j + 1], by = ys[j + 1];
      const abx = bx - ax, aby = by - ay, L2 = abx * abx + aby * aby;
      let x0 = Math.floor(Math.min(ax, bx) - R - ox), x1 = Math.ceil(Math.max(ax, bx) + R - ox);
      let y0 = Math.floor(Math.min(ay, by) - R - oy), y1 = Math.ceil(Math.max(ay, by) + R - oy);
      if (x0 < 0) x0 = 0; if (y0 < 0) y0 = 0;
      if (x1 > bw - 1) x1 = bw - 1; if (y1 > bh - 1) y1 = bh - 1;
      const t0 = ts[j], dt = ts[j + 1] - t0;
      const R2 = R * R;
      for (let y = y0; y <= y1; y++) {
        const py = y + oy + 0.5;
        const row = y * bw;
        // Only visit the part of this row that can lie within R of the segment.
        let xa = x0, xb = x1;
        if (Math.abs(aby) > 1e-9) {
          let u0 = (py - R - ay) / aby, u1 = (py + R - ay) / aby;
          if (u0 > u1) { const tmp = u0; u0 = u1; u1 = tmp; }
          if (u0 < 0) u0 = 0; if (u1 > 1) u1 = 1;
          const xu0 = ax + u0 * abx, xu1 = ax + u1 * abx;
          const lo = Math.floor(Math.min(xu0, xu1) - R - ox), hi = Math.ceil(Math.max(xu0, xu1) + R - ox);
          if (lo > xa) xa = lo; if (hi < xb) xb = hi;
        }
        for (let x = xa; x <= xb; x++) {
          const px = x + ox + 0.5;
          let u = L2 > 0 ? ((px - ax) * abx + (py - ay) * aby) / L2 : 0;
          if (u < 0) u = 0; else if (u > 1) u = 1;
          const cx = ax + u * abx, cy = ay + u * aby;
          const dx = px - cx, dy = py - cy;
          const d2 = dx * dx + dy * dy;
          if (d2 > R2) continue;
          const d = Math.sqrt(d2);
          const val = d - half;
          const i = row + x;
          if (stamp[i] !== cur) {
            stamp[i] = cur; touched[buf.nt++] = i;
          } else if (val >= score[i]) continue;
          score[i] = val; sid[i] = k; tt[i] = t0 + u * dt; qx[i] = cx; qy[i] = cy;
        }
      }
    }
  }

  /** Render all strokes into the main buffer. Returns per-stroke samples. */
  renderAll(s) {
    const buf = this.buf;
    buf.cur++; buf.nt = 0; buf.w = this.W; buf.ox = 0; buf.oy = 0;
    const samples = [];
    for (let k = 0; k < this.strokes.length; k++) {
      const st = this.strokes[k];
      const out = [];
      this.raster(buf, k, this.ctrl(st), this.width(st), s, this.H, out);
      samples.push(out);
    }
    return samples;
  }

  /** Loss of the given strokes (plus extra candidate curves) over a bounding box. */
  localLoss(list, exclude, extra, box, s) {
    const buf = this.scratch;
    const [x0, y0, x1, y1] = box;
    buf.cur++; buf.nt = 0; buf.ox = x0; buf.oy = y0; buf.w = x1 - x0 + 1;
    const bh = y1 - y0 + 1;
    for (const k of list) {
      if (exclude.includes(k)) continue;
      const st = this.strokes[k];
      this.raster(buf, k, this.ctrl(st), this.width(st), s, bh, null);
    }
    if (extra) for (const e of extra) this.raster(buf, -1, e.c, e.w, s, bh, null);
    let L = 0;
    const W = this.W, T = this.T, Wt = this.Wt, wM = this.opts.wMiss, wE = this.opts.wExtra;
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < buf.w; x++) {
        const i = y * buf.w + x;
        const c = buf.stamp[i] === buf.cur ? sigmoid(-buf.score[i] / s) : 0;
        const j = (y + y0) * W + x + x0, t = T[j];
        L += (Wt ? Wt[j] : 1) * (c > t ? wE : wM) * (c - t) * (c - t);
      }
    }
    return L;
  }

  bbox(c, w, s) {
    const r = w / 2 + 3 * s + 1.5;
    const xs = [c[0], c[2], c[4], c[6]], ys = [c[1], c[3], c[5], c[7]];
    return [
      Math.max(0, Math.floor(Math.min(...xs) - r)), Math.max(0, Math.floor(Math.min(...ys) - r)),
      Math.min(this.W - 1, Math.ceil(Math.max(...xs) + r)), Math.min(this.H - 1, Math.ceil(Math.max(...ys) + r)),
    ];
  }

  overlapping(box, s) {
    const out = [];
    for (let k = 0; k < this.strokes.length; k++) {
      const st = this.strokes[k];
      if (!st.alive) continue;
      const b = this.bbox(this.ctrl(st), this.width(st), s);
      if (b[0] <= box[2] && b[2] >= box[0] && b[1] <= box[3] && b[3] >= box[1]) out.push(k);
    }
    return out;
  }

  // ---------- optimization ----------

  /** One Adam step on all continuous parameters. Returns the loss before the step. */
  iterate(s, lr) {
    const { W, T, buf } = this;
    const samples = this.renderAll(s);
    const nS = this.strokes.length, nN = this.nodes.length;
    const gs = new Float64Array(nS * 5), gn = new Float64Array(nN * 2);
    const gc = new Float64Array(Math.max(1, this.classW.length));
    const err = new Float64Array(nS), errBin = new Float64Array(nS * BINS);
    const wM = this.opts.wMiss, wE = this.opts.wExtra;
    let loss = wM * this.sumT2;
    const free = this.opts.widthMode === 'free';
    for (let p = 0; p < buf.nt; p++) {
      const i = buf.touched[p];
      const k = buf.sid[i];
      const st = this.strokes[k];
      const w = free || st.locked ? st.w : this.classW[st.cls];
      const px = (i % W) + 0.5, py = ((i / W) | 0) + 0.5;
      const dx = px - buf.qx[i], dy = py - buf.qy[i];
      const d = Math.sqrt(dx * dx + dy * dy);
      const c = sigmoid((w / 2 - d) / s);
      const t = T[i];
      const r = c - t, wt = (this.Wt ? this.Wt[i] : 1) * (r > 0 ? wE : wM);
      loss += wt * r * r - (this.Wt ? this.Wt[i] : 1) * wM * t * t;
      err[k] += wt * r * r;
      const tk = buf.tt[i];
      errBin[k * BINS + Math.min(BINS - 1, (tk * BINS) | 0)] += wt * r * r;
      const g = 2 * wt * r * c * (1 - c) / s;
      if (free) gs[k * 5 + 4] += 0.5 * g; else gc[st.cls] += 0.5 * g;
      if (d < 1e-4) continue;
      const gx = g * dx / d, gy = g * dy / d;
      const mt = 1 - tk;
      const b0 = mt * mt * mt, b1 = 3 * tk * mt * mt, b2 = 3 * tk * tk * mt, b3 = tk * tk * tk;
      gn[st.a * 2] += gx * b0; gn[st.a * 2 + 1] += gy * b0;
      gs[k * 5] += gx * b1; gs[k * 5 + 1] += gy * b1;
      gs[k * 5 + 2] += gx * b2; gs[k * 5 + 3] += gy * b2;
      gn[st.b * 2] += gx * b3; gn[st.b * 2 + 1] += gy * b3;
    }
    // Pull stroke samples that drifted off the ink back toward it.
    const beta = 0.3;
    const dtOut = this.dtOut, H = this.H;
    for (let k = 0; k < nS; k++) {
      const st = this.strokes[k];
      const [xs, ys, ts] = samples[k];
      for (let j = 0; j < xs.length; j++) {
        const x = Math.floor(xs[j]), y = Math.floor(ys[j]);
        if (x < 1 || y < 1 || x >= W - 1 || y >= H - 1) continue;
        const dO = dtOut[y * W + x];
        if (dO <= 0.5) continue;
        const ddx = (dtOut[y * W + x + 1] - dtOut[y * W + x - 1]) / 2;
        const ddy = (dtOut[(y + 1) * W + x] - dtOut[(y - 1) * W + x]) / 2;
        const gx = 2 * beta * dO * ddx, gy = 2 * beta * dO * ddy;
        const tk = ts[j], mt = 1 - tk;
        const b0 = mt * mt * mt, b1 = 3 * tk * mt * mt, b2 = 3 * tk * tk * mt, b3 = tk * tk * tk;
        gn[st.a * 2] += gx * b0; gn[st.a * 2 + 1] += gy * b0;
        gs[k * 5] += gx * b1; gs[k * 5 + 1] += gy * b1;
        gs[k * 5 + 2] += gx * b2; gs[k * 5 + 3] += gy * b2;
        gn[st.b * 2] += gx * b3; gn[st.b * 2 + 1] += gy * b3;
      }
    }
    // Length and bend: finite differences on each curve's eight coordinates.
    const { wLen, wBend } = this.opts;
    if (wLen > 0 || wBend > 0) {
      const h = 0.05;
      const pinnedN = new Uint8Array(nN);
      for (const st of this.strokes) if (st.locked) { pinnedN[st.a] = 1; pinnedN[st.b] = 1; }
      for (let k = 0; k < nS; k++) {
        const st = this.strokes[k];
        if (st.locked) continue;
        const c = this.ctrl(st);
        const m = this.opts.brushAll === false ? 1 : this.mapMult(c);
        const f = (cc) => { const g = curveGeom(cc); return m * (wLen * g.len + wBend * g.turn); };
        loss += f(c);
        for (let q = 0; q < 8; q++) {
          if ((q < 2 && pinnedN[st.a]) || (q >= 6 && pinnedN[st.b])) continue;
          const v = c[q];
          c[q] = v + h; const fp = f(c);
          c[q] = v - h; const fm = f(c);
          c[q] = v;
          const g = (fp - fm) / (2 * h);
          if (q < 2) gn[st.a * 2 + q] += g;
          else if (q < 6) gs[k * 5 + q - 2] += g;
          else gn[st.b * 2 + q - 6] += g;
        }
      }
    }
    // Mild regularizer on control-arm lengths keeps curves from looping or overshooting.
    const gamma = 0.001;
    for (let k = 0; k < nS; k++) {
      const st = this.strokes[k];
      const A = this.nodes[st.a], Bn = this.nodes[st.b];
      const [c1x, c1y, c2x, c2y] = st.c;
      const e1x = c1x - A.x, e1y = c1y - A.y, e2x = c2x - c1x, e2y = c2y - c1y, e3x = Bn.x - c2x, e3y = Bn.y - c2y;
      gn[st.a * 2] -= 2 * gamma * e1x; gn[st.a * 2 + 1] -= 2 * gamma * e1y;
      gs[k * 5] += 2 * gamma * (e1x - e2x); gs[k * 5 + 1] += 2 * gamma * (e1y - e2y);
      gs[k * 5 + 2] += 2 * gamma * (e2x - e3x); gs[k * 5 + 3] += 2 * gamma * (e2y - e3y);
      gn[st.b * 2] += 2 * gamma * e3x; gn[st.b * 2 + 1] += 2 * gamma * e3y;
    }
    // Adam updates.
    const b1 = 0.9, b2 = 0.999, eps = 1e-8;
    const upd = (obj, idx, g, rate) => {
      obj.m[idx] = b1 * obj.m[idx] + (1 - b1) * g;
      obj.v[idx] = b2 * obj.v[idx] + (1 - b2) * g * g;
      const mh = obj.m[idx] / (1 - Math.pow(b1, obj.n));
      const vh = obj.v[idx] / (1 - Math.pow(b2, obj.n));
      return rate * mh / (Math.sqrt(vh) + eps);
    };
    const pinned = new Uint8Array(nN);
    for (const st of this.strokes) if (st.locked) { pinned[st.a] = 1; pinned[st.b] = 1; }
    for (let i = 0; i < nN; i++) {
      if (pinned[i]) continue;
      const nd = this.nodes[i];
      nd.n++;
      nd.x -= upd(nd, 0, gn[i * 2], lr);
      nd.y -= upd(nd, 1, gn[i * 2 + 1], lr);
    }
    const maxW = Math.max(this.W, this.H) / 4;
    for (let k = 0; k < nS; k++) {
      const st = this.strokes[k];
      if (st.locked) continue;
      st.n++;
      for (let j = 0; j < 4; j++) st.c[j] -= upd(st, j, gs[k * 5 + j], lr);
      if (free) st.w = Math.min(maxW, Math.max(this.opts.minWidth, st.w - upd(st, 4, gs[k * 5 + 4], lr * 0.3)));
    }
    if (!free && !this.opts.widths) {
      this.classM ??= new Float64Array(2); this.classV ??= new Float64Array(2); this.classN = (this.classN || 0) + 1;
      const o = { m: this.classM, v: this.classV, n: this.classN };
      for (let c = 0; c < this.classW.length; c++) {
        this.classW[c] = Math.min(maxW, Math.max(this.opts.minWidth, this.classW[c] - upd(o, c, gc[c], lr * 0.1)));
      }
    }
    this.lastErr = err; this.lastErrBin = errBin;
    this.lastLoss = loss;
    this.step++;
    return loss;
  }

  // ---------- building from pixels ----------

  /** Estimated stroke width along a pixel chain from the inside distance transform. */
  chainWidth(pts) {
    const vals = [];
    for (const [x, y] of pts) {
      const i = Math.floor(y) * this.W + Math.floor(x);
      if (this.dtIn[i] > 0) vals.push(this.dtIn[i]);
    }
    if (!vals.length) return 1.5;
    vals.sort((a, b) => a - b);
    return Math.max(this.opts.minWidth, 2 * vals[vals.length >> 1] - 1);
  }

  /**
   * Skeletonize a mask, trace it, prune short spurs, and return chains
   * as {a, b, pts, w} over local node ids.
   */
  chainsFromMask(mask) {
    const { W, H } = this;
    const sk = thin(mask, W, H);
    const g = traceSkeleton(sk, W, H);
    let edges = g.edges.map((e) => ({ ...e, w: this.chainWidth(e.pts), alive: true }));
    const nodes = g.nodes;
    const len = (pts) => { let L = 0; for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); return L; };
    for (let pass = 0; pass < 3; pass++) {
      const deg = new Int32Array(nodes.length);
      for (const e of edges) if (e.alive) { deg[e.a]++; deg[e.b]++; }
      let changed = false;
      for (const e of edges) {
        if (!e.alive) continue;
        const spurA = deg[e.a] === 1 && deg[e.b] >= 3, spurB = deg[e.b] === 1 && deg[e.a] >= 3;
        if ((spurA || spurB) && len(e.pts) < 1.2 * e.w + 2) { e.alive = false; deg[e.a]--; deg[e.b]--; changed = true; }
      }
      // Join chains through nodes of degree 2.
      for (let n = 0; n < nodes.length; n++) {
        if (deg[n] !== 2) continue;
        const two = edges.filter((e) => e.alive && (e.a === n || e.b === n));
        if (two.length !== 2 || two[0] === two[1]) continue;
        let [e1, e2] = two;
        if (e1.a === n && e1.b === n) continue;
        const p1 = e1.b === n ? e1.pts : e1.pts.slice().reverse();
        const s1 = e1.b === n ? e1.a : e1.b;
        const p2 = e2.a === n ? e2.pts : e2.pts.slice().reverse();
        const s2 = e2.a === n ? e2.b : e2.a;
        const l1 = len(p1), l2 = len(p2);
        e1.pts = p1.concat(p2.slice(1)); e1.a = s1; e1.b = s2;
        e1.w = (e1.w * l1 + e2.w * l2) / Math.max(1e-6, l1 + l2);
        e2.alive = false; deg[n] = 0; changed = true;
      }
      edges = edges.filter((e) => e.alive);
      if (!changed) break;
    }
    // Drop isolated tiny bits.
    edges = edges.filter((e) => e.a !== e.b || len(e.pts) > 4);
    return { nodes, edges };
  }

  /** Fit chains with cubics and add them to the model. `snap` connects ends to existing geometry. */
  addChains({ nodes, edges }, snap) {
    const idMap = new Map();
    const touchedStrokes = new Set();
    const nodeFor = (local, w) => {
      if (idMap.has(local)) return idMap.get(local);
      const p = nodes[local];
      let id = -1;
      if (snap) id = this.snapPoint(p.x, p.y, w, touchedStrokes);
      if (id < 0) id = this.addNode(p.x, p.y);
      idMap.set(local, id);
      return id;
    };
    const added = [];
    for (const e of edges) {
      const pts = B.smoothChain(e.pts, 2);
      let cubics;
      if (e.a === e.b) {
        // Closed loop: split in half so no single cubic has to close on itself.
        const mid = pts.length >> 1;
        if (mid < 2) continue;
        cubics = [...B.fitPath(pts.slice(0, mid + 1), this.opts.initTol), ...B.fitPath(pts.slice(mid), this.opts.initTol)];
      } else {
        cubics = B.fitPath(pts, this.opts.initTol);
      }
      if (!cubics.length) continue;
      const a = nodeFor(e.a, e.w), b = nodeFor(e.b, e.w);
      let prev = a;
      for (let i = 0; i < cubics.length; i++) {
        const c = cubics[i];
        const next = i === cubics.length - 1 ? b : this.addNode(c[6], c[7]);
        // Keep shared node positions authoritative.
        const A = this.nodes[prev], Bn = this.nodes[next];
        const cc = c.slice();
        cc[2] += A.x - c[0]; cc[3] += A.y - c[1]; cc[4] += Bn.x - c[6]; cc[5] += Bn.y - c[7];
        added.push(this.addStroke(prev, next, cc, e.w));
        prev = next;
      }
    }
    return added;
  }

  /**
   * Find existing geometry near (x, y): a node within reach, or a stroke that can be split
   * there to make a T-junction. Returns a node id, or -1.
   */
  snapPoint(x, y, w, touchedStrokes) {
    const reach = Math.max(2, w + 1);
    let best = -1, bestD = reach;
    for (let i = 0; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      const d = Math.hypot(n.x - x, n.y - y);
      if (d < bestD) { bestD = d; best = i; }
    }
    if (best >= 0) return best;
    // Nearest stroke from the last full render.
    const buf = this.buf;
    const xi = Math.floor(x), yi = Math.floor(y);
    let bi = -1, bs = Infinity;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const xx = xi + dx, yy = yi + dy;
      if (xx < 0 || yy < 0 || xx >= this.W || yy >= this.H) continue;
      const i = yy * this.W + xx;
      if (buf.stamp[i] === buf.cur && buf.sid[i] >= 0 && buf.score[i] < bs) { bs = buf.score[i]; bi = i; }
    }
    if (bi < 0 || bs > reach) return -1;
    const k = buf.sid[bi];
    const st = this.strokes[k];
    if (!st || !st.alive || touchedStrokes.has(st)) return -1;
    const t = buf.tt[bi];
    if (t < 0.08) return st.a;
    if (t > 0.92) return st.b;
    touchedStrokes.add(st);
    return this.splitStroke(st, t).node;
  }

  splitStroke(st, t) {
    const [l, r] = B.split(this.ctrl(st), t);
    const node = this.addNode(l[6], l[7]);
    const oldB = st.b;
    st.c = [l[2], l[3], l[4], l[5]]; st.b = node;
    st.m.fill(0); st.v.fill(0); st.n = 0;
    const ns = this.addStroke(node, oldB, r, st.w, st.cls);
    return { node, stroke: ns };
  }

  /** Build the initial model from the target's ink. */
  initialize() {
    const chains = this.chainsFromMask(this.ink);
    this.addChains(chains, false);
    this.mergeCloseNodes(1.5);
    this.initWidthClasses();
  }

  initWidthClasses() {
    const mode = this.opts.widthMode;
    if (mode === 'free') return;
    const k = mode === 'one' ? 1 : 2;
    if (this.opts.widths && this.opts.widths.length >= k) {
      this.classW = this.opts.widths.slice(0, k);
    } else {
      const ws = this.strokes.map((s) => s.w).sort((a, b) => a - b);
      const q = (f) => ws.length ? ws[Math.min(ws.length - 1, Math.floor(f * ws.length))] : 2;
      this.classW = k === 1 ? [q(0.5)] : [q(0.25), Math.max(q(0.25) + 1, q(0.85))];
      if (k === 2) {
        for (let it = 0; it < 10; it++) {
          const sum = [0, 0], cnt = [0, 0];
          for (const w of ws) { const c = Math.abs(w - this.classW[0]) <= Math.abs(w - this.classW[1]) ? 0 : 1; sum[c] += w; cnt[c]++; }
          for (let c = 0; c < 2; c++) if (cnt[c]) this.classW[c] = sum[c] / cnt[c];
        }
      }
    }
    for (const st of this.strokes) st.cls = this.nearestClass(st.w);
  }

  nearestClass(w) {
    let best = 0;
    for (let c = 1; c < this.classW.length; c++) if (Math.abs(w - this.classW[c]) < Math.abs(w - this.classW[best])) best = c;
    return best;
  }

  mergeCloseNodes(dist) {
    const deg = this.degrees();
    const n = this.nodes.length;
    const map = new Int32Array(n).map((_, i) => i);
    // Never collapse the two ends of a real stroke into a loop.
    const longLinks = new Set();
    for (const st of this.strokes) if (st.alive && B.polyLength(this.ctrl(st)) > 2 * dist + 1) longLinks.add(Math.min(st.a, st.b) + ',' + Math.max(st.a, st.b));
    const linked = (i, j) => longLinks.has(Math.min(i, j) + ',' + Math.max(i, j));
    for (let i = 0; i < n; i++) {
      if (map[i] !== i || !deg[i]) continue;
      for (let j = i + 1; j < n; j++) {
        if (map[j] !== j || !deg[j]) continue;
        if (Math.hypot(this.nodes[i].x - this.nodes[j].x, this.nodes[i].y - this.nodes[j].y) < dist && !linked(i, j)) map[j] = i;
      }
    }
    for (const st of this.strokes) { st.a = map[st.a]; st.b = map[st.b]; }
    // Strokes that collapsed to a point are dropped.
    for (const st of this.strokes) if (st.a === st.b && B.polyLength(this.ctrl(st)) < 2) st.alive = false;
    this.compact();
  }

  // ---------- structural edits ----------

  /**
   * Join dangling end points to a nearby node (within about one line width), so lines that
   * visibly touch also touch in the model. This keeps regions closed for coloring later.
   */
  closeGaps(s = S_LO) {
    const joinedByCost = this.opts.wEnd > 0 ? this.joinLooseEnds(s) : 0;
    return joinedByCost + this.closeTouching();
  }

  /**
   * With a loose-end cost: move each loose end onto nearby geometry (a node, or a new
   * T-junction on a curve) when what it saves beats the pixel error it adds.
   */
  joinLooseEnds(s) {
    let deg = this.degrees();
    let joined = 0;
    const nEnds = this.nodes.length;
    for (let n = 0; n < nEnds; n++) {
      if (deg[n] !== 1) continue;
      const k = this.strokes.findIndex((st) => st.alive && (st.a === n || st.b === n));
      if (k < 0) continue;
      const st = this.strokes[k];
      if (st.locked) continue;
      const w = this.width(st), p = this.nodes[n];
      const other = st.a === n ? st.b : st.a;
      const reach = Math.max(w + 1, Math.min(6 * w + 4, w + this.opts.wEnd));
      // Candidate: the nearest node, or the nearest point on another curve.
      let best = null;
      for (let j = 0; j < this.nodes.length; j++) {
        if (j === n || j === other || !deg[j]) continue;
        const d = Math.hypot(this.nodes[j].x - p.x, this.nodes[j].y - p.y);
        if (d < reach && (!best || d < best.d)) best = { d, node: j, x: this.nodes[j].x, y: this.nodes[j].y };
      }
      const near = this.overlapping([p.x - reach, p.y - reach, p.x + reach, p.y + reach], s);
      for (const q of near) {
        if (q === k) continue;
        const sq = this.strokes[q];
        if (!sq.alive) continue;
        const { xs, ys, ts } = B.sample(this.ctrl(sq), 24);
        for (let j = 1; j < 24; j++) {
          const d = Math.hypot(xs[j] - p.x, ys[j] - p.y);
          if (d < reach && (!best || d < best.d - 0.5)) best = { d, stroke: q, t: ts[j], x: xs[j], y: ys[j] };
        }
      }
      if (!best) continue;
      // The moved curve: its end on the candidate, control arm shifted with it.
      const c0 = this.ctrl(st), c1 = c0.slice();
      const dx = best.x - p.x, dy = best.y - p.y;
      if (st.a === n) { c1[0] += dx; c1[1] += dy; c1[2] += dx; c1[3] += dy; } else { c1[6] += dx; c1[7] += dy; c1[4] += dx; c1[5] += dy; }
      const b0 = this.bbox(c0, w, s), b1 = this.bbox(c1, w, s);
      const box = [Math.min(b0[0], b1[0]), Math.min(b0[1], b1[1]), Math.max(b0[2], b1[2]), Math.max(b0[3], b1[3])];
      const list = this.overlapping(box, s);
      const before = this.localLoss(list, [], null, box, s);
      const after = this.localLoss(list, [k], [{ c: c1, w }], box, s);
      let saving = this.nodeCost(n, 1) + this.curveCost(c0) - this.curveCost(c1);
      if (best.node !== undefined) saving += this.nodeCost(best.node, deg[best.node]) - this.nodeCost(best.node, deg[best.node] + 1);
      else saving -= this.opts.lambda + this.opts.wPoint; // a split adds a curve and a point
      if (after - before >= saving) continue;
      let target = best.node;
      if (target === undefined) {
        const sq = this.strokes[best.stroke];
        if (sq.locked) continue;
        target = this.splitStroke(sq, best.t).node;
      }
      const T = this.nodes[target];
      const ddx = T.x - p.x, ddy = T.y - p.y;
      if (st.a === n) { st.c[0] += ddx; st.c[1] += ddy; st.a = target; } else { st.c[2] += ddx; st.c[3] += ddy; st.b = target; }
      st.m.fill(0); st.v.fill(0); st.n = 0;
      joined++;
      deg = this.degrees(); // a split may have added a node
    }
    if (joined) this.compact();
    return joined;
  }

  /** Join dangling end points that visibly touch another node (within about a line width). */
  closeTouching() {
    const deg = this.degrees();
    const map = new Int32Array(this.nodes.length).map((_, i) => i);
    const strokeOf = new Map();
    for (const st of this.strokes) { if (deg[st.a] === 1) strokeOf.set(st.a, st); if (deg[st.b] === 1) strokeOf.set(st.b, st); }
    let joined = 0;
    for (const [n, st] of strokeOf) {
      if (map[n] !== n) continue;
      const other = st.a === n ? st.b : st.a;
      const reach = this.width(st) + 1;
      const p = this.nodes[n];
      let best = -1, bestD = reach;
      for (let j = 0; j < this.nodes.length; j++) {
        if (j === n || j === other || !deg[j] || map[j] !== j) continue;
        const d = Math.hypot(this.nodes[j].x - p.x, this.nodes[j].y - p.y);
        if (d < bestD) { bestD = d; best = j; }
      }
      if (best >= 0) { map[n] = best; joined++; }
    }
    if (!joined) return 0;
    for (const st of this.strokes) {
      // Move the stroke's end onto the node it joins, shifting its control point with it.
      for (const end of ['a', 'b']) {
        const from = st[end], to = map[from];
        if (to === from) continue;
        const dx = this.nodes[to].x - this.nodes[from].x, dy = this.nodes[to].y - this.nodes[from].y;
        if (end === 'a') { st.c[0] += dx; st.c[1] += dy; } else { st.c[2] += dx; st.c[3] += dy; }
        st[end] = to;
      }
    }
    this.compact();
    return joined;
  }

  /** The painted simplicity map (simplify > 1, detail < 1) averaged along a curve; 1 without one. */
  mapMult(c) {
    const map = this.opts.lambdaMap;
    if (!map) return 1;
    let sum = 0;
    for (const t of [0.1, 0.3, 0.5, 0.7, 0.9]) {
      const [x, y] = B.point(c, t);
      const xi = Math.min(this.W - 1, Math.max(0, Math.floor(x))), yi = Math.min(this.H - 1, Math.max(0, Math.floor(y)));
      sum += map[yi * this.W + xi];
    }
    return sum / 5;
  }

  /** Per-curve cost alone (Simplicity times the painted map), for heuristics. */
  lamAt(st) { return this.opts.lambda * this.mapMult(this.ctrl(st)); }

  /** Complexity cost of one curve (control points c): per curve, length and bend. */
  curveCost(c) {
    const o = this.opts, m = this.mapMult(c);
    let cost = o.lambda * m;
    if (o.wLen > 0 || o.wBend > 0) {
      const g = curveGeom(c);
      cost += (o.brushAll === false ? 1 : m) * (o.wLen * g.len + o.wBend * g.turn);
    }
    return cost;
  }

  /** Cost of node n when it has `deg` curves: per point, plus loose end at degree 1. */
  nodeCost(n, deg) {
    if (deg <= 0) return 0;
    const o = this.opts;
    const base = o.wPoint + (deg === 1 ? o.wEnd : 0);
    if (!base) return 0;
    let m = 1;
    if (o.lambdaMap && o.brushAll !== false) {
      const nd = this.nodes[n];
      const xi = Math.min(this.W - 1, Math.max(0, Math.floor(nd.x))), yi = Math.min(this.H - 1, Math.max(0, Math.floor(nd.y)));
      m = o.lambdaMap[yi * this.W + xi];
    }
    return base * m;
  }

  /** What removing stroke st saves: its own cost, plus the node costs that change. */
  removalSaving(st, deg) {
    let save = this.curveCost(this.ctrl(st));
    if (st.a === st.b) save += this.nodeCost(st.a, deg[st.a]) - this.nodeCost(st.a, deg[st.a] - 2);
    else for (const n of [st.a, st.b]) save += this.nodeCost(n, deg[n]) - this.nodeCost(n, deg[n] - 1);
    return save;
  }

  /** Remove strokes whose removal raises the pixel error by less than they cost. */
  prune(s) {
    let removed = 0;
    const deg = this.degrees();
    const order = this.strokes.map((_, k) => k).sort((a, b) => (this.lastErr?.[b] ?? 0) - (this.lastErr?.[a] ?? 0));
    for (const k of order) {
      const st = this.strokes[k];
      if (!st.alive || st.locked) continue;
      const box = this.bbox(this.ctrl(st), this.width(st), s);
      const list = this.overlapping(box, s);
      const before = this.localLoss(list, [], null, box, s);
      const after = this.localLoss(list, [k], null, box, s);
      if (after - before < this.removalSaving(st, deg)) {
        st.alive = false; removed++;
        deg[st.a]--; deg[st.b]--;
      }
    }
    if (removed) this.compact();
    return removed;
  }

  /** Merge pairs of strokes meeting at a degree-2 node into one cubic when it pays off. */
  merge(s) {
    let merged = 0;
    const incident = () => {
      const inc = this.nodes.map(() => []);
      this.strokes.forEach((st, k) => { if (st.alive) { inc[st.a].push(k); if (st.b !== st.a) inc[st.b].push(k); } });
      return inc;
    };
    const inc = incident();
    const busy = new Set();
    for (let n = 0; n < this.nodes.length; n++) {
      if (inc[n].length !== 2) continue;
      const [k1, k2] = inc[n];
      if (busy.has(k1) || busy.has(k2)) continue;
      const s1 = this.strokes[k1], s2 = this.strokes[k2];
      if (!s1.alive || !s2.alive || s1.locked || s2.locked) continue;
      if (this.opts.widthMode !== 'free' && s1.cls !== s2.cls) continue;
      let c1 = this.ctrl(s1), c2 = this.ctrl(s2);
      const rev = (c) => [c[6], c[7], c[4], c[5], c[2], c[3], c[0], c[1]];
      const startA = s1.b === n ? s1.a : s1.b;
      if (s1.b !== n) c1 = rev(c1);
      const endB = s2.a === n ? s2.b : s2.a;
      if (s2.a !== n) c2 = rev(c2);
      if (startA === endB) continue; // would close a loop with one cubic
      // Keep real corners as nodes: skip if the curves meet at a sharp angle.
      {
        const tin = [c1[6] - c1[4], c1[7] - c1[5]], tout = [c2[2] - c2[0], c2[3] - c2[1]];
        const li = Math.hypot(...tin), lo = Math.hypot(...tout);
        if (li > 1e-6 && lo > 1e-6 && (tin[0] * tout[0] + tin[1] * tout[1]) / (li * lo) < Math.cos(Math.PI * 40 / 180)) continue;
      }
      const n1 = Math.max(4, Math.ceil(B.polyLength(c1))), n2 = Math.max(4, Math.ceil(B.polyLength(c2)));
      const p1 = B.sample(c1, n1), p2 = B.sample(c2, n2);
      const pts = [];
      for (let j = 0; j <= n1; j++) pts.push([p1.xs[j], p1.ys[j]]);
      for (let j = 1; j <= n2; j++) pts.push([p2.xs[j], p2.ys[j]]);
      const tan = (x, y) => { const l = Math.hypot(x, y); return l > 1e-6 ? [x / l, y / l] : null; };
      const t1 = tan(c1[2] - c1[0], c1[3] - c1[1]) || tan(c1[4] - c1[0], c1[5] - c1[1]) || B.endTangents(pts)[0];
      const t2 = tan(c2[4] - c2[6], c2[5] - c2[7]) || tan(c2[2] - c2[6], c2[3] - c2[7]) || B.endTangents(pts)[1];
      const fit = B.fitCubic(pts, t1, t2);
      const L1 = B.polyLength(c1), L2 = B.polyLength(c2);
      const w = (s1.w * L1 + s2.w * L2) / Math.max(1e-6, L1 + L2);
      const cand = { c: fit.c, w: this.opts.widthMode === 'free' ? w : this.classW[s1.cls] };
      const b1 = this.bbox(c1, this.width(s1), s), b2 = this.bbox(c2, this.width(s2), s), b3 = this.bbox(fit.c, cand.w, s);
      const box = [Math.min(b1[0], b2[0], b3[0]), Math.min(b1[1], b2[1], b3[1]), Math.max(b1[2], b2[2], b3[2]), Math.max(b1[3], b2[3], b3[3])];
      const list = this.overlapping(box, s);
      const before = this.localLoss(list, [], null, box, s);
      const after = this.localLoss(list, [k1, k2], [cand], box, s);
      // Saves a curve and the joining point; length and bend change with the shape.
      const saving = this.curveCost(c1) + this.curveCost(c2) - this.curveCost(fit.c) + this.nodeCost(n, 2);
      if (after - before < saving) {
        s1.a = startA; s1.b = endB; s1.c = [fit.c[2], fit.c[3], fit.c[4], fit.c[5]];
        s1.w = w; s1.m.fill(0); s1.v.fill(0); s1.n = 0;
        s2.alive = false;
        busy.add(k1); busy.add(k2);
        merged++;
      }
    }
    if (merged) this.compact();
    return merged;
  }

  /** Split strokes that carry a lot of error so the optimizer gets more freedom there. */
  splitBad(s) {
    if (!this.lastErr) return 0;
    const cands = [];
    this.strokes.forEach((st, k) => {
      if (k >= this.lastErr.length) return;
      // Split only where error is well above what an exact fit leaves at this softness.
      const len = B.polyLength(this.ctrl(st));
      const lam = this.lamAt(st);
      if (!st.locked && len > 8 && this.lastErr[k] > 3 * lam + 4 && this.lastErr[k] / len > 0.6 * s * s + 0.15) cands.push(k);
    });
    cands.sort((a, b) => this.lastErr[b] - this.lastErr[a]);
    const limit = Math.max(4, Math.ceil(this.strokes.length * 0.2));
    let n = 0;
    for (const k of cands.slice(0, limit)) {
      let bi = 0;
      for (let b = 1; b < BINS; b++) if (this.lastErrBin[k * BINS + b] > this.lastErrBin[k * BINS + bi]) bi = b;
      const t = Math.min(0.8, Math.max(0.2, (bi + 0.5) / BINS));
      this.splitStroke(this.strokes[k], t);
      n++;
    }
    return n;
  }

  /** Add strokes for ink that nothing covers yet. */
  addMissing(s) {
    const { W, H, buf, T } = this;
    this.renderAll(s);
    const miss = new Uint8Array(W * H);
    let any = 0;
    for (let i = 0; i < miss.length; i++) {
      if (T[i] < 0.5) continue;
      if (buf.stamp[i] === buf.cur && buf.score[i] < 1.0) continue;
      if (this.opts.suppressMap && this.opts.suppressMap[i]) continue; // erased by hand: don't bring it back
      miss[i] = 1; any++;
    }
    if (!any) return 0;
    const cc = components(miss, W, H);
    const minArea = Math.max(6, this.opts.lambda);
    let kept = 0;
    for (let i = 0; i < miss.length; i++) {
      if (!miss[i]) continue;
      if (cc.sizes[cc.labels[i]] < minArea) miss[i] = 0; else kept++;
    }
    if (!kept) return 0;
    const chains = this.chainsFromMask(miss);
    if (!chains.edges.length) return 0;
    const added = this.addChains(chains, true);
    if (this.opts.widthMode !== 'free') for (const st of added) st.cls = this.nearestClass(st.w);
    return added.length;
  }

  /** In fixed-width modes, move each stroke to the width class that fits it best. */
  reassignClasses(s) {
    if (this.opts.widthMode !== 'two') return 0;
    let changed = 0;
    for (let k = 0; k < this.strokes.length; k++) {
      const st = this.strokes[k];
      const box = this.bbox(this.ctrl(st), Math.max(...this.classW), s);
      const list = this.overlapping(box, s);
      const cur = st.cls;
      let best = cur, bestL = this.localLoss(list, [], null, box, s);
      for (let c = 0; c < this.classW.length; c++) {
        if (c === cur) continue;
        st.cls = c;
        const L = this.localLoss(list, [], null, box, s);
        if (L < bestL) { bestL = L; best = c; }
      }
      st.cls = best;
      if (best !== cur) changed++;
    }
    return changed;
  }

  // ---------- reporting ----------

  /** The complexity terms: {curves, points, ends, length, bend}, each {amount, cost}. */
  complexityTerms() {
    const o = this.opts, deg = this.degrees();
    const t = { curves: { amount: 0, cost: 0 }, points: { amount: 0, cost: 0 }, ends: { amount: 0, cost: 0 }, length: { amount: 0, cost: 0 }, bend: { amount: 0, cost: 0 } };
    for (const st of this.strokes) {
      if (!st.alive) continue;
      const c = this.ctrl(st), m = this.mapMult(c), ma = o.brushAll === false ? 1 : m, g = curveGeom(c);
      t.curves.amount++; t.curves.cost += o.lambda * m;
      t.length.amount += g.len; t.length.cost += ma * o.wLen * g.len;
      t.bend.amount += g.turn; t.bend.cost += ma * o.wBend * g.turn;
    }
    for (let n = 0; n < this.nodes.length; n++) {
      if (!deg[n]) continue;
      t.points.amount++;
      if (deg[n] === 1) t.ends.amount++;
      const full = this.nodeCost(n, deg[n]);
      const endPart = deg[n] === 1 && o.wPoint + o.wEnd > 0 ? full * o.wEnd / (o.wPoint + o.wEnd) : 0;
      t.points.cost += full - endPart; t.ends.cost += endPart;
    }
    return t;
  }

  /**
   * What each curve is worth: the pixel error its removal would add, minus what removing it
   * saves. Negative means it costs more than it earns (prune would take it at this softness).
   */
  strokeValues(s = S_LO) {
    const deg = this.degrees();
    return Float32Array.from(this.strokes, (st, k) => {
      const box = this.bbox(this.ctrl(st), this.width(st), s);
      const list = this.overlapping(box, s);
      return this.localLoss(list, [k], null, box, s) - this.localLoss(list, [], null, box, s) - this.removalSaving(st, deg);
    });
  }

  /** IoU between soft target and rendering, plus an RGBA error map. */
  evaluate(s = 0.28) {
    const { W, H, T, buf } = this;
    this.renderAll(s);
    const img = new Uint8ClampedArray(W * H * 4), missImg = new Uint8ClampedArray(W * H * 4), extraImg = new Uint8ClampedArray(W * H * 4);
    const { wMiss, wExtra } = this.opts;
    let inter = 0, uni = 0, loss = 0, missA = 0, missC = 0, extraA = 0, extraC = 0;
    for (let i = 0; i < W * H; i++) {
      let c = 0;
      if (buf.stamp[i] === buf.cur) c = sigmoid(-buf.score[i] / s);
      const t = T[i];
      const wt = this.Wt ? this.Wt[i] : 1, e2 = (c - t) * (c - t);
      inter += Math.min(c, t); uni += Math.max(c, t);
      if (c > t) { extraA += e2; extraC += wt * wExtra * e2; } else { missA += e2; missC += wt * wMiss * e2; }
      const match = Math.min(c, t), miss = Math.max(0, t - c), extra = Math.max(0, c - t);
      const j = i * 4;
      img[j] = 255 - 170 * match - 30 * miss - 230 * extra;
      img[j + 1] = 255 - 170 * match - 220 * miss - 130 * extra;
      img[j + 2] = 255 - 170 * match - 220 * miss - 20 * extra;
      img[j + 3] = 255;
      // Each side alone, weighted like the loss, so faint but heavily weighted pixels show.
      const wm = Math.min(1, wt * wMiss * miss), we = Math.min(1, wt * wExtra * extra);
      missImg[j] = 255 - 30 * wm - 60 * match; missImg[j + 1] = 255 - 220 * wm - 60 * match; missImg[j + 2] = 255 - 220 * wm - 60 * match; missImg[j + 3] = 255;
      extraImg[j] = 255 - 230 * we - 60 * match; extraImg[j + 1] = 255 - 130 * we - 60 * match; extraImg[j + 2] = 255 - 20 * we - 60 * match; extraImg[j + 3] = 255;
    }
    loss = missC + extraC;
    const terms = { missed: { amount: missA, cost: missC }, extra: { amount: extraA, cost: extraC }, ...this.complexityTerms() };
    return { iou: uni > 0 ? inter / uni : 1, loss, errorMap: img, missMap: missImg, extraMap: extraImg, terms };
  }

  /** Replace the model with a snapshot (from snapshot() or an SVG import). */
  restore(snap) {
    this.nodes = [];
    this.strokes = [];
    for (const [x, y] of snap.nodes) this.addNode(x, y);
    for (const st of snap.strokes) {
      const A = snap.nodes[st.a], Bn = snap.nodes[st.b];
      this.addStroke(st.a, st.b, [A[0], A[1], st.c[0], st.c[1], st.c[2], st.c[3], Bn[0], Bn[1]], st.w, st.cls || 0, !!st.locked);
    }
    this.classW = [];
    if (this.opts.widthMode !== 'free') {
      if (snap.widthMode === this.opts.widthMode && snap.classW?.length && !this.opts.widths) this.classW = snap.classW.slice();
      else this.initWidthClasses();
    }
    this.classM = this.classV = null; this.classN = 0;
    this.lastErr = null;
  }

  /** Plain serializable snapshot of the model. */
  snapshot() {
    return {
      nodes: this.nodes.map((n) => [n.x, n.y]),
      strokes: this.strokes.filter((s) => s.alive).map((s) => ({ a: s.a, b: s.b, c: s.c.slice(), w: s.locked ? s.w : this.width(s), cls: s.cls, ...(s.locked ? { locked: true } : {}) })),
      widthMode: this.opts.widthMode,
      classW: this.classW.slice(),
    };
  }
}

/** Run up to `iters` Adam steps with a decaying rate; stop early once the loss plateaus. */
function optimize(f, s, iters, lr0) {
  let ref = Infinity;
  for (let i = 0; i < iters; i++) {
    const loss = f.iterate(s, lr0 * (1 - 0.6 * i / iters));
    if (i % 10 === 9) {
      if (ref - loss < 1e-3 * ref) break;
      ref = loss;
    }
  }
}

/**
 * Full pipeline. `onProgress(info)` is called after each round.
 * effort: 'quick' | 'normal' | 'thorough'.
 */
export function fitDrawing(target, W, H, opts = {}, onProgress = () => {}) {
  const effort = { quick: [4, 40, 40], normal: [7, 60, 80], thorough: [10, 90, 150] }[opts.effort || 'normal'];
  const [rounds, iters, polish] = effort;
  const f = new Fitter(target, W, H, opts);
  f.initialize();
  const sHi = 1.2, sLo = S_LO;
  f.renderAll(sHi);
  onProgress({ stage: 'init', round: 0, rounds, model: f.snapshot() });
  for (let r = 0; r < rounds; r++) {
    const s = sHi + (sLo - sHi) * (r / Math.max(1, rounds - 1));
    optimize(f, s, iters, 0.35);
    const ops = {
      added: f.addMissing(s),
      split: f.splitBad(s),
    };
    optimize(f, s, Math.ceil(iters / 3), 0.2);
    ops.merged = f.merge(s);
    ops.pruned = f.prune(s);
    ops.reclassed = f.reassignClasses(s);
    f.mergeCloseNodes(1.0);
    ops.joined = f.closeGaps(s);
    onProgress({ stage: 'round', round: r + 1, rounds, loss: f.lastLoss, strokes: f.strokes.length, ops, model: f.snapshot() });
  }
  optimize(f, sLo, polish, 0.15);
  f.merge(sLo);
  f.prune(sLo);
  optimize(f, sLo, 30, 0.05);
  return finish(f);
}

function finish(f) {
  const ev = f.evaluate(S_LO);
  return { fitter: f, model: f.snapshot(), ...ev, strokeValue: f.strokeValues(S_LO), strokes: f.strokes.length, nodes: f.nodes.length };
}

/**
 * Re-fit an existing model at the fitter's current settings (simplicity, width mode),
 * starting from `snap`. Works at full sharpness, so it is much faster than a fresh fit.
 * Rounds repeat until the structure stops changing.
 */
export function refit(f, snap, onProgress = () => {}, maxRounds = 6) {
  f.restore(snap);
  const s = S_LO;
  optimize(f, s, 30, 0.1);
  for (let r = 0; r < maxRounds; r++) {
    const ops = { added: f.addMissing(s), split: f.splitBad(s) };
    optimize(f, s, 25, 0.15);
    ops.merged = f.merge(s);
    ops.pruned = f.prune(s);
    ops.reclassed = f.reassignClasses(s);
    f.mergeCloseNodes(1.0);
    ops.joined = f.closeGaps(s);
    optimize(f, s, 25, 0.1);
    onProgress({ stage: 'round', round: r + 1, rounds: maxRounds, strokes: f.strokes.length, ops, model: f.snapshot() });
    if (!ops.added && !ops.split && !ops.merged && !ops.pruned && !ops.reclassed) break;
  }
  optimize(f, s, 40, 0.05);
  return finish(f);
}

/** Wrap an imported model so it can be shown, evaluated and re-fitted like a fitted one. */
export function importModel(target, W, H, opts, snap) {
  const f = new Fitter(target, W, H, opts);
  f.restore(snap);
  f.mergeCloseNodes(0.5);
  return finish(f);
}
