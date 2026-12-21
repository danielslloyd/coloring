// Alternative methods for each color-mode stage, chosen in the page:
//   simplification: anisotropic Kuwahara, mean-shift filter, iterated bilateral (guided filter is in analysis.js)
//   clustering:     k-means in OKLab (+ position), SLIC superpixels, Felzenszwalb graph segmentation
//   edges:          Canny, XDoG (the region-border target is in regions.js)
// Everything works on plain arrays so it runs in the page or in the worker.

import { oklab } from './regions.js';

const lerp = (a, b, t) => a + (b - a) * t;

/** Gaussian-ish blur of a Float32Array (3 box passes). */
export function blur(src, W, H, sigma) {
  const r = Math.max(0, Math.round(sigma * 0.95));
  if (!r) return Float32Array.from(src);
  let a = Float32Array.from(src), b = new Float32Array(W * H);
  const line = (s, d, start, step, n) => {
    let acc = 0;
    const at = (i) => s[start + Math.min(n - 1, Math.max(0, i)) * step];
    for (let i = -r; i <= r; i++) acc += at(i);
    const k = 1 / (2 * r + 1);
    for (let i = 0; i < n; i++) { d[start + i * step] = acc * k; acc += at(i + r + 1) - at(i - r); }
  };
  for (let p = 0; p < 3; p++) {
    for (let y = 0; y < H; y++) line(a, b, y * W, 1, W);
    for (let x = 0; x < W; x++) line(b, a, x, W, H);
  }
  return a;
}

function channels(rgba, N) {
  const r = new Float32Array(N), g = new Float32Array(N), b = new Float32Array(N);
  for (let i = 0, j = 0; i < N; i++, j += 4) { r[i] = rgba[j] / 255; g[i] = rgba[j + 1] / 255; b[i] = rgba[j + 2] / 255; }
  return [r, g, b];
}

function sobelXY(c, W, H) {
  const gx = new Float32Array(W * H), gy = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x;
    gx[i] = (c[i - W + 1] + 2 * c[i + 1] + c[i + W + 1] - c[i - W - 1] - 2 * c[i - 1] - c[i + W - 1]) / 8;
    gy[i] = (c[i + W - 1] + 2 * c[i + W] + c[i + W + 1] - c[i - W - 1] - 2 * c[i - W] - c[i - W + 1]) / 8;
  }
  return [gx, gy];
}

// ---------------------------------------------------------------- simplification

/**
 * Anisotropic Kuwahara filter (after Kyprianidis et al.): each pixel takes the mean of the
 * calmest of 8 sectors of an ellipse aligned with the local structure, so flat patches follow
 * strokes and edges stay sharp. `t` (0..1 per pixel) blends from the original to the result.
 */
