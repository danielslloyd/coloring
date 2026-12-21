// Border-finding methods for color images. Each method instance traces where it thinks lines
// belong, as a thin map of strengths (0..1) at the working size. Instances can repeat a method
// with different settings; their traces are summed by weight into one vote map.
//
// Simplify filters are border methods too: they smooth the image (more where importance is
// low), and the borders between the flattened colors are their trace.

import { paletteLabels, cleanRegions, oklab } from './regions.js';
import { kmeansLabels, slicLabels, felzenszwalbLabels, canny, xdog, gradientMagnitude, kuwahara, meanShift, bilateral } from './methods.js';
import { simplify, imageMaps } from './analysis.js';

const merge = { key: 'merge', label: 'Merge similar colors', min: 0, max: 30, step: 0.5, def: 8 };
const realEdges = { key: 'real', label: 'Only where the image has an edge', type: 'check', def: false };

const strength = { key: 'strength', label: 'Simplify strength', min: 0, max: 1, step: 0.05, def: 0.7 };

/** Method registry. `regions` methods label pixels; `edges` methods draw lines directly. */
export const METHODS = {
  guided: { label: 'Guided filter (smooth)', kind: 'regions', filter: true, params: [strength, merge, realEdges] },
  kuwahara: { label: 'Kuwahara (painterly)', kind: 'regions', filter: true, params: [strength, merge, realEdges] },
  meanshift: { label: 'Mean shift (flat color)', kind: 'regions', filter: true, params: [strength, merge, realEdges] },
  bilateral: { label: 'Bilateral, iterated', kind: 'regions', filter: true, params: [strength, merge, realEdges] },
  palette: { label: 'Palette', kind: 'regions', params: [merge, realEdges] },
  kmeansxy: { label: 'k-means color + position', kind: 'regions', params: [{ key: 'k', label: 'Colors', min: 2, max: 64, step: 1, def: 16 }, merge, realEdges] },
  slic: { label: 'SLIC superpixels', kind: 'regions', params: [{ key: 'count', label: 'Superpixels', min: 50, max: 4000, step: 50, def: 300 }, { key: 'compact', label: 'Compactness', min: 1, max: 40, step: 1, def: 10 }, merge, realEdges] },
  felzenszwalb: { label: 'Felzenszwalb', kind: 'regions', params: [{ key: 'scale', label: 'Scale', min: 2, max: 200, step: 1, def: 15 }, merge, realEdges] },
  canny: { label: 'Canny edges', kind: 'edges', params: [{ key: 'sigma', label: 'Blur px (0 = auto)', min: 0, max: 6, step: 0.5, def: 0 }, { key: 'low', label: 'Low threshold', min: 0.05, max: 0.9, step: 0.05, def: 0.3 }, { key: 'high', label: 'High threshold', min: 0.1, max: 1, step: 0.05, def: 0.6 }] },
  model: { label: 'Unlimited-SVG (local GPU)', kind: 'regions', params: [merge, realEdges] },
  major: { label: 'Multi-scale edges (major outlines)', kind: 'edges', params: [{ key: 'floor', label: 'Ignore below', min: 0, max: 0.9, step: 0.05, def: 0.25 }] },
  xdog: { label: 'XDoG ink drawing', kind: 'edges', params: [{ key: 'sigma', label: 'Blur px (0 = auto)', min: 0, max: 6, step: 0.5, def: 0 }, { key: 'eps', label: 'Threshold', min: 0, max: 1, step: 0.05, def: 0.25 }, { key: 'phi', label: 'Sharpness', min: 1, max: 20, step: 1, def: 6 }] },
};

export function defaultParams(method) {
  const p = {};
  for (const d of METHODS[method].params) p[d.key] = d.def;
  return p;
}

let nextId = 1;
export function newInstance(method, params = {}, weight = 1) {
  return { id: 'b' + nextId++, method, weight, on: true, params: { ...defaultParams(method), ...params } };
}

