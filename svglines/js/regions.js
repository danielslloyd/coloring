// Color image -> regions -> border-line target for the stroke fitter.
//
// 1. Pick a palette from the colors that cover real area, and label every pixel with the
//    nearest palette color (in OKLab, so "near" matches what the eye sees).
// 2. Split labels into connected regions, fold tiny regions (antialiasing slivers, specks)
//    into the neighbour they touch most.
// 3. Merge neighbouring regions whose colors are closer than a threshold.
// 4. Draw each border as a soft line whose width grows with the color difference and with
//    the size of the smaller of the two regions. That drawing is what the fitter traces.

function srgbToLinear(c) {
  c /= 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** OKLab, scaled by 100 so a difference of ~2 is barely visible and ~30 is strong. */
export function oklab(r, g, b) {
  const R = srgbToLinear(r), G = srgbToLinear(g), B = srgbToLinear(b);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [
    100 * (0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s),
    100 * (1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s),
    100 * (0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s),
  ];
}

import { kmeansLabels, slicLabels, felzenszwalbLabels, voteLabels, dilate, canny, xdog, gradientMagnitude } from './methods.js';

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/**
 * @param {Uint8ClampedArray} rgba
 * @param {{mergeDelta?:number, minWidth?:number, maxWidth?:number, minRegion?:number}} opts
 *   mergeDelta: OKLab distance below which neighbouring regions merge
 *   minWidth/maxWidth: border widths in working pixels
 * @returns {{T: Float32Array, ink: Uint8Array, regions: number, borders: number, labels: Int32Array, colors: number[][]}}
 */
export function colorTarget(rgba, W, H, opts = {}) {
  const N = W * H;
  const mergeDelta = opts.mergeDelta ?? 8;
  const scale = Math.sqrt(N) / 800;
  const minW = opts.minWidth ?? 1.5 * scale, maxW = opts.maxWidth ?? 6 * scale;
  const minRegion = opts.minRegion ?? Math.max(12, Math.round(N * 0.00004));

  // --- 1. label pixels. Each grouping method labels every pixel; with several, they vote on
  // every boundary between neighboring pixels (see voteLabels).
  const k = opts.k || 16;
  const labelsFor = (m) =>
    m === 'kmeans' || m === 'kmeansxy' ? kmeansLabels(rgba, W, H, Math.max(2, k), m === 'kmeansxy' ? 1 : 0) :
    m === 'felzenszwalb' ? felzenszwalbLabels(rgba, W, H, 240 / Math.max(2, k)) :
    m === 'slic' ? slicLabels(rgba, W, H, Math.max(20, k * 50)) :
    paletteLabels(rgba, W, H, N);
  const groups = opts.groups?.length ? opts.groups : [{ m: opts.method || 'palette', w: 1 }];
  const { lab, pal } = groups.length === 1 ? labelsFor(groups[0].m) :
    voteLabels(groups.map((g) => ({ ...labelsFor(g.m), w: g.w })), rgba, W, H, opts.groupAgree ?? 0.5);

  const { labels, colors, areas } = cleanRegions(lab, pal, W, H, { mergeDelta, minRegion });

  // --- 4. draw borders with widths from contrast x size
  const sizeRef = 0.12 * Math.sqrt(N);
  const widthFor = (a, b) => {
    const contrast = Math.min(1, dist(colors[a], colors[b]) / 35);
    const size = Math.min(1, Math.sqrt(Math.min(areas[a], areas[b])) / sizeRef);
    const strength = Math.pow(contrast, 0.7) * (0.35 + 0.65 * size);
    return minW + (maxW - minW) * strength;
  };
  const stamp = (T, cx, cy, w) => {
    const r = w / 2 + 1;
    const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(W - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(H - 1, Math.ceil(cy + r));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      const c = Math.min(1, Math.max(0, w / 2 - d + 0.5));
      const i = y * W + x;
      if (c > T[i]) T[i] = c;
    }
  };
  let borders = 0;
  let grad = null;
  const lineFor = (m) => {
    const T = new Float32Array(N);
    if (m === 'xdog') {
      // Ink-drawing lines straight from the image.
      T.set(xdog(rgba, W, H));
      return T;
    }
    if (m === 'canny') {
      const { edges, strength } = canny(rgba, W, H);
      for (let i = 0; i < N; i++) if (edges[i]) stamp(T, (i % W) + 0.5, ((i / W) | 0) + 0.5, minW + (maxW - minW) * Math.pow(strength[i], 0.7));
      return T;
    }
    // Region borders. With 'agree', a border is kept only where the image itself has an edge
    // along it, which drops borders that clustering invented inside smooth gradients.
    let keep = null;
    if (m === 'agree') {
      const g = grad || (grad = gradientMagnitude(rgba, W, H, Math.max(1, Math.sqrt(N) / 700)));
      const sorted = Float32Array.from(g.filter((_, i) => i % 7 === 0)).sort();
      const ref = sorted[Math.floor(sorted.length * 0.9)] || 1e-6;
      const gs = new Map(), gc = new Map();
      for (let i = 0; i < N; i++) {
        const x = i % W, a = labels[i];
        for (const j of [x < W - 1 ? i + 1 : -1, i < N - W ? i + W : -1]) {
          if (j < 0 || labels[j] === a) continue;
          const b = labels[j], key = a < b ? a * 1e6 + b : b * 1e6 + a;
          gs.set(key, (gs.get(key) || 0) + Math.max(g[i], g[j])); gc.set(key, (gc.get(key) || 0) + 1);
        }
      }
      keep = new Set();
      for (const [key, v] of gs) if (v / gc.get(key) > 0.35 * ref) keep.add(key);
    }
    const pairW = new Map();
    for (let i = 0; i < N; i++) {
      const x = i % W, y = (i / W) | 0;
      const a = labels[i];
      for (const [j, mx, my] of [[x < W - 1 ? i + 1 : -1, x + 1, y + 0.5], [i < N - W ? i + W : -1, x + 0.5, y + 1]]) {
        if (j < 0) continue;
        const b = labels[j];
        if (a === b) continue;
        const key = a < b ? a * 1e6 + b : b * 1e6 + a;
        if (keep && !keep.has(key)) continue;
        let w = pairW.get(key);
        if (w === undefined) { w = widthFor(a, b); pairW.set(key, w); }
        stamp(T, mx, my, w);
      }
    }
    borders = Math.max(borders, pairW.size);
    return T;
  };
  // Several line methods vote: a line is kept where methods holding at least `lineAgree` of the
  // total weight draw a line within a couple of pixels, and then drawn as the strongest of them.
  const lines = opts.lines?.length ? opts.lines : [{ m: opts.edges || 'borders', w: 1 }];
  let T;
  if (lines.length === 1) T = lineFor(lines[0].m);
  else {
    const maps = lines.map((l) => ({ T: lineFor(l.m), w: l.w }));
    const total = maps.reduce((a, l) => a + l.w, 0) || 1;
    const need = Math.max(0.01, opts.lineAgree ?? 0.5) * total - 1e-6;
    const vote = new Float32Array(N);
    const reach = opts.lineReach ?? Math.max(1, Math.round(1 + scale));
    for (const l of maps) {
      const near = dilate(l.T, W, H, reach, 0.3);
      for (let i = 0; i < N; i++) if (near[i]) vote[i] += l.w;
    }
    T = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      if (vote[i] < need) continue;
      let v = 0;
      for (const l of maps) if (l.T[i] > v) v = l.T[i];
      T[i] = v;
    }
  }
  const ink = new Uint8Array(N);
  for (let i = 0; i < N; i++) ink[i] = T[i] > 0.5 ? 1 : 0;
  return { T, ink, regions: colors.length, borders, labels, colors };
}

