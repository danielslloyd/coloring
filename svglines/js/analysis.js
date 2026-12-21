// Image analysis for color images, before and after the local model.
//
// 1. Maps: edges at three blur levels (edges that survive heavy blur are major outlines, edges
//    that only show unblurred are texture) and a sharpness field (in-focus, detailed areas).
// 2. Importance: those maps plus face, person and subject boxes, in 0..1.
// 3. Simplify: edge-preserving smoothing (a self-guided filter) that is strong where importance
//    is low and light where it is high. It flattens texture and noise but keeps outlines and
//    gradients, so the model writes fewer, cleaner shapes. No posterizing: hard color reduction
//    turns gradients into jagged blobs, which made the model slower.
// 4. Score: how close a rendered result is to the original photo (color error, edge match).

import { oklab } from './regions.js';
import { distanceTo } from './raster.js';

/** Box blur of a Float32Array, radius r, run `passes` times (3 passes ≈ Gaussian). */
export function boxBlur(src, W, H, r, passes = 1) {
  r = Math.max(0, Math.round(r));
  if (r === 0) return Float32Array.from(src);
  let a = Float32Array.from(src), b = new Float32Array(W * H);
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < H; y++) blurLine(a, b, y * W, 1, W, r);
    for (let x = 0; x < W; x++) blurLine(b, a, x, W, H, r);
  }
  return a;
}

function blurLine(src, dst, start, step, n, r) {
  // Running sum with clamped edges.
  let acc = 0;
  const at = (i) => src[start + Math.min(n - 1, Math.max(0, i)) * step];
  for (let i = -r; i <= r; i++) acc += at(i);
  const k = 1 / (2 * r + 1);
  for (let i = 0; i < n; i++) {
    dst[start + i * step] = acc * k;
    acc += at(i + r + 1) - at(i - r);
  }
}

const gaussish = (src, W, H, sigma) => boxBlur(src, W, H, sigma * 0.95, 3);

function gray(rgba, W, H) {
  const g = new Float32Array(W * H);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2]) / 255;
  return g;
}

function sobel(g, W, H) {
  const m = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      const gx = g[i - W + 1] + 2 * g[i + 1] + g[i + W + 1] - g[i - W - 1] - 2 * g[i - 1] - g[i + W - 1];
      const gy = g[i + W - 1] + 2 * g[i + W] + g[i + W + 1] - g[i - W - 1] - 2 * g[i - W] - g[i - W + 1];
      m[i] = Math.hypot(gx, gy);
    }
  }
  return m;
}

/** Value at quantile q (0..1) of a sample of the array. */
function quantile(a, q) {
  const step = Math.max(1, Math.floor(a.length / 20000));
  const s = [];
  for (let i = 0; i < a.length; i += step) s.push(a[i]);
  s.sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))] || 1e-6;
}

function normalize(a, q = 0.98) {
  const v = quantile(a, q) || 1e-6;
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = Math.min(1, a[i] / v);
  return out;
}

/**
 * Edge and sharpness maps of an RGBA image (use a working size of about 800 px).
 * @returns {{fine: Float32Array, major: Float32Array, sharp: Float32Array}}
 */
export function imageMaps(rgba, W, H) {
  const g = gray(rgba, W, H);
  const s = Math.max(W, H) / 800; // blur levels scale with the image
  const e1 = normalize(sobel(gaussish(g, W, H, 1 * s), W, H));
  const e2 = normalize(sobel(gaussish(g, W, H, 2.5 * s), W, H));
  const e3 = normalize(sobel(gaussish(g, W, H, 6 * s), W, H));
  // Major edges persist across blur levels; fine edges show only unblurred.
  const major = new Float32Array(W * H);
  for (let i = 0; i < major.length; i++) major[i] = Math.sqrt(e2[i] * Math.min(1, e3[i] * 1.5));
  // Sharpness: local energy of the Laplacian (high-frequency detail), averaged over ~2% of the image.
  const lap = new Float32Array(W * H);
  const gs = gaussish(g, W, H, 0.7 * s);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      lap[i] = Math.abs(4 * gs[i] - gs[i - 1] - gs[i + 1] - gs[i - W] - gs[i + W]);
    }
  }
  const sharp = normalize(boxBlur(lap, W, H, Math.max(W, H) * 0.02, 2), 0.95);
  return { fine: e1, major, sharp };
}

/**
 * Combine maps and boxes into an importance map in 0..1.
 * Boxes are {x, y, w, h} in this map's pixels: faces count fully, people strongly, and the
 * subject box lifts everything inside it.
 */