export const DEFAULT_INSTANCES = () => [
  newInstance('slic'),
  newInstance('xdog'),
];

/** Short description of an instance's settings, for labels. */
export function describe(inst) {
  const m = METHODS[inst.method], p = inst.params;
  const bits = [];
  for (const d of m.params) {
    if (d.type === 'check') { if (p[d.key]) bits.push('real edges'); continue; }
    if (p[d.key] !== d.def) bits.push(`${d.label.toLowerCase().replace(/ \(.*\)/, '')} ${p[d.key]}`);
  }
  return m.label + (bits.length ? ` (${bits.join(', ')})` : '');
}

export class BorderEngine {
  constructor() { this.reset(null); }

  /** New image: RGBA at the working size, and importance (0..1) at the same size. */
  reset(rgba, W = 0, H = 0, importance = null) {
    this.rgba = rgba; this.W = W; this.H = H; this.importance = importance;
    this.inputs = new Map();
    this.traces = new Map();
    this.grad = null;
    this.model = null; // the model's drawing as RGBA at the working size, once it has one
  }

  /** The Unlimited-SVG drawing arrived (or went away): its instances trace again. */
  setModel(rgba) {
    this.model = rgba;
    for (const k of [...this.traces.keys()]) if (k.startsWith('model')) this.traces.delete(k);
  }

  /** The image smoothed by a simplify filter, more where importance is low (cached). */
  input(name, strength) {
    if (name === 'original' || !this.rgba) return this.rgba;
    const key = `${name}:${strength}`;
    let out = this.inputs.get(key);
    if (out) return out;
    const { rgba, W, H } = this;
    const imp = this.importance || new Float32Array(W * H);
    if (name === 'guided') out = simplify(rgba, W, H, imp, strength);
    else {
      const t = new Float32Array(W * H);
      for (let i = 0; i < t.length; i++) t[i] = strength * (1 - imp[i]);
      out = name === 'kuwahara' ? kuwahara(rgba, W, H, t) : name === 'bilateral' ? bilateral(rgba, W, H, t) : meanShift(rgba, W, H, t);
    }
    this.inputs.set(key, out);
    return out;
  }

  static key(inst) { return inst.method + JSON.stringify(inst.params); }

