// Import stroked SVG geometry straight into the stroke-graph model (no rasterizing and tracing).
// Runs on the main thread because it uses the browser to resolve transforms and CSS styles.

const SKIP = new Set(['defs', 'clipPath', 'mask', 'symbol', 'marker', 'pattern', 'linearGradient', 'radialGradient', 'filter', 'title', 'desc', 'metadata', 'style', 'script']);
const SHAPES = new Set(['path', 'line', 'polyline', 'polygon', 'rect', 'circle', 'ellipse']);

/** Width and height an SVG wants to be drawn at, from width/height or the viewBox. */
export function svgSize(text) {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const svg = doc.documentElement;
  if (!svg || svg.nodeName !== 'svg') return null;
  const vb = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
  const num = (v) => { const n = parseFloat(v); return v && !String(v).includes('%') && n > 0 ? n : 0; };
  let w = num(svg.getAttribute('width')), h = num(svg.getAttribute('height'));
  if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
    if (!w && !h) { w = vb[2]; h = vb[3]; } else if (!w) w = h * vb[2] / vb[3]; else if (!h) h = w * vb[3] / vb[2];
  }
  return { w: w || 1024, h: h || 1024 };
}

/** Same SVG with explicit width and height, so every browser rasterizes it at a known size. */
export function withSize(text, w, h) {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const svg = doc.documentElement;
  svg.setAttribute('width', w);
  svg.setAttribute('height', h);
  return new XMLSerializer().serializeToString(doc);
}

// ---------- path data ----------

/** Arc flags may be written without separators ("a5 5 0 01 10 0"), so read them digit by digit. */
function tokenizeArcAware(d) {
  const toks = [];
  let i = 0, cmd = '', argIdx = 0;
  const num = /^[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/;
  while (i < d.length) {
    const ch = d[i];
    if (/[\s,]/.test(ch)) { i++; continue; }
    if (/[MmLlHhVvCcSsQqTtAaZz]/.test(ch)) { toks.push(ch); cmd = ch; argIdx = 0; i++; continue; }
    if ((cmd === 'a' || cmd === 'A') && (argIdx % 7 === 3 || argIdx % 7 === 4) && (ch === '0' || ch === '1')) {
      toks.push(ch === '1' ? 1 : 0); argIdx++; i++; continue;
    }
    const m = num.exec(d.slice(i));
    if (!m) { i++; continue; }
    toks.push(parseFloat(m[0])); argIdx++; i += m[0].length;
  }
  return toks;
}

function arcToCubics(x1, y1, rx, ry, phi, fa, fs, x2, y2) {
  if (rx === 0 || ry === 0 || (x1 === x2 && y1 === y2)) return [[x1, y1, x1, y1, x2, y2, x2, y2]];
  rx = Math.abs(rx); ry = Math.abs(ry);
  const cp = Math.cos(phi), sp = Math.sin(phi);
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const x1p = cp * dx + sp * dy, y1p = -sp * dx + cp * dy;
  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) { const s = Math.sqrt(lam); rx *= s; ry *= s; }
  const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  let co = Math.sqrt(Math.max(0, num / den));
  if (fa === fs) co = -co;
  const cxp = co * rx * y1p / ry, cyp = -co * ry * x1p / rx;
  const cx = cp * cxp - sp * cyp + (x1 + x2) / 2, cy = sp * cxp + cp * cyp + (y1 + y2) / 2;
  const ang = (ux, uy, vx, vy) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const t1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dt = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!fs && dt > 0) dt -= 2 * Math.PI; else if (fs && dt < 0) dt += 2 * Math.PI;
  const n = Math.max(1, Math.ceil(Math.abs(dt) / (Math.PI / 2) - 1e-9));
  const step = dt / n, k = (4 / 3) * Math.tan(step / 4);
  const pt = (t) => [cx + rx * Math.cos(t) * cp - ry * Math.sin(t) * sp, cy + rx * Math.cos(t) * sp + ry * Math.sin(t) * cp];
  const dv = (t) => [-rx * Math.sin(t) * cp - ry * Math.cos(t) * sp, -rx * Math.sin(t) * sp + ry * Math.cos(t) * cp];
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = t1 + i * step, b = a + step;
    const p0 = i === 0 ? [x1, y1] : pt(a), p3 = i === n - 1 ? [x2, y2] : pt(b);
    const d0 = dv(a), d3 = dv(b);
    out.push([p0[0], p0[1], p0[0] + k * d0[0], p0[1] + k * d0[1], p3[0] - k * d3[0], p3[1] - k * d3[1], p3[0], p3[1]]);
  }
  return out;
}

