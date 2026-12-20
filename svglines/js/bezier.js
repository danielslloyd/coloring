// Cubic Bézier helpers. A cubic is a flat array [x0,y0, x1,y1, x2,y2, x3,y3].

export function point(c, t) {
  const mt = 1 - t, a = mt * mt * mt, b = 3 * t * mt * mt, d = 3 * t * t * mt, e = t * t * t;
  return [a * c[0] + b * c[2] + d * c[4] + e * c[6], a * c[1] + b * c[3] + d * c[5] + e * c[7]];
}

export function deriv(c, t) {
  const mt = 1 - t, a = 3 * mt * mt, b = 6 * mt * t, d = 3 * t * t;
  return [
    a * (c[2] - c[0]) + b * (c[4] - c[2]) + d * (c[6] - c[4]),
    a * (c[3] - c[1]) + b * (c[5] - c[3]) + d * (c[7] - c[5]),
  ];
}

function deriv2(c, t) {
  const mt = 1 - t;
  return [
    6 * mt * (c[4] - 2 * c[2] + c[0]) + 6 * t * (c[6] - 2 * c[4] + c[2]),
    6 * mt * (c[5] - 2 * c[3] + c[1]) + 6 * t * (c[7] - 2 * c[5] + c[3]),
  ];
}

/** de Casteljau split at t. */
export function split(c, t) {
  const lerp = (a, b) => a + (b - a) * t;
  const x01 = lerp(c[0], c[2]), y01 = lerp(c[1], c[3]);
  const x12 = lerp(c[2], c[4]), y12 = lerp(c[3], c[5]);
  const x23 = lerp(c[4], c[6]), y23 = lerp(c[5], c[7]);
  const xa = lerp(x01, x12), ya = lerp(y01, y12);
  const xb = lerp(x12, x23), yb = lerp(y12, y23);
  const xm = lerp(xa, xb), ym = lerp(ya, yb);
  return [
    [c[0], c[1], x01, y01, xa, ya, xm, ym],
    [xm, ym, xb, yb, x23, y23, c[6], c[7]],
  ];
}

/** Upper bound on arc length: control polygon length. */
export function polyLength(c) {
  return Math.hypot(c[2] - c[0], c[3] - c[1]) + Math.hypot(c[4] - c[2], c[5] - c[3]) + Math.hypot(c[6] - c[4], c[7] - c[5]);
}

/** Sample n+1 points (t = 0..1 evenly). Returns {xs, ys, ts}. */
export function sample(c, n) {
  const xs = new Float64Array(n + 1), ys = new Float64Array(n + 1), ts = new Float64Array(n + 1);
  for (let j = 0; j <= n; j++) {
    const t = j / n, mt = 1 - t;
    const a = mt * mt * mt, b = 3 * t * mt * mt, d = 3 * t * t * mt, e = t * t * t;
    xs[j] = a * c[0] + b * c[2] + d * c[4] + e * c[6];
    ys[j] = a * c[1] + b * c[3] + d * c[5] + e * c[7];
    ts[j] = t;
  }
  return { xs, ys, ts };
}

export function line(x0, y0, x1, y1) {
  return [x0, y0, x0 + (x1 - x0) / 3, y0 + (y1 - y0) / 3, x0 + 2 * (x1 - x0) / 3, y0 + 2 * (y1 - y0) / 3, x1, y1];
}

function norm(x, y) {
  const l = Math.hypot(x, y);
  return l > 1e-9 ? [x / l, y / l] : [0, 0];
}

/** Light smoothing of a pixel chain to remove staircase noise; endpoints stay fixed. */
export function smoothChain(pts, passes = 2) {
  let p = pts.map((q) => [q[0], q[1]]);
  for (let s = 0; s < passes; s++) {
    const q = p.map((r) => [r[0], r[1]]);
    for (let i = 1; i < p.length - 1; i++) {
      q[i][0] = 0.25 * p[i - 1][0] + 0.5 * p[i][0] + 0.25 * p[i + 1][0];
      q[i][1] = 0.25 * p[i - 1][1] + 0.5 * p[i][1] + 0.25 * p[i + 1][1];
    }
    p = q;
  }
  return p;
}