export function kuwahara(rgba, W, H, t, radius = 0) {
  const N = W * H;
  const r = radius || Math.max(4, Math.round(Math.max(W, H) / 70));
  const [R, G, B] = channels(rgba, N);
  // Structure tensor summed over channels, smoothed.
  let E = new Float32Array(N), F = new Float32Array(N), Gt = new Float32Array(N);
  for (const c of [R, G, B]) {
    const [gx, gy] = sobelXY(c, W, H);
    for (let i = 0; i < N; i++) { E[i] += gx[i] * gx[i]; F[i] += gx[i] * gy[i]; Gt[i] += gy[i] * gy[i]; }
  }
  E = blur(E, W, H, 2); F = blur(F, W, H, 2); Gt = blur(Gt, W, H, 2);
  const out = new Uint8ClampedArray(rgba.length);
  const sum = new Float64Array(8 * 3), sq = new Float64Array(8 * 3), cnt = new Float64Array(8);
  const box = 2 * r;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const tw = t ? t[i] : 1;
      if (tw <= 0.02) { const j = i * 4; out[j] = rgba[j]; out[j + 1] = rgba[j + 1]; out[j + 2] = rgba[j + 2]; out[j + 3] = 255; continue; }
      // Eigen decomposition: orientation of the smaller eigenvector, anisotropy A.
      const e = E[i], f = F[i], g = Gt[i];
      const disc = Math.sqrt((e - g) * (e - g) + 4 * f * f);
      const l1 = (e + g + disc) / 2, l2 = (e + g - disc) / 2;
      let tx = l1 - e, ty = -f;
      const tl = Math.hypot(tx, ty);
      if (tl > 1e-9) { tx /= tl; ty /= tl; } else { tx = 1; ty = 0; }
      const A = l1 + l2 > 1e-9 ? (l1 - l2) / (l1 + l2) : 0;
      const sa = 1 / (1 + A), sb = 1 + A; // squeeze across the stroke, stretch along it (inverse map)
      sum.fill(0); sq.fill(0); cnt.fill(0);
      for (let dy = -box; dy <= box; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= H) continue;
        for (let dx = -box; dx <= box; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= W) continue;
          // Into the ellipse's frame: u along the stroke, v across it.
          const u = (dx * tx + dy * ty) * sa, v = (-dx * ty + dy * tx) * sb;
          if (u * u + v * v > r * r) continue;
          // Octant without atan2.
          const au = Math.abs(u), av = Math.abs(v);
          let s = au >= av ? 0 : 1;
          if (u < 0) s = 3 - s;
          if (v < 0) s = 7 - s;
          const k = yy * W + xx;
          const cr = R[k], cg = G[k], cb = B[k];
          sum[s * 3] += cr; sum[s * 3 + 1] += cg; sum[s * 3 + 2] += cb;
          sq[s * 3] += cr * cr; sq[s * 3 + 1] += cg * cg; sq[s * 3 + 2] += cb * cb;
          cnt[s]++;
          if (u === 0 && v === 0) for (let o = 1; o < 8; o++) { sum[o * 3] += cr; sum[o * 3 + 1] += cg; sum[o * 3 + 2] += cb; sq[o * 3] += cr * cr; sq[o * 3 + 1] += cg * cg; sq[o * 3 + 2] += cb * cb; cnt[o]++; }
        }
      }
      let wr = 0, wg = 0, wb = 0, ws = 0;
      for (let s = 0; s < 8; s++) {
        const n = cnt[s];
        if (!n) continue;
        const mr = sum[s * 3] / n, mg = sum[s * 3 + 1] / n, mb = sum[s * 3 + 2] / n;
        const v = Math.max(0, sq[s * 3] / n - mr * mr) + Math.max(0, sq[s * 3 + 1] / n - mg * mg) + Math.max(0, sq[s * 3 + 2] / n - mb * mb);
        const w = 1 / (1 + Math.pow(255 * Math.sqrt(v), 8) * 1e-8);
        wr += w * mr; wg += w * mg; wb += w * mb; ws += w;
      }
      const j = i * 4;
      out[j] = lerp(rgba[j], 255 * wr / ws, tw);
      out[j + 1] = lerp(rgba[j + 1], 255 * wg / ws, tw);
      out[j + 2] = lerp(rgba[j + 2], 255 * wb / ws, tw);
      out[j + 3] = 255;
    }
  }
  return out;
}

/**
 * Mean-shift filter in OKLab: each pixel moves toward the mean of nearby pixels with similar
 * color, a few times, so areas settle on their local color modes. `t` blends per pixel.
 */