/** Palette from colors that cover real area; each pixel gets the nearest palette color. */
export function paletteLabels(rgba, W, H, N) {
  const counts = new Map();
  const key = new Uint32Array(N);
  for (let i = 0, j = 0; i < N; i++, j += 4) {
    // Composite over white, then quantize lightly (5 bits per channel) to group near-identical colors.
    const a = rgba[j + 3] / 255;
    const r = Math.round(rgba[j] * a + 255 * (1 - a)), g = Math.round(rgba[j + 1] * a + 255 * (1 - a)), b = Math.round(rgba[j + 2] * a + 255 * (1 - a));
    const k = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    key[i] = k;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const minCount = Math.max(8, N * 0.0002);
  let palette = [...counts.entries()].filter(([, c]) => c >= minCount).sort((a, b) => b[1] - a[1]).slice(0, 256);
  if (!palette.length) palette = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 1);
  const unpack = (k) => [((k >> 10) & 31) * 8 + 4, ((k >> 5) & 31) * 8 + 4, (k & 31) * 8 + 4];
  const pal = palette.map(([k]) => oklab(...unpack(k)));
  // Label each distinct quantized color once.
  const labelOf = new Map();
  for (const k of counts.keys()) {
    const c = oklab(...unpack(k));
    let best = 0, bd = Infinity;
    for (let p = 0; p < pal.length; p++) { const d = dist(c, pal[p]); if (d < bd) { bd = d; best = p; } }
    labelOf.set(k, best);
  }
  const lab = new Int32Array(N);
  for (let i = 0; i < N; i++) lab[i] = labelOf.get(key[i]);
  return { lab, pal };

}

