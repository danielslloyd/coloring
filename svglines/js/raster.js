// Raster utilities: darkness, thresholding, connected components, distance transforms.
// All images are row-major typed arrays of size w*h. Pixel (x, y) has its center at (x+0.5, y+0.5).

/**
 * Convert RGBA pixels to "darkness" in 0..1 (0 = white paper, 1 = black ink),
 * compositing transparent pixels over white.
 * @param {Uint8ClampedArray} rgba
 * @param {number} w
 * @param {number} h
 * @param {boolean} invert treat light lines on a dark background as ink
 */
export function darkness(rgba, w, h, invert = false) {
  const out = new Float32Array(w * h);
  for (let i = 0, j = 0; i < out.length; i++, j += 4) {
    const a = rgba[j + 3] / 255;
    const lum = (0.2126 * rgba[j] + 0.7152 * rgba[j + 1] + 0.0722 * rgba[j + 2]) / 255;
    const onWhite = lum * a + (1 - a);
    out[i] = invert ? onWhite * a : 1 - onWhite;
  }
  return out;
}

/** Otsu threshold of values in 0..1. Returns { thr, lowMean, highMean }. */
export function otsu(values) {
  const bins = 256;
  const hist = new Float64Array(bins);
  for (let i = 0; i < values.length; i++) hist[Math.min(bins - 1, (values[i] * bins) | 0)]++;
  const total = values.length;
  let sumAll = 0;
  for (let b = 0; b < bins; b++) sumAll += b * hist[b];
  let wB = 0, sumB = 0, best = -1, bestB = bins >> 1;
  for (let b = 0; b < bins; b++) {
    wB += hist[b];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += b * hist[b];
    const mB = sumB / wB, mF = (sumAll - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; bestB = b; }
  }
  let lo = 0, nlo = 0, hi = 0, nhi = 0;
  for (let b = 0; b < bins; b++) {
    if (b <= bestB) { lo += b * hist[b]; nlo += hist[b]; } else { hi += b * hist[b]; nhi += hist[b]; }
  }
  return {
    thr: (bestB + 1) / bins,
    lowMean: nlo ? lo / nlo / bins : 0,
    highMean: nhi ? hi / nhi / bins : 1,
  };
}

/**
 * Label 8-connected components of mask (nonzero = foreground).
 * @returns {{labels: Int32Array, sizes: number[], boxes: number[][]}} labels are 1-based, 0 = background.
 */
export function components(mask, w, h) {
  const labels = new Int32Array(w * h);
  const sizes = [0];
  const boxes = [null];
  const stack = new Int32Array(w * h);
  let next = 1;
  for (let s = 0; s < mask.length; s++) {
    if (!mask[s] || labels[s]) continue;
    let sp = 0, size = 0;
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    stack[sp++] = s;
    labels[s] = next;
    while (sp) {
      const i = stack[--sp];
      size++;
      const x = i % w, y = (i / w) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const j = yy * w + xx;
          if (mask[j] && !labels[j]) { labels[j] = next; stack[sp++] = j; }
        }
      }
    }
    sizes.push(size);
    boxes.push([x0, y0, x1, y1]);
    next++;
  }
  return { labels, sizes, boxes };
}

/** 1D squared distance transform (Felzenszwalb & Huttenlocher). */
function edt1d(f, n, d, v, z) {
  let k = 0;
  v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s;
    for (;;) {
      const p = v[k];
      s = ((f[q] + q * q) - (f[p] + p * p)) / (2 * q - 2 * p);
      if (s <= z[k]) { k--; if (k < 0) { k = 0; break; } } else break;
    }
    k++;
    v[k] = q; z[k] = s; z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const p = v[k];
    d[q] = (q - p) * (q - p) + f[p];
  }
}

/**
 * Euclidean distance from every pixel to the nearest pixel where feature[i] is nonzero.
 * @returns {Float32Array}
 */
export function distanceTo(feature, w, h) {
  const INF = 1e20;
  const g = new Float64Array(w * h);
  for (let i = 0; i < g.length; i++) g[i] = feature[i] ? 0 : INF;
  const n = Math.max(w, h);
  const f = new Float64Array(n), d = new Float64Array(n), z = new Float64Array(n + 1);
  const v = new Int32Array(n);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = g[y * w + x];
    edt1d(f, h, d, v, z);
    for (let y = 0; y < h; y++) g[y * w + x] = d[y];
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) f[x] = g[row + x];
    edt1d(f, w, d, v, z);
    for (let x = 0; x < w; x++) out[row + x] = Math.sqrt(d[x]);
  }
  return out;
}

/**
 * Build the fitting target from an RGBA image.
 * T is a soft ink map in 0..1 (keeps antialiased edges for sub-pixel accuracy);
 * ink is its cleaned binary version.
 */
export function prepareTarget(rgba, w, h, { invert = false, threshold = null, minSpeck = 6 } = {}) {
  const dark = darkness(rgba, w, h, invert);
  const o = otsu(dark);
  const thr = threshold ?? o.thr;
  const contrast = Math.max(0.05, o.highMean - o.lowMean);
  const band = 0.25 * contrast;
  const T = new Float32Array(w * h);
  const ink = new Uint8Array(w * h);
  for (let i = 0; i < T.length; i++) {
    const t = (dark[i] - thr) / (2 * band) + 0.5;
    T[i] = t <= 0 ? 0 : t >= 1 ? 1 : t;
    ink[i] = dark[i] > thr ? 1 : 0;
  }
  // Remove specks of ink and fill pinholes in lines.
  const cc = components(ink, w, h);
  for (let i = 0; i < ink.length; i++) {
    if (ink[i] && cc.sizes[cc.labels[i]] < minSpeck) { ink[i] = 0; T[i] = 0; }
  }
  const holes = new Uint8Array(w * h);
  for (let i = 0; i < ink.length; i++) holes[i] = ink[i] ? 0 : 1;
  const hc = components(holes, w, h);
  for (let i = 0; i < ink.length; i++) {
    if (!ink[i] && hc.sizes[hc.labels[i]] < Math.min(minSpeck, 4)) { ink[i] = 1; T[i] = 1; }
  }
  return { T, ink, thr, contrast };
}