export function meanShift(rgba, W, H, t, { spatial = 0, range = 12, iters = 5 } = {}) {
  const N = W * H;
  const hs = spatial || Math.max(4, Math.round(Math.max(W, H) / 80));
  const L = new Float32Array(N), A = new Float32Array(N), Bc = new Float32Array(N);
  for (let i = 0, j = 0; i < N; i++, j += 4) { const c = oklab(rgba[j], rgba[j + 1], rgba[j + 2]); L[i] = c[0]; A[i] = c[1]; Bc[i] = c[2]; }
  const step = hs > 4 ? 2 : 1, r2 = range * range;
  const outR = new Float32Array(N), outG = new Float32Array(N), outB = new Float32Array(N);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      let l = L[i], a = A[i], b = Bc[i];
      let mr = rgba[i * 4], mg = rgba[i * 4 + 1], mb = rgba[i * 4 + 2];
      if ((t ? t[i] : 1) > 0.02) {
        for (let it = 0; it < iters; it++) {
          let sl = 0, sa = 0, sb = 0, n = 0, sr = 0, sg = 0, sbb = 0;
          for (let dy = -hs; dy <= hs; dy += step) {
            const yy = y + dy;
            if (yy < 0 || yy >= H) continue;
            for (let dx = -hs; dx <= hs; dx += step) {
              const xx = x + dx;
              if (xx < 0 || xx >= W) continue;
              const k = yy * W + xx;
              const d = (L[k] - l) ** 2 + (A[k] - a) ** 2 + (Bc[k] - b) ** 2;
              if (d > r2) continue;
              sl += L[k]; sa += A[k]; sb += Bc[k];
              sr += rgba[k * 4]; sg += rgba[k * 4 + 1]; sbb += rgba[k * 4 + 2]; n++;
            }
          }
          if (!n) break;
          const nl = sl / n, na = sa / n, nb = sb / n;
          mr = sr / n; mg = sg / n; mb = sbb / n;
          const moved = (nl - l) ** 2 + (na - a) ** 2 + (nb - b) ** 2;
          l = nl; a = na; b = nb;
          if (moved < 0.05) break;
        }
      }
      outR[i] = mr; outG[i] = mg; outB[i] = mb;
    }
  }
  const out = new Uint8ClampedArray(rgba.length);
  for (let i = 0, j = 0; i < N; i++, j += 4) {
    const tw = t ? t[i] : 1;
    out[j] = lerp(rgba[j], outR[i], tw); out[j + 1] = lerp(rgba[j + 1], outG[i], tw); out[j + 2] = lerp(rgba[j + 2], outB[i], tw); out[j + 3] = 255;
  }
  return out;
}

/**
 * Bilateral filter, iterated: each pass averages neighbors weighted by distance and by color
 * similarity in OKLab, so repeated passes flatten texture while strong edges stay. `t` blends.
 */
export function bilateral(rgba, W, H, t, { spatial = 0, range = 7, iters = 3 } = {}) {
  const N = W * H;
  const hs = spatial || Math.max(2, Math.round(Math.max(W, H) / 200));
  const r = 2 * hs, step = hs > 3 ? 2 : 1;
  const ws = -1 / (2 * hs * hs), wr = -1 / (2 * range * range);
  let R = new Float32Array(N), G = new Float32Array(N), B = new Float32Array(N);
  for (let i = 0, j = 0; i < N; i++, j += 4) { R[i] = rgba[j]; G[i] = rgba[j + 1]; B[i] = rgba[j + 2]; }
  const L = new Float32Array(N), A = new Float32Array(N), Bc = new Float32Array(N);
  for (let it = 0; it < iters; it++) {
    for (let i = 0; i < N; i++) { const c = oklab(R[i], G[i], B[i]); L[i] = c[0]; A[i] = c[1]; Bc[i] = c[2]; }
    const nR = new Float32Array(N), nG = new Float32Array(N), nB = new Float32Array(N);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (t && t[i] <= 0.02) { nR[i] = R[i]; nG[i] = G[i]; nB[i] = B[i]; continue; }
      let sw = 0, sr = 0, sg = 0, sb = 0;
      for (let dy = -r; dy <= r; dy += step) {
        const yy = y + dy;
        if (yy < 0 || yy >= H) continue;
        for (let dx = -r; dx <= r; dx += step) {
          const xx = x + dx;
          if (xx < 0 || xx >= W) continue;
          const k = yy * W + xx;
          const d = (L[k] - L[i]) ** 2 + (A[k] - A[i]) ** 2 + (Bc[k] - Bc[i]) ** 2;
          const w = Math.exp((dx * dx + dy * dy) * ws + d * wr);
          sw += w; sr += R[k] * w; sg += G[k] * w; sb += B[k] * w;
        }
      }
      nR[i] = sr / sw; nG[i] = sg / sw; nB[i] = sb / sw;
    }
    R = nR; G = nG; B = nB;
  }
  const out = new Uint8ClampedArray(rgba.length);
  for (let i = 0, j = 0; i < N; i++, j += 4) {
    const tw = t ? t[i] : 1;
    out[j] = lerp(rgba[j], R[i], tw); out[j + 1] = lerp(rgba[j + 1], G[i], tw); out[j + 2] = lerp(rgba[j + 2], B[i], tw); out[j + 3] = 255;
  }
  return out;
}