const lineC = (x0, y0, x1, y1) => [x0, y0, x0 + (x1 - x0) / 3, y0 + (y1 - y0) / 3, x0 + 2 * (x1 - x0) / 3, y0 + 2 * (y1 - y0) / 3, x1, y1];

/**
 * Parse SVG path data into subpaths of cubics.
 * @returns {{cubics:number[][], closed:boolean}[]}
 */
export function parsePath(d) {
  const t = tokenizeArcAware(d);
  const subs = [];
  let cur = null;
  let x = 0, y = 0, sx = 0, sy = 0, cmd = '';
  let lastC = null, lastQ = null; // reflected control points for S/T
  let i = 0;
  const nextNum = () => (typeof t[i] === 'number' ? t[i++] : NaN);
  const start = (nx, ny) => { cur = { cubics: [], closed: false }; subs.push(cur); x = sx = nx; y = sy = ny; };
  const add = (c) => { if (!cur) start(c[0], c[1]); cur.cubics.push(c); x = c[6]; y = c[7]; };
  while (i < t.length) {
    if (typeof t[i] === 'string') cmd = t[i++];
    else if (!cmd) { i++; continue; }
    const rel = cmd === cmd.toLowerCase();
    const C = cmd.toUpperCase();
    const ox = rel ? x : 0, oy = rel ? y : 0;
    if (C === 'Z') {
      if (cur) {
        if (Math.hypot(x - sx, y - sy) > 1e-9) cur.cubics.push(lineC(x, y, sx, sy));
        cur.closed = true;
      }
      x = sx; y = sy; cur = null; lastC = lastQ = null;
      continue;
    }
    if (C === 'M') {
      const nx = nextNum() + ox, ny = nextNum() + oy;
      if (isNaN(nx) || isNaN(ny)) break;
      start(nx, ny);
      cmd = rel ? 'l' : 'L'; // following pairs are implicit line-tos
      lastC = lastQ = null;
      continue;
    }
    if (!cur) start(x, y);
    if (C === 'L') {
      const nx = nextNum() + ox, ny = nextNum() + oy; if (isNaN(ny)) break;
      add(lineC(x, y, nx, ny)); lastC = lastQ = null;
    } else if (C === 'H') {
      const nx = nextNum() + ox; if (isNaN(nx)) break;
      add(lineC(x, y, nx, y)); lastC = lastQ = null;
    } else if (C === 'V') {
      const ny = nextNum() + oy; if (isNaN(ny)) break;
      add(lineC(x, y, x, ny)); lastC = lastQ = null;
    } else if (C === 'C') {
      const a = [nextNum() + ox, nextNum() + oy, nextNum() + ox, nextNum() + oy, nextNum() + ox, nextNum() + oy];
      if (a.some(isNaN)) break;
      add([x, y, ...a]); lastC = [a[2], a[3]]; lastQ = null;
    } else if (C === 'S') {
      const a = [nextNum() + ox, nextNum() + oy, nextNum() + ox, nextNum() + oy];
      if (a.some(isNaN)) break;
      const c1 = lastC ? [2 * x - lastC[0], 2 * y - lastC[1]] : [x, y];
      add([x, y, c1[0], c1[1], ...a]); lastC = [a[0], a[1]]; lastQ = null;
    } else if (C === 'Q') {
      const a = [nextNum() + ox, nextNum() + oy, nextNum() + ox, nextNum() + oy];
      if (a.some(isNaN)) break;
      add([x, y, x + 2 / 3 * (a[0] - x), y + 2 / 3 * (a[1] - y), a[2] + 2 / 3 * (a[0] - a[2]), a[3] + 2 / 3 * (a[1] - a[3]), a[2], a[3]]);
      lastQ = [a[0], a[1]]; lastC = null;
    } else if (C === 'T') {
      const a = [nextNum() + ox, nextNum() + oy];
      if (a.some(isNaN)) break;
      const q = lastQ ? [2 * x - lastQ[0], 2 * y - lastQ[1]] : [x, y];
      add([x, y, x + 2 / 3 * (q[0] - x), y + 2 / 3 * (q[1] - y), a[0] + 2 / 3 * (q[0] - a[0]), a[1] + 2 / 3 * (q[1] - a[1]), a[0], a[1]]);
      lastQ = q; lastC = null;
    } else if (C === 'A') {
      const rx = nextNum(), ry = nextNum(), rot = nextNum(), fa = nextNum(), fs = nextNum();
      const nx = nextNum() + ox, ny = nextNum() + oy;
      if ([rx, ry, rot, fa, fs, nx, ny].some(isNaN)) break;
      for (const c of arcToCubics(x, y, rx, ry, rot * Math.PI / 180, fa ? 1 : 0, fs ? 1 : 0, nx, ny)) add(c);
      lastC = lastQ = null;
    } else {
      i++;
    }
  }
  return subs.filter((s) => s.cubics.length);
}

