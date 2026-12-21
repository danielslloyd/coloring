// Votes -> what the stroke fitter traces, keeping "a line belongs here" apart from "the line
// is this thick":
//
// - Where lines go: every border method draws its own edges on one canvas, each counted by
//   its weight (times its strength there). Traces a pixel or two apart are blurred together
//   and thinned to one centerline, so they become one line rather than a wide band.
// - How much each line matters: the loss weight along a line is the weight of the methods
//   that drew it (× "loss weight per unit") × importance. Every traced line is in the
//   target; a line few methods drew carries little weight, so the fitter leaves it out
//   when a stroke costs more (the Simplicity slider) than the line is worth. Extra ink where
//   no method drew anything costs 1 per pixel.
// - Thickness: from the image itself, not the votes: color contrast across the line times
//   importance, between the thin and bold border widths. The target is that centerline
//   drawn at that width, so one stroke of the right width covers it exactly, and stacking
//   strokes to fill a wide band never pays.

import { blur, gradientMagnitude } from './methods.js';
import { components } from './raster.js';
import { thin } from './skeleton.js';

/**
 * @param {Float32Array} votes summed weighted traces
 * @param {Uint8ClampedArray} rgba the image, for contrast
 * @param {{tolerance?:number, importance?:Float32Array, minWidth?:number, maxWidth?:number, floor?:number, boost?:number}} opts
 * @returns {{T: Float32Array, ink: Uint8Array, Wt: Float32Array, center: Uint8Array, conf: Float32Array, width: Float32Array}}
 */
export function voteTarget(votes, rgba, W, H, opts = {}) {
  const N = W * H, scale = Math.sqrt(N) / 800;
  const minW = opts.minWidth ?? 1.5 * scale, maxW = opts.maxWidth ?? 6 * scale;
  const floor = opts.floor ?? 0.3, boost = opts.boost ?? 0.75;
  // How far apart two methods' lines can be and still count as one line (split the difference).
  const sigma = Math.max(0.5, (opts.tolerance ?? 1.5) / 2 * scale);

  // Blurring a one-pixel line of height 1 lowers its peak; divide that back out so the
  // ridge reads in votes.
  const probe = new Float32Array(9 * 9);
  for (let y = 0; y < 9; y++) probe[y * 9 + 4] = 1;
  const peak = blur(probe, 9, 9, sigma)[4 * 9 + 4] || 1;
  const conf = blur(votes, W, H, sigma);
  for (let i = 0; i < N; i++) conf[i] /= peak;

  // Centerline: the ridge of the blurred traces: pixels at least as high as both neighbors
  // across some direction (and higher than one), above a small noise floor, thinned to one
  // pixel. Unlike thinning a thresholded area, this never turns a wide textured patch into a
  // web of made-up lines.
  const imp = opts.importance;
  const ridge = new Uint8Array(N);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x, v = conf[i];
    if (v < floor) continue;
    for (const o of [1, W, W + 1, W - 1]) {
      const a = conf[i - o], b = conf[i + o];
      if (v >= a && v >= b && (v > a || v > b)) { ridge[i] = 1; break; }
    }
  }
  const center = thin(ridge, W, H);
  const { labels, sizes } = components(center, W, H);
  const minLen = Math.max(3, Math.round(4 * scale));
  for (let i = 0; i < N; i++) if (center[i] && sizes[labels[i]] < minLen) center[i] = 0;

  // Thickness from contrast and importance.
  const g = gradientMagnitude(rgba, W, H, Math.max(1, scale));
  const sorted = Float32Array.from(g.filter((_, i) => i % 7 === 0)).sort();
  const ref = sorted[Math.floor(sorted.length * 0.95)] || 1e-6;
  const width = new Float32Array(N);
  const T = new Float32Array(N), Wt = new Float32Array(N).fill(1);
  for (let i = 0; i < N; i++) {
    if (!center[i]) continue;
    // Strongest contrast within a pixel of the centerline (edges sit between pixels).
    const x = i % W, y = (i / W) | 0;
    let c = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < W && yy < H) c = Math.max(c, g[yy * W + xx]);
    }
    const s = Math.pow(Math.min(1, c / ref), 0.7) * (imp ? 0.4 + 0.6 * imp[i] : 1);
    const w = minW + (maxW - minW) * s;
    width[i] = w;
    // Draw the disk, and weight the pixels it covers by the methods' weight there.
    const r = w / 2 + 1, wt = Math.max(0.05, boost * conf[i] * (imp ? 0.25 + 0.75 * imp[i] : 1));
    const x0 = Math.max(0, Math.floor(x + 0.5 - r)), x1 = Math.min(W - 1, Math.ceil(x + 0.5 + r));
    const y0 = Math.max(0, Math.floor(y + 0.5 - r)), y1 = Math.min(H - 1, Math.ceil(y + 0.5 + r));
    for (let yy = y0; yy <= y1; yy++) for (let xx = x0; xx <= x1; xx++) {
      const d = Math.hypot(xx - x, yy - y);
      const cov = Math.min(1, Math.max(0, w / 2 - d + 0.5));
      if (cov <= 0) continue;
      const j = yy * W + xx;
      if (cov > T[j]) { T[j] = cov; Wt[j] = wt; } else if (cov === T[j] && wt > Wt[j]) Wt[j] = wt;
    }
  }
  const ink = new Uint8Array(N);
  for (let i = 0; i < N; i++) ink[i] = T[i] > 0.5 ? 1 : 0;
  return { T, ink, Wt, center, conf, width };
}