// ---------------------------------------------------------------- clustering

function labOf(rgba, N) {
  // OKLab per pixel, cached by 5-bit color key.
  const cache = new Map();
  const out = new Float32Array(N * 3);
  for (let i = 0, j = 0; i < N; i++, j += 4) {
    const a = rgba[j + 3] / 255;
    const r = Math.round(rgba[j] * a + 255 * (1 - a)), g = Math.round(rgba[j + 1] * a + 255 * (1 - a)), b = Math.round(rgba[j + 2] * a + 255 * (1 - a));
    const k = (r << 16) | (g << 8) | b;
    let c = cache.get(k);
    if (!c) { c = oklab(r, g, b); cache.set(k, c); }
    out[i * 3] = c[0]; out[i * 3 + 1] = c[1]; out[i * 3 + 2] = c[2];
  }
  return out;
}

/** Deterministic pseudo-random numbers, so the same image gives the same clusters. */
function rng(seed = 1) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

/**
 * K-means labels. With `spatial` > 0 the pixel position joins the features (scaled so that
 * `spatial` = 1 makes crossing the image cost like a large color change), which keeps clusters
 * compact. Returns {lab: Int32Array, pal: number[][] (OKLab)}.
 */
export function kmeansLabels(rgba, W, H, k = 16, spatial = 0) {
  const N = W * H;
  const lab = labOf(rgba, N);
  const D = spatial > 0 ? 5 : 3;
  const ps = spatial > 0 ? (spatial * 60) / Math.max(W, H) : 0;
  const feat = (i, o) => {
    o[0] = lab[i * 3]; o[1] = lab[i * 3 + 1]; o[2] = lab[i * 3 + 2];
    if (D === 5) { o[3] = (i % W) * ps; o[4] = ((i / W) | 0) * ps; }
    return o;
  };
  // Sample for fitting.
  const rand = rng(7);
  const S = Math.min(N, 30000);
  const sample = new Float32Array(S * D), tmp = new Float32Array(D);
  for (let s = 0; s < S; s++) { feat(Math.floor(rand() * N), tmp); sample.set(tmp, s * D); }
  const d2 = (arr, ai, c, ci) => { let d = 0; for (let q = 0; q < D; q++) { const v = arr[ai * D + q] - c[ci * D + q]; d += v * v; } return d; };
  // k-means++ init
  const C = new Float32Array(k * D);
  C.set(sample.subarray(0, D), 0);
  const best = new Float32Array(S).fill(Infinity);
  for (let c = 1; c < k; c++) {
    let total = 0;
    for (let s = 0; s < S; s++) { best[s] = Math.min(best[s], d2(sample, s, C, c - 1)); total += best[s]; }
    let r = rand() * total, pick = 0;
    for (let s = 0; s < S; s++) { r -= best[s]; if (r <= 0) { pick = s; break; } }
    C.set(sample.subarray(pick * D, pick * D + D), c * D);
  }
  const assign = new Int32Array(S);
  for (let it = 0; it < 20; it++) {
    const acc = new Float64Array(k * D), cnt = new Float64Array(k);
    let changed = 0;
    for (let s = 0; s < S; s++) {
      let bi = 0, bd = Infinity;
      for (let c = 0; c < k; c++) { const d = d2(sample, s, C, c); if (d < bd) { bd = d; bi = c; } }
      if (assign[s] !== bi) { changed++; assign[s] = bi; }
      cnt[bi]++;
      for (let q = 0; q < D; q++) acc[bi * D + q] += sample[s * D + q];
    }
    for (let c = 0; c < k; c++) if (cnt[c]) for (let q = 0; q < D; q++) C[c * D + q] = acc[c * D + q] / cnt[c];
    if (changed < S * 0.002) break;
  }
  const out = new Int32Array(N);
  for (let i = 0; i < N; i++) {
    feat(i, tmp);
    let bi = 0, bd = Infinity;
    for (let c = 0; c < k; c++) { let d = 0; for (let q = 0; q < D; q++) { const v = tmp[q] - C[c * D + q]; d += v * v; } if (d < bd) { bd = d; bi = c; } }
    out[i] = bi;
  }
  const pal = [];
  for (let c = 0; c < k; c++) pal.push([C[c * D], C[c * D + 1], C[c * D + 2]]);
  return { lab: out, pal };
}