export function importanceMap(maps, W, H, { faces = [], people = [], subject = null } = {}) {
  const majorSoft = boxBlur(maps.major, W, H, Math.max(W, H) * 0.01, 2);
  const nm = normalize(majorSoft, 0.95);
  const imp = new Float32Array(W * H);
  for (let i = 0; i < imp.length; i++) imp[i] = Math.min(1, 0.1 + 0.55 * maps.sharp[i] + 0.35 * nm[i]);
  const paint = (b, f) => {
    const x0 = Math.max(0, Math.floor(b.x)), y0 = Math.max(0, Math.floor(b.y));
    const x1 = Math.min(W, Math.ceil(b.x + b.w)), y1 = Math.min(H, Math.ceil(b.y + b.h));
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) f(y * W + x);
  };
  if (subject) {
    for (let i = 0; i < imp.length; i++) imp[i] *= 0.75; // outside the subject counts less
    paint(subject, (i) => { imp[i] = Math.min(1, imp[i] / 0.75 * 0.7 + 0.3); });
  }
  for (const p of people) paint(p, (i) => { imp[i] = Math.max(imp[i], 0.8); });
  for (const f of faces) paint(f, (i) => { imp[i] = 1; });
  return boxBlur(imp, W, H, Math.max(W, H) * 0.006, 2);
}

/**
 * The importance ensemble's parts, each a 0..1 map: sharpness (in-focus detail), faces,
 * people and the subject box (boxes painted and softened).
 */
export function importanceParts(maps, W, H, { faces = [], people = [], subject = null } = {}) {
  const box = (list) => {
    const m = new Float32Array(W * H);
    for (const b of list) {
      const x0 = Math.max(0, Math.floor(b.x)), y0 = Math.max(0, Math.floor(b.y));
      const x1 = Math.min(W, Math.ceil(b.x + b.w)), y1 = Math.min(H, Math.ceil(b.y + b.h));
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) m[y * W + x] = 1;
    }
    return boxBlur(m, W, H, Math.max(W, H) * 0.006, 2);
  };
  return { sharpness: maps.sharp, faces: box(faces), people: box(people), subject: box(subject ? [subject] : []) };
}

export const IMPORTANCE_PARTS = [
  ['sharpness', 'Sharpness (in focus)', 0.6],
  ['faces', 'Faces', 1],
  ['people', 'People', 0.8],
  ['subject', 'Subject box', 0.3],
  ['brush', 'Your brush (Simplify / Detail)', 1],
];

/** Heatmap: a floor of 0.1 plus the parts added by weight, capped at 1. */
export function combineImportance(parts, weights, W, H) {
  const imp = new Float32Array(W * H).fill(0.1);
  for (const [k, w] of Object.entries(weights)) {
    const p = parts[k];
    if (!p || !(w > 0)) continue;
    for (let i = 0; i < imp.length; i++) imp[i] += w * p[i];
  }
  // The brush part is negative where Simplify was painted, so clamp at 0 too.
  for (let i = 0; i < imp.length; i++) imp[i] = Math.max(0, Math.min(1, imp[i]));
  return imp;
}

/**
 * A subject box when none is given: the biggest person (with any face in it), else the biggest
 * face grown to head-and-shoulders, else the area holding most of the sharp detail.
 */
export function autoSubject(maps, W, H, { faces = [], people = [] } = {}) {
  const area = (b) => b.w * b.h;
  const clip = (b) => {
    const x = Math.max(0, b.x), y = Math.max(0, b.y);
    return { x, y, w: Math.min(W, b.x + b.w) - x, h: Math.min(H, b.y + b.h) - y };
  };
  if (people.length) {
    const p = [...people].sort((a, b) => area(b) - area(a))[0];
    let b = { ...p };
    for (const f of faces) {
      const cx = f.x + f.w / 2, cy = f.y + f.h / 2;
      if (cx >= p.x && cx <= p.x + p.w && cy >= p.y && cy <= p.y + p.h) b = union(b, f);
    }
    return clip(pad(b, 0.05));
  }
  if (faces.length) {
    const f = [...faces].sort((a, b) => area(b) - area(a))[0];
    return clip({ x: f.x - f.w, y: f.y - f.h * 0.6, w: f.w * 3, h: f.h * 4 });
  }
  // Weighted centroid and spread of sharpness.
  let sw = 0, sx = 0, sy = 0;
  for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) {
    const v = maps.sharp[y * W + x] ** 2;
    sw += v; sx += v * x; sy += v * y;
  }
  if (sw <= 0) return null;
  const cx = sx / sw, cy = sy / sw;
  let vx = 0, vy = 0;
  for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) {
    const v = maps.sharp[y * W + x] ** 2;
    vx += v * (x - cx) ** 2; vy += v * (y - cy) ** 2;
  }
  const hw = Math.max(W * 0.18, 1.3 * Math.sqrt(vx / sw)), hh = Math.max(H * 0.18, 1.3 * Math.sqrt(vy / sw));
  return clip({ x: cx - hw, y: cy - hh, w: 2 * hw, h: 2 * hh });
}

const union = (a, b) => {
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
};
const pad = (b, f) => ({ x: b.x - b.w * f, y: b.y - b.h * f, w: b.w * (1 + 2 * f), h: b.h * (1 + 2 * f) });