  /** The instance's trace (cached by method and settings, so weights can change freely). */
  trace(inst) {
    const key = BorderEngine.key(inst);
    let t = this.traces.get(key);
    if (t) return t;
    const t0 = performance.now();
    const { W, H } = this, N = W * H, p = inst.params, m = METHODS[inst.method];
    if (inst.method === 'model' && !this.model) return { trace: new Float32Array(N), ms: 0, missing: true };
    const src = inst.method === 'model' ? this.model : m.filter ? this.input(inst.method, p.strength) : this.rgba;
    const trace = new Float32Array(N);
    let info = {};
    if (m.kind === 'regions') {
      const { lab, pal } =
        inst.method === 'kmeansxy' ? kmeansLabels(src, W, H, p.k, 1) :
        inst.method === 'slic' ? slicLabels(src, W, H, p.count, p.compact) :
        inst.method === 'felzenszwalb' ? felzenszwalbLabels(src, W, H, p.scale) :
        // Simplify filters, the model and Palette: the flattened image's own colors.
        paletteLabels(src, W, H, N);
      // SLIC labels can come out in pieces; fold pieces under a quarter superpixel back in.
      const minRegion = inst.method === 'slic' ? Math.round(N / p.count / 4) : 0;
      const { labels, colors } = cleanRegions(lab, pal, W, H, { mergeDelta: p.merge, minRegion });
      // Real image colors per region (from the original, not the simplified input).
      const mean = colors.map(() => [0, 0, 0, 0]);
      for (let i = 0, j = 0; i < N; i++, j += 4) { const a = mean[labels[i]]; a[0] += this.rgba[j]; a[1] += this.rgba[j + 1]; a[2] += this.rgba[j + 2]; a[3]++; }
      const lab2 = mean.map((a) => oklab(a[0] / a[3], a[1] / a[3], a[2] / a[3]));
      let g = null, ref = 1;
      if (p.real) {
        g = this.grad || (this.grad = gradientMagnitude(this.rgba, W, H, Math.max(1, Math.sqrt(N) / 700)));
        const sorted = Float32Array.from(g.filter((_, i) => i % 7 === 0)).sort();
        ref = sorted[Math.floor(sorted.length * 0.9)] || 1e-6;
      }
      // A border pixel's strength is the color contrast across it (0..1).
      // Differences under ~6 (barely visible) count for nothing; ~36 and up count fully.
      const strength = (a, b) => Math.min(1, Math.pow(Math.max(0, Math.hypot(lab2[a][0] - lab2[b][0], lab2[a][1] - lab2[b][1], lab2[a][2] - lab2[b][2]) - 6) / 30, 0.7));
      for (let i = 0; i < N; i++) {
        const x = i % W, a = labels[i];
        let s = 0;
        if (x < W - 1 && labels[i + 1] !== a) s = Math.max(s, strength(a, labels[i + 1]));
        if (i < N - W && labels[i + W] !== a) s = Math.max(s, strength(a, labels[i + W]));
        // "Only where the image has an edge": drop border pixels on a weak image gradient.
        if (s && g && Math.max(g[i], x < W - 1 ? g[i + 1] : 0, i < N - W ? g[i + W] : 0) < 0.35 * ref) s = 0;
        trace[i] = s;
      }
      info = { labels, regions: colors.length, colors: mean.map((a) => [a[0] / a[3], a[1] / a[3], a[2] / a[3]]) };
    } else if (inst.method === 'canny') {
      const { edges, strength } = canny(src, W, H, { sigma: p.sigma, low: p.low, high: p.high });
      for (let i = 0; i < N; i++) if (edges[i]) trace[i] = Math.max(0.3, strength[i]);
    } else if (inst.method === 'major') {
      // Edges that survive heavy blur: major outlines, not texture.
      const { major } = imageMaps(this.rgba, W, H);
      const sorted = Float32Array.from(major.filter((_, i) => i % 7 === 0)).sort();
      const ref = sorted[Math.floor(sorted.length * 0.97)] || 1e-6;
      for (let i = 0; i < N; i++) { const v = Math.min(1, major[i] / ref); trace[i] = v > p.floor ? v : 0; }
      // Keep only the ridge of each edge band, so it reads as a line, not an area.
      const band = Float32Array.from(trace);
      for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
        const i = y * W + x, v = band[i];
        if (!v) continue;
        const ridgeX = v >= band[i - 1] && v >= band[i + 1], ridgeY = v >= band[i - W] && v >= band[i + W];
        if (!ridgeX && !ridgeY) trace[i] = 0;
      }
    } else if (inst.method === 'xdog') {
      trace.set(xdog(src, W, H, { sigma: p.sigma, eps: p.eps, phi: p.phi }));
    }
    t = { trace, ms: performance.now() - t0, ...info };
    this.traces.set(key, t);
    return t;
  }

  /** Sum of the on instances' traces by weight. */
  votes(instances) {
    const out = new Float32Array(this.W * this.H);
    for (const inst of instances) {
      if (!inst.on || !(inst.weight > 0)) continue;
      const { trace } = this.trace(inst);
      for (let i = 0; i < out.length; i++) out[i] += inst.weight * trace[i];
    }
    return out;
  }
}

/** A grayscale picture of a map (dark = high), scaled so `max` is black. */
export function mapImage(map, W, H, max = 0) {
  if (!max) { for (let i = 0; i < map.length; i++) if (map[i] > max) max = map[i]; }
  max = max || 1;
  const img = new ImageData(W, H);
  for (let i = 0; i < map.length; i++) {
    const v = 255 - 255 * Math.min(1, map[i] / max);
    img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v; img.data[i * 4 + 3] = 255;
  }
  return img;
}