/**
 * SLIC superpixels in OKLab (Achanta et al.): about `count` compact regions that hug color
 * edges. `compactness` trades shape regularity against color fit. Returns {lab, pal}.
 */
export function slicLabels(rgba, W, H, count = 800, compactness = 10) {
  const N = W * H;
  const lab = labOf(rgba, N);
  const S = Math.max(4, Math.round(Math.sqrt(N / count)));
  const centers = [];
  for (let y = S / 2; y < H; y += S) for (let x = S / 2; x < W; x += S) {
    const i = Math.floor(y) * W + Math.floor(x);
    centers.push([lab[i * 3], lab[i * 3 + 1], lab[i * 3 + 2], x, y]);
  }
  const K = centers.length;
  const label = new Int32Array(N).fill(-1), dist = new Float32Array(N);
  const m2 = (compactness / S) ** 2;
  for (let it = 0; it < 8; it++) {
    dist.fill(Infinity);
    for (let c = 0; c < K; c++) {
      const [cl, ca, cb, cx, cy] = centers[c];
      const x0 = Math.max(0, Math.floor(cx - 2 * S)), x1 = Math.min(W - 1, Math.ceil(cx + 2 * S));
      const y0 = Math.max(0, Math.floor(cy - 2 * S)), y1 = Math.min(H - 1, Math.ceil(cy + 2 * S));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const i = y * W + x;
        const dc = (lab[i * 3] - cl) ** 2 + (lab[i * 3 + 1] - ca) ** 2 + (lab[i * 3 + 2] - cb) ** 2;
        const d = dc + m2 * ((x - cx) ** 2 + (y - cy) ** 2);
        if (d < dist[i]) { dist[i] = d; label[i] = c; }
      }
    }
    const acc = new Float64Array(K * 5), cnt = new Float64Array(K);
    for (let i = 0; i < N; i++) {
      const c = label[i];
      if (c < 0) continue;
      acc[c * 5] += lab[i * 3]; acc[c * 5 + 1] += lab[i * 3 + 1]; acc[c * 5 + 2] += lab[i * 3 + 2];
      acc[c * 5 + 3] += i % W; acc[c * 5 + 4] += (i / W) | 0; cnt[c]++;
    }
    for (let c = 0; c < K; c++) if (cnt[c]) for (let q = 0; q < 5; q++) centers[c][q] = acc[c * 5 + q] / cnt[c];
  }
  for (let i = 0; i < N; i++) if (label[i] < 0) label[i] = 0;
  return { lab: label, pal: centers.map((c) => [c[0], c[1], c[2]]) };
}

/**
 * Felzenszwalb-Huttenlocher graph segmentation: pixels join along their most similar
 * neighbors until the difference across a boundary beats the variation inside both sides
 * (plus scale/size), so regions are small where there is detail and large where it is calm.
 * Returns {lab, pal (OKLab means)}.
 */