/**
 * Steps 2 and 3: connected regions of equal label, tiny ones folded into the neighbor they
 * touch most, then neighbors closer in color than `mergeDelta` merged (closest first).
 * `pal` holds an OKLab color per label. Returns {labels, colors (OKLab), areas}.
 */
export function cleanRegions(lab, pal, W, H, { mergeDelta = 8, minRegion = 0 } = {}) {
  const N = W * H;
  minRegion = minRegion || Math.max(12, Math.round(N * 0.00004));
  // --- 2. connected regions (4-connected) of equal label
  const reg = new Int32Array(N).fill(-1);
  const area = [], sum = [];
  const stack = new Int32Array(N);
  for (let s = 0; s < N; s++) {
    if (reg[s] >= 0) continue;
    const id = area.length, L = lab[s];
    let sp = 0, n = 0;
    stack[sp++] = s; reg[s] = id;
    while (sp) {
      const i = stack[--sp]; n++;
      const x = i % W;
      if (x > 0 && reg[i - 1] < 0 && lab[i - 1] === L) { reg[i - 1] = id; stack[sp++] = i - 1; }
      if (x < W - 1 && reg[i + 1] < 0 && lab[i + 1] === L) { reg[i + 1] = id; stack[sp++] = i + 1; }
      if (i >= W && reg[i - W] < 0 && lab[i - W] === L) { reg[i - W] = id; stack[sp++] = i - W; }
      if (i < N - W && reg[i + W] < 0 && lab[i + W] === L) { reg[i + W] = id; stack[sp++] = i + W; }
    }
    area.push(n);
    sum.push(pal[L].map((v) => v * n));
  }

  // Union-find over regions, tracking area and summed color.
  const parent = area.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const union = (a, b) => {
    a = find(a); b = find(b);
    if (a === b) return a;
    if (area[a] < area[b]) [a, b] = [b, a];
    parent[b] = a; area[a] += area[b];
    for (let c = 0; c < 3; c++) sum[a][c] += sum[b][c];
    return a;
  };
  const color = (r) => sum[r].map((v) => v / area[r]);

  // Count shared border length between region pairs.
  const adjacency = () => {
    const adj = new Map();
    const add = (a, b) => {
      a = find(a); b = find(b);
      if (a === b) return;
      const k = a < b ? a * 1e7 + b : b * 1e7 + a;
      adj.set(k, (adj.get(k) || 0) + 1);
    };
    for (let i = 0; i < N; i++) {
      if (i % W < W - 1 && reg[i] !== reg[i + 1]) add(reg[i], reg[i + 1]);
      if (i < N - W && reg[i] !== reg[i + W]) add(reg[i], reg[i + W]);
    }
    return [...adj.entries()].map(([k, n]) => [Math.floor(k / 1e7), k % 1e7, n]);
  };

  // Fold tiny regions into the neighbour they share the most border with.
  for (let pass = 0; pass < 3; pass++) {
    const best = new Map();
    for (const [a, b, n] of adjacency()) {
      for (const [s, o] of [[a, b], [b, a]]) {
        if (area[s] >= minRegion) continue;
        const cur = best.get(s);
        if (!cur || n > cur[1] || (n === cur[1] && area[o] > area[cur[0]])) best.set(s, [o, n]);
      }
    }
    if (!best.size) break;
    for (const [s, [o]] of best) if (area[find(s)] < minRegion) union(s, o);
  }

  // --- 3. merge similar neighbours, closest colors first
  if (mergeDelta > 0) {
    for (let pass = 0; pass < 6; pass++) {
      const pairs = adjacency().map(([a, b]) => [a, b, dist(color(a), color(b))]).filter((p) => p[2] < mergeDelta).sort((p, q) => p[2] - q[2]);
      if (!pairs.length) break;
      let merged = 0;
      for (const [a, b] of pairs) {
        const ra = find(a), rb = find(b);
        if (ra === rb) continue;
        if (dist(color(ra), color(rb)) < mergeDelta) { union(ra, rb); merged++; }
      }
      if (!merged) break;
    }
  }

  // Final labels.
  const labels = new Int32Array(N);
  const roots = new Map();
  for (let i = 0; i < N; i++) {
    const r = find(reg[i]);
    if (!roots.has(r)) roots.set(r, roots.size);
    labels[i] = roots.get(r);
  }
  const colors = [...roots.keys()].map((r) => color(r));
  const areas = [...roots.keys()].map((r) => area[r]);

  return { labels, colors, areas };
}