// ---------- shapes ----------

function shapeToPath(el) {
  const n = (a) => parseFloat(el.getAttribute(a)) || 0;
  switch (el.nodeName) {
    case 'path': return el.getAttribute('d') || '';
    case 'line': return `M${n('x1')},${n('y1')}L${n('x2')},${n('y2')}`;
    case 'polyline':
    case 'polygon': {
      const p = (el.getAttribute('points') || '').trim().split(/[\s,]+/).map(Number);
      if (p.length < 4) return '';
      let d = `M${p[0]},${p[1]}`;
      for (let i = 2; i + 1 < p.length; i += 2) d += `L${p[i]},${p[i + 1]}`;
      return el.nodeName === 'polygon' ? d + 'Z' : d;
    }
    case 'rect': {
      const x = n('x'), y = n('y'), w = n('width'), h = n('height');
      if (w <= 0 || h <= 0) return '';
      let rx = el.hasAttribute('rx') ? n('rx') : n('ry'), ry = el.hasAttribute('ry') ? n('ry') : rx;
      rx = Math.min(rx, w / 2); ry = Math.min(ry, h / 2);
      if (rx <= 0 || ry <= 0) return `M${x},${y}H${x + w}V${y + h}H${x}Z`;
      return `M${x + rx},${y}H${x + w - rx}A${rx},${ry} 0 0 1 ${x + w},${y + ry}V${y + h - ry}A${rx},${ry} 0 0 1 ${x + w - rx},${y + h}` +
        `H${x + rx}A${rx},${ry} 0 0 1 ${x},${y + h - ry}V${y + ry}A${rx},${ry} 0 0 1 ${x + rx},${y}Z`;
    }
    case 'circle':
    case 'ellipse': {
      const cx = n('cx'), cy = n('cy');
      const rx = el.nodeName === 'circle' ? n('r') : n('rx'), ry = el.nodeName === 'circle' ? n('r') : n('ry');
      if (rx <= 0 || ry <= 0) return '';
      return `M${cx + rx},${cy}A${rx},${ry} 0 0 1 ${cx},${cy + ry}A${rx},${ry} 0 0 1 ${cx - rx},${cy}A${rx},${ry} 0 0 1 ${cx},${cy - ry}A${rx},${ry} 0 0 1 ${cx + rx},${cy}Z`;
    }
  }
  return '';
}

/**
 * Read stroked geometry from SVG text and build a model in working-canvas pixels (W x H).
 * Filled shapes without a stroke can't be turned into center lines directly, so they are only counted;
 * the caller falls back to rasterizing and tracing when there is no stroked geometry.
 * @returns {{model: object, stroked: number, filled: number}}
 */