export function felzenszwalbLabels(rgba, W, H, scale = 100, minSize = 0) {
  const N = W * H;
  const lab = labOf(rgba, N);
  const c = [0, 1, 2].map((o) => { const a = new Float32Array(N); for (let i = 0; i < N; i++) a[i] = lab[i * 3 + o]; return blur(a, W, H, 0.8); });
  const min = minSize || Math.max(8, Math.round(N / 4000));
  // 8-connected edges, sorted by weight.
  const ea = new Int32Array(N * 4), eb = new Int32Array(N * 4), ew = new Float32Array(N * 4);
  let m = 0;
  const add = (i, j) => { ea[m] = i; eb[m] = j; ew[m] = Math.hypot(c[0][i] - c[0][j], c[1][i] - c[1][j], c[2][i] - c[2][j]); m++; };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (x < W - 1) add(i, i + 1);
    if (y < H - 1) add(i, i + W);
    if (x < W - 1 && y < H - 1) add(i, i + W + 1);
    if (x > 0 && y < H - 1) add(i, i + W - 1);
  }
  const order = new Uint32Array(m);
  for (let i = 0; i < m; i++) order[i] = i;
  order.sort((p, q) => ew[p] - ew[q]);
  const parent = new Int32Array(N), size = new Int32Array(N).fill(1), thresh = new Float32Array(N).fill(scale);
  for (let i = 0; i < N; i++) parent[i] = i;
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const join = (a, b, w) => {
    if (size[a] < size[b]) [a, b] = [b, a];
    parent[b] = a; size[a] += size[b]; thresh[a] = w + scale / size[a];
  };
  for (let n = 0; n < m; n++) {
    const e = order[n];
    const a = find(ea[e]), b = find(eb[e]);
    if (a !== b && ew[e] <= thresh[a] && ew[e] <= thresh[b]) join(a, b, ew[e]);
  }
  for (let n = 0; n < m; n++) {
    const e = order[n];
    const a = find(ea[e]), b = find(eb[e]);
    if (a !== b && (size[a] < min || size[b] < min)) join(a, b, ew[e]);
  }
  const id = new Map(), out = new Int32Array(N), sum = [];
  for (let i = 0; i < N; i++) {
    const r = find(i);
    let k = id.get(r);
    if (k === undefined) { k = id.size; id.set(r, k); sum.push([0, 0, 0, 0]); }
    out[i] = k;
    const s = sum[k]; s[0] += lab[i * 3]; s[1] += lab[i * 3 + 1]; s[2] += lab[i * 3 + 2]; s[3]++;
  }
  return { lab: out, pal: sum.map((s) => [s[0] / s[3], s[1] / s[3], s[2] / s[3]]) };
}

/**
 * Consensus of several labelings: two neighboring pixels stay in one group unless methods
 * holding at least `agree` of the total weight put a boundary between them. Groups are the
 * connected pieces that are left. Returns {lab, pal (OKLab means)}.
 */
export function voteLabels(maps, rgba, W, H, agree = 0.5) {
  const N = W * H;
  const total = maps.reduce((a, m) => a + m.w, 0) || 1;
  const need = Math.max(0.01, agree) * total - 1e-6;
  const parent = new Int32Array(N);
  for (let i = 0; i < N; i++) parent[i] = i;
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  for (let i = 0; i < N; i++) {
    const x = i % W;
    for (const j of [x < W - 1 ? i + 1 : -1, i < N - W ? i + W : -1]) {
      if (j < 0) continue;
      let cut = 0;
      for (const m of maps) if (m.lab[i] !== m.lab[j]) cut += m.w;
      if (cut < need) { const a = find(i), b = find(j); if (a !== b) parent[a] = b; }
    }
  }
  const lab = labOf(rgba, N);
  const id = new Map(), out = new Int32Array(N), sum = [];
  for (let i = 0; i < N; i++) {
    const r = find(i);
    let k = id.get(r);
    if (k === undefined) { k = id.size; id.set(r, k); sum.push([0, 0, 0, 0]); }
    out[i] = k;
    const s = sum[k]; s[0] += lab[i * 3]; s[1] += lab[i * 3 + 1]; s[2] += lab[i * 3 + 2]; s[3]++;
  }
  return { lab: out, pal: sum.map((s) => [s[0] / s[3], s[1] / s[3], s[2] / s[3]]) };
}

/** 1 where any pixel within `r` (square) has a value above `thr`. */
export function dilate(src, W, H, r, thr = 0) {
  const a = new Uint8Array(W * H), b = new Uint8Array(W * H);
  for (let i = 0; i < a.length; i++) a[i] = src[i] > thr ? 1 : 0;
  for (let y = 0; y < H; y++) {
    let run = -1e9;
    for (let x = 0; x < W; x++) { if (a[y * W + x]) run = x; if (x - run <= r) b[y * W + x] = 1; }
    run = 1e9;
    for (let x = W - 1; x >= 0; x--) { if (a[y * W + x]) run = x; if (run - x <= r) b[y * W + x] = 1; }
  }
  a.fill(0);
  for (let x = 0; x < W; x++) {
    let run = -1e9;
    for (let y = 0; y < H; y++) { if (b[y * W + x]) run = y; if (y - run <= r) a[y * W + x] = 1; }
    run = 1e9;
    for (let y = H - 1; y >= 0; y--) { if (b[y * W + x]) run = y; if (run - y <= r) a[y * W + x] = 1; }
  }
  return a;
}