function chordParams(pts) {
  const u = [0];
  for (let i = 1; i < pts.length; i++) u.push(u[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const L = u[u.length - 1] || 1;
  return u.map((v) => v / L);
}

function leastSquares(pts, u, t1, t2) {
  const n = pts.length;
  const p0 = pts[0], p3 = pts[n - 1];
  let c00 = 0, c01 = 0, c11 = 0, x0 = 0, x1 = 0;
  for (let i = 0; i < n; i++) {
    const t = u[i], mt = 1 - t;
    const b0 = mt * mt * mt, b1 = 3 * t * mt * mt, b2 = 3 * t * t * mt, b3 = t * t * t;
    const a1 = [t1[0] * b1, t1[1] * b1], a2 = [t2[0] * b2, t2[1] * b2];
    c00 += a1[0] * a1[0] + a1[1] * a1[1];
    c01 += a1[0] * a2[0] + a1[1] * a2[1];
    c11 += a2[0] * a2[0] + a2[1] * a2[1];
    const tx = pts[i][0] - (p0[0] * (b0 + b1) + p3[0] * (b2 + b3));
    const ty = pts[i][1] - (p0[1] * (b0 + b1) + p3[1] * (b2 + b3));
    x0 += a1[0] * tx + a1[1] * ty;
    x1 += a2[0] * tx + a2[1] * ty;
  }
  const det = c00 * c11 - c01 * c01;
  const seg = Math.hypot(p3[0] - p0[0], p3[1] - p0[1]);
  let al = det !== 0 ? (x0 * c11 - x1 * c01) / det : 0;
  let ar = det !== 0 ? (c00 * x1 - c01 * x0) / det : 0;
  const eps = 1e-6 * seg;
  if (!(al > eps) || !(ar > eps) || al > 3 * seg + 4 || ar > 3 * seg + 4) al = ar = seg / 3;
  return [p0[0], p0[1], p0[0] + t1[0] * al, p0[1] + t1[1] * al, p3[0] + t2[0] * ar, p3[1] + t2[1] * ar, p3[0], p3[1]];
}

function maxError(c, pts, u) {
  let max = 0, idx = (pts.length / 2) | 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const q = point(c, u[i]);
    const d = (q[0] - pts[i][0]) ** 2 + (q[1] - pts[i][1]) ** 2;
    if (d > max) { max = d; idx = i; }
  }
  return { err: Math.sqrt(max), idx };
}

function reparam(c, pts, u) {
  return u.map((t, i) => {
    const q = point(c, t), d1 = deriv(c, t), d2 = deriv2(c, t);
    const dx = q[0] - pts[i][0], dy = q[1] - pts[i][1];
    const num = dx * d1[0] + dy * d1[1];
    const den = d1[0] * d1[0] + d1[1] * d1[1] + dx * d2[0] + dy * d2[1];
    if (Math.abs(den) < 1e-12) return t;
    const nt = t - num / den;
    return nt < 0 ? 0 : nt > 1 ? 1 : nt;
  });
}

export function endTangents(pts, look = 4) {
  const n = pts.length;
  const k = Math.min(look, n - 1);
  let t1 = norm(pts[k][0] - pts[0][0], pts[k][1] - pts[0][1]);
  let t2 = norm(pts[n - 1 - k][0] - pts[n - 1][0], pts[n - 1 - k][1] - pts[n - 1][1]);
  if (!t1[0] && !t1[1]) t1 = norm(pts[n - 1][0] - pts[0][0], pts[n - 1][1] - pts[0][1]);
  if (!t2[0] && !t2[1]) t2 = [-t1[0], -t1[1]];
  return [t1, t2];
}

/**
 * Fit one cubic to points with fixed end points and given unit end tangents
 * (t1 points into the curve at the start, t2 points into the curve at the end).
 */
export function fitCubic(pts, t1, t2) {
  if (pts.length === 2) {
    const c = line(pts[0][0], pts[0][1], pts[1][0], pts[1][1]);
    return { c, err: 0, idx: 1 };
  }
  let u = chordParams(pts);
  let c = leastSquares(pts, u, t1, t2);
  let e = maxError(c, pts, u);
  for (let it = 0; it < 6; it++) {
    u = reparam(c, pts, u);
    const c2 = leastSquares(pts, u, t1, t2);
    const e2 = maxError(c2, pts, u);
    if (e2.err >= e.err) break;
    c = c2; e = e2;
  }
  return { c, err: e.err, idx: e.idx };
}

/** Fit a chain of points with as few cubics as needed for max error <= tol. */
export function fitPath(pts, tol, t1, t2) {
  if (pts.length < 2) return [];
  if (!t1) [t1, t2] = endTangents(pts);
  const { c, err, idx } = fitCubic(pts, t1, t2);
  if (err <= tol || pts.length < 4) return [c];
  const i = Math.max(1, Math.min(pts.length - 2, idx));
  const tc = norm(pts[i - 1][0] - pts[i + 1][0], pts[i - 1][1] - pts[i + 1][1]);
  const left = pts.slice(0, i + 1), right = pts.slice(i);
  const lt = endTangents(left), rt = endTangents(right);
  // Use a smooth tangent at the split unless the chain has a clear corner there.
  const corner = (lt[1][0] * rt[0][0] + lt[1][1] * rt[0][1]) > -0.5;
  return [
    ...fitPath(left, tol, t1, corner ? lt[1] : tc),
    ...fitPath(right, tol, corner ? rt[0] : [-tc[0], -tc[1]], t2),
  ];
}