export function importSVG(text, W, H) {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const src = doc.documentElement;
  if (!src || src.nodeName !== 'svg') throw new Error('Not an SVG file.');
  // Mount a copy at the working size so the browser resolves viewBox, transforms and CSS for us.
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-100000px;top:0;opacity:0;pointer-events:none';
  const svg = document.importNode(src, true);
  svg.setAttribute('width', W);
  svg.setAttribute('height', H);
  host.appendChild(svg);
  document.body.appendChild(host);
  const nodes = [], strokes = [];
  const grid = new Map();
  const nodeAt = (x, y) => {
    // Points within half a pixel are the same node, so touching lines stay connected.
    const gx = Math.round(x * 2), gy = Math.round(y * 2);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const id = grid.get((gx + dx) + ',' + (gy + dy));
      if (id !== undefined && Math.hypot(nodes[id][0] - x, nodes[id][1] - y) <= 0.5) return id;
    }
    const id = nodes.length;
    nodes.push([x, y]);
    grid.set(gx + ',' + gy, id);
    return id;
  };
  let stroked = 0, filled = 0;
  try {
    // Element user space -> screen, then screen -> pixels of the mounted W x H viewport (viewBox included).
    const box = svg.getBoundingClientRect();
    const toViewport = new DOMMatrix().translate(-box.left, -box.top);
    const walk = (el) => {
      for (const child of el.children) {
        if (SKIP.has(child.nodeName)) continue;
        if (SHAPES.has(child.nodeName)) handle(child); else walk(child);
      }
    };
    const handle = (el) => {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return;
      const hasStroke = cs.stroke && cs.stroke !== 'none' && parseFloat(cs.strokeWidth) > 0 && parseFloat(cs.strokeOpacity ?? 1) > 0;
      if (!hasStroke) { if (cs.fill && cs.fill !== 'none') filled++; return; }
      const d = shapeToPath(el);
      if (!d) return;
      const m = toViewport.multiply(DOMMatrix.fromMatrix(el.getScreenCTM()));
      const scale = Math.sqrt(Math.abs(m.a * m.d - m.b * m.c));
      const w = Math.max(0.5, parseFloat(cs.strokeWidth) * scale);
      const tp = (x, y) => [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f];
      for (const sub of parsePath(d)) {
        let cubics = sub.cubics.map((c) => {
          const p = [tp(c[0], c[1]), tp(c[2], c[3]), tp(c[4], c[5]), tp(c[6], c[7])];
          return p.flat();
        }).filter((c) => Math.hypot(c[6] - c[0], c[7] - c[1]) + Math.hypot(c[2] - c[0], c[3] - c[1]) + Math.hypot(c[4] - c[6], c[5] - c[7]) > 1e-3);
        // A single cubic that closes on itself is split so each stroke joins two different points.
        cubics = cubics.flatMap((c) => (Math.hypot(c[6] - c[0], c[7] - c[1]) < 0.5 ? splitHalf(c) : [c]));
        for (const c of cubics) {
          const a = nodeAt(c[0], c[1]), b = nodeAt(c[6], c[7]);
          strokes.push({ a, b, c: [c[2], c[3], c[4], c[5]], w, cls: 0 });
          stroked++;
        }
      }
    };
    walk(svg);
  } finally {
    host.remove();
  }
  return { model: { nodes, strokes, widthMode: 'free', classW: [] }, stroked, filled };
}

function splitHalf(c) {
  const l = (a, b) => (a + b) / 2;
  const x01 = l(c[0], c[2]), y01 = l(c[1], c[3]), x12 = l(c[2], c[4]), y12 = l(c[3], c[5]), x23 = l(c[4], c[6]), y23 = l(c[5], c[7]);
  const xa = l(x01, x12), ya = l(y01, y12), xb = l(x12, x23), yb = l(y12, y23), xm = l(xa, xb), ym = l(ya, yb);
  return [[c[0], c[1], x01, y01, xa, ya, xm, ym], [xm, ym, xb, yb, x23, y23, c[6], c[7]]];
}