// ---------------------------------------------------------------- edges

function grayOf(rgba, N) {
  const g = new Float32Array(N);
  for (let i = 0, j = 0; i < N; i++, j += 4) g[i] = (0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2]) / 255;
  return g;
}

/** Gradient magnitude of the image (on luminance, lightly blurred), 0..~1. */
export function gradientMagnitude(rgba, W, H, sigma = 1) {
  const g = blur(grayOf(rgba, W * H), W, H, sigma);
  const [gx, gy] = sobelXY(g, W, H);
  const m = new Float32Array(W * H);
  for (let i = 0; i < m.length; i++) m[i] = Math.hypot(gx[i], gy[i]);
  return m;
}

/**
 * Canny edges: gradient, non-maximum suppression, hysteresis. Thresholds are fractions of the
 * 98th-percentile gradient. Returns {edges: Uint8Array, strength: Float32Array} (strength 0..1).
 */
export function canny(rgba, W, H, { sigma = 0, low = 0.3, high = 0.6 } = {}) {
  const N = W * H;
  const s = sigma || Math.max(1, Math.max(W, H) / 400);
  const g = blur(grayOf(rgba, N), W, H, s);
  const [gx, gy] = sobelXY(g, W, H);
  const mag = new Float32Array(N);
  for (let i = 0; i < N; i++) mag[i] = Math.hypot(gx[i], gy[i]);
  const sorted = Float32Array.from(mag.filter((_, i) => i % 7 === 0)).sort();
  const ref = sorted[Math.floor(sorted.length * 0.98)] || 1e-6;
  const nms = new Float32Array(N);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x, m = mag[i];
    if (m < low * ref) continue;
    const ang = Math.atan2(gy[i], gx[i]);
    const dx = Math.round(Math.cos(ang)), dy = Math.round(Math.sin(ang));
    if (m >= mag[i + dy * W + dx] && m >= mag[i - dy * W - dx]) nms[i] = m;
  }
  const edges = new Uint8Array(N), stack = [];
  for (let i = 0; i < N; i++) if (nms[i] >= high * ref) { edges[i] = 1; stack.push(i); }
  while (stack.length) {
    const i = stack.pop();
    const x = i % W;
    for (const d of [-W - 1, -W, -W + 1, -1, 1, W - 1, W, W + 1]) {
      const j = i + d;
      if (j < 0 || j >= N || Math.abs((j % W) - x) > 1) continue;
      if (!edges[j] && nms[j] >= low * ref) { edges[j] = 1; stack.push(j); }
    }
  }
  const strength = new Float32Array(N);
  for (let i = 0; i < N; i++) strength[i] = edges[i] ? Math.min(1, mag[i] / ref) : 0;
  return { edges, strength };
}

/**
 * XDoG-style lines (after Winnemöller et al.): a difference of Gaussians, softly thresholded,
 * inks the dark side of every edge, whatever the overall brightness, like a pen drawing.
 * `eps` is the contrast an edge needs (relative to the image's own edge contrast), `phi` the
 * sharpness of the threshold. Returns ink in 0..1 (1 = line).
 */
export function xdog(rgba, W, H, { sigma = 0, k = 1.6, eps = 0.25, phi = 6 } = {}) {
  const N = W * H;
  const s = sigma || Math.max(0.8, Math.max(W, H) / 700);
  const g = grayOf(rgba, N);
  // The blur rounds sigma to a box radius, so make sure the two radii differ.
  const g1 = blur(g, W, H, s), g2 = blur(g, W, H, Math.max(s * k, s + 1.1));
  const d = new Float32Array(N);
  for (let i = 0; i < N; i++) d[i] = g2[i] - g1[i]; // > 0 on the dark side of an edge
  const sorted = Float32Array.from(d.filter((v, i) => v > 0 && i % 5 === 0)).sort();
  const ref = sorted[Math.floor(sorted.length * 0.97)] || 1e-6;
  const ink = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const v = d[i] / ref - eps;
    ink[i] = v > 0 ? Math.tanh(phi * v) : 0;
  }
  return ink;
}