/** Bilinear resample of a single-channel map. */
export function resample(src, W, H, W2, H2) {
  const out = new Float32Array(W2 * H2);
  const sx = W / W2, sy = H / H2;
  for (let y = 0; y < H2; y++) {
    const fy = Math.min(H - 1, Math.max(0, (y + 0.5) * sy - 0.5));
    const y0 = Math.floor(fy), y1 = Math.min(H - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < W2; x++) {
      const fx = Math.min(W - 1, Math.max(0, (x + 0.5) * sx - 0.5));
      const x0 = Math.floor(fx), x1 = Math.min(W - 1, x0 + 1), tx = fx - x0;
      const a = src[y0 * W + x0] * (1 - tx) + src[y0 * W + x1] * tx;
      const b = src[y1 * W + x0] * (1 - tx) + src[y1 * W + x1] * tx;
      out[y * W2 + x] = a * (1 - ty) + b * ty;
    }
  }
  return out;
}

/** Self-guided filter of one channel (He et al.): edge-preserving smoothing in O(N). */
function guided(p, W, H, r, eps) {
  const pp = new Float32Array(p.length);
  for (let i = 0; i < p.length; i++) pp[i] = p[i] * p[i];
  const m = boxBlur(p, W, H, r), m2 = boxBlur(pp, W, H, r);
  const a = new Float32Array(p.length), b = new Float32Array(p.length);
  for (let i = 0; i < p.length; i++) {
    const v = m2[i] - m[i] * m[i];
    a[i] = v / (v + eps);
    b[i] = m[i] - a[i] * m[i];
  }
  const ma = boxBlur(a, W, H, r), mb = boxBlur(b, W, H, r);
  const q = new Float32Array(p.length);
  for (let i = 0; i < p.length; i++) q[i] = ma[i] * p[i] + mb[i];
  return q;
}

/**
 * Simplify an RGBA image where importance is low. `importance` has the image's own size.
 * strength 0..1. Returns a new Uint8ClampedArray.
 */
export function simplify(rgba, W, H, importance, strength = 0.7) {
  const s = Math.max(W, H) / 1000;
  const out = new Uint8ClampedArray(rgba.length);
  for (let c = 0; c < 3; c++) {
    const ch = new Float32Array(W * H);
    for (let i = 0, j = c; i < ch.length; i++, j += 4) ch[i] = rgba[j] / 255;
    const light = guided(ch, W, H, Math.max(1, 2 * s), 0.002);
    // Two strong passes flatten texture into smooth areas while outlines stay put.
    const heavy = guided(guided(ch, W, H, Math.max(2, 8 * s), 0.02), W, H, Math.max(2, 5 * s), 0.01);
    for (let i = 0, j = c; i < ch.length; i++, j += 4) {
      const t = strength * (1 - importance[i]); // 0 keeps the original, 1 is fully smoothed
      const v = t < 0.5 ? ch[i] + (light[i] - ch[i]) * (t * 2) : light[i] + (heavy[i] - light[i]) * ((t - 0.5) * 2);
      out[j] = v * 255;
    }
  }
  for (let j = 3; j < out.length; j += 4) out[j] = 255;
  return out;
}

/**
 * Compare a rendering of the result with the original, both RGBA at W×H.
 * colorError: mean OKLab distance (×100; ~2 is barely visible, 10 clearly off), overall and
 * inside the subject box. edgeMatch: F1 of the rendering's edges against the original's major
 * edges, within 2 px.
 */
export function score(orig, rendered, W, H, { subject = null, maps = null } = {}) {
  let sum = 0, n = 0, sumIn = 0, nIn = 0;
  const inBox = (x, y) => subject && x >= subject.x && x < subject.x + subject.w && y >= subject.y && y < subject.y + subject.h;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const j = (y * W + x) * 4;
    const a = oklab(orig[j], orig[j + 1], orig[j + 2]), b = oklab(rendered[j], rendered[j + 1], rendered[j + 2]);
    const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    sum += d; n++;
    if (inBox(x, y)) { sumIn += d; nIn++; }
  }
  const om = (maps || imageMaps(orig, W, H)).major;
  const rm = imageMaps(rendered, W, H).major;
  const oe = new Uint8Array(W * H), re = new Uint8Array(W * H);
  for (let i = 0; i < oe.length; i++) { oe[i] = om[i] > 0.4 ? 1 : 0; re[i] = rm[i] > 0.4 ? 1 : 0; }
  const dO = distanceTo(oe, W, H), dR = distanceTo(re, W, H);
  let tp = 0, np = 0, tr = 0, nr = 0;
  for (let i = 0; i < oe.length; i++) {
    if (re[i]) { np++; if (dO[i] <= 2) tp++; }
    if (oe[i]) { nr++; if (dR[i] <= 2) tr++; }
  }
  const precision = np ? tp / np : 0, recall = nr ? tr / nr : 0;
  return {
    colorError: sum / n,
    subjectColorError: nIn ? sumIn / nIn : null,
    edgeMatch: precision + recall ? (2 * precision * recall) / (precision + recall) : 0,
    precision, recall,
  };
}
