// Brush editor for a fitted stroke model.
//
// Tools
//   Draw      freehand line, fitted to Béziers; ends snap onto nearby points or lines
//   Move      drag a point (its curves follow) or grab a curve anywhere and bend it
//   Erase     brush away curves; the fitter won't re-add lines there
//   Make cell paint an area that should be one cell: lines inside it go, open ends around it are closed
//   Line here draw where a border belongs (color images): it joins the border traces
//   No line   paint where no border belongs (color images): traces there are dropped
//   Simplify  paint areas that should get fewer, smoother curves, then they re-fit
//   Detail    paint areas that should keep more detail, then they re-fit
//             (on color images both also lower or raise importance there)
// Hand-made or hand-moved curves are "locked": later re-fits never move or remove them.

import * as Bz from './bezier.js';

const TOOLS = [
  ['draw', 'Draw', 'D'], ['move', 'Move', 'M'], ['erase', 'Erase', 'E'],
  ['cell', 'Make cell', 'C'], ['line', 'Line here', 'L'], ['noline', 'No line', 'N'],
  ['simplify', 'Simplify', 'S'], ['detail', 'Detail', 'A'],
];
const GROUPS = [
  ['Lines', ['draw', 'move', 'erase', 'cell'], ''],
  ['Borders', ['line', 'noline'], 'ed-borders'],
  ['Importance', ['simplify', 'detail'], 'ed-imp'],
];
const BRUSHED = ['erase', 'cell', 'noline', 'simplify', 'detail'];
const SIMPLIFY_MULT = 8, DETAIL_MULT = 0.12;
const NS = 'http://www.w3.org/2000/svg';

const clone = (m) => ({
  nodes: m.nodes.map((n) => [n[0], n[1]]),
  strokes: m.strokes.map((s) => ({ ...s, c: s.c.slice() })),
  widthMode: m.widthMode, classW: (m.classW || []).slice(),
});

export class Editor {
  /**
   * @param {HTMLElement} root container to build the editor in
   * @param {{onChange:(model)=>void, onRefit:(model, lambdaMap, suppressMap, retarget:boolean)=>void}} hooks
   * onRefit's retarget: the border or importance brushes changed, so the fit target must be rebuilt.
   */
  constructor(root, hooks) {
    this.root = root;
    this.hooks = hooks;
    this.model = null;
    this.tool = 'draw';
    this.history = []; this.future = [];
    this.colorMode = false;
    this.brushVer = 0;
    this.build();
  }

  // ---------- UI ----------

  build() {
    const r = this.root;
    r.innerHTML = `
      <div class="ed-bar">
        <div class="ed-tools">${GROUPS.map(([g, ids, cls]) => `<span class="ed-group ${cls}"><span class="ed-gname">${g}</span>${ids.map((id) => {
          const [, label, key] = TOOLS.find((t) => t[0] === id);
          return `<button type="button" data-tool="${id}" title="${label} (${key})">${label}</button>`;
        }).join('')}</span>`).join('')}</div>
        <label>Brush <input type="range" class="ed-brush" min="2" max="80" value="16"></label>
        <label>Line width <input type="number" class="ed-lw" min="0.5" step="0.5" value="3"></label>
        <button type="button" class="ed-undo" title="Undo (Ctrl+Z)">Undo</button>
        <button type="button" class="ed-redo" title="Redo (Ctrl+Shift+Z)">Redo</button>
        <button type="button" class="ed-clear" title="Clear painted marks: line here, no line, simplify, detail and erase">Clear marks</button>
        <label class="inline"><input type="checkbox" class="ed-bg" checked> Original</label>
        <label class="inline"><input type="checkbox" class="ed-marks" checked> Marks</label>
        <label class="inline"><input type="checkbox" class="ed-pts"> Points</label>
      </div>
      <div class="ed-hint"></div>
      <div class="ed-stage">
        <canvas class="ed-bgc"></canvas>
        <canvas class="ed-mask"></canvas>
        <svg class="ed-svg" xmlns="${NS}"><g class="ed-lines" fill="none" stroke-linecap="round" stroke-linejoin="round"></g><g class="ed-nodes"></g><path class="ed-live" fill="none"/><circle class="ed-cursor" r="0"/></svg>
      </div>`;
    const $ = (sel) => r.querySelector(sel);
    this.el = {
      stage: $('.ed-stage'), bg: $('.ed-bgc'), mask: $('.ed-mask'), svg: $('.ed-svg'), lines: $('.ed-lines'),
      nodes: $('.ed-nodes'), live: $('.ed-live'), cursor: $('.ed-cursor'), hint: $('.ed-hint'),
      brush: $('.ed-brush'), lw: $('.ed-lw'), showBg: $('.ed-bg'), showMarks: $('.ed-marks'), showPts: $('.ed-pts'),
    };
    r.querySelectorAll('[data-tool]').forEach((b) => b.addEventListener('click', () => this.setTool(b.dataset.tool)));
    $('.ed-undo').addEventListener('click', () => this.undo());
    $('.ed-redo').addEventListener('click', () => this.redo());
    $('.ed-clear').addEventListener('click', () => this.clearMarks());
    this.el.showBg.addEventListener('change', () => { this.el.bg.style.visibility = this.el.showBg.checked ? '' : 'hidden'; });
    this.el.showMarks.addEventListener('change', () => { this.el.mask.style.visibility = this.el.showMarks.checked ? '' : 'hidden'; });
    this.el.showPts.addEventListener('change', () => this.renderNodes());
    const svg = this.el.svg;
    svg.addEventListener('pointerdown', (e) => this.down(e));
    svg.addEventListener('pointermove', (e) => this.move(e));
    svg.addEventListener('pointerup', (e) => this.up(e));
    svg.addEventListener('pointercancel', (e) => this.up(e));
    svg.addEventListener('pointerleave', () => this.el.cursor.setAttribute('r', 0));
    window.addEventListener('keydown', (e) => {
      if (!this.model || /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName)) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? this.redo() : this.undo(); return; }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); this.redo(); return; }
      const t = TOOLS.find(([, , k]) => k.toLowerCase() === e.key.toLowerCase());
      if (t && !e.ctrlKey && !e.metaKey && !e.altKey && (this.colorMode || !['line', 'noline'].includes(t[0]))) this.setTool(t[0]);
    });
    this.setColorMode(false);
    this.setTool('draw');
  }

  /** Color images get the border brushes, and Simplify/Detail paint importance. */
  setColorMode(on) {
    this.colorMode = on;
    this.root.querySelector('.ed-borders').classList.toggle('hidden', !on);
    this.root.querySelector('.ed-imp .ed-gname').textContent = on ? 'Importance' : 'Detail';
    if (!on && ['line', 'noline'].includes(this.tool)) this.setTool('draw');
    else if (this.el.hint) this.setTool(this.tool);
  }

  /** A new image: forget the border and importance brushes. */
  resetBrushes() { this.lineMap = null; this.impMap = null; }

  setTool(id) {
    this.tool = id;
    this.root.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === id));
    const hints = {
      draw: 'Draw a line. Its ends snap onto nearby points or lines, so it closes shapes.',
      move: 'Drag a point to move it, or grab a curve anywhere to bend it.',
      erase: 'Brush over curves to delete them. Re-fits won\'t bring them back.',
      cell: 'Paint an area that should be one cell: lines inside it are removed and open ends around it are joined.',
      line: 'Draw where a border belongs. It joins the border traces, weighted by "Your Line here lines" under Borders, and the drawing re-fits.',
      noline: 'Paint where no border belongs. Curves there are cut away, traces there are dropped and ink there costs more, then the drawing re-fits.',
      simplify: this.colorMode
        ? 'Paint where detail matters less. Importance drops there (the "Your brush" part) and the area gets fewer, smoother curves.'
        : 'Paint where you want fewer, smoother curves. That area re-fits when you let go.',
      detail: this.colorMode
        ? 'Paint where detail matters. Importance rises there (the "Your brush" part) and the area keeps more curves.'
        : 'Paint where you want more detail kept. That area re-fits when you let go.',
    };
    this.el.hint.textContent = hints[id];
    this.renderNodes();
  }

  /**
   * Show a model. `fresh` (a new image or a fit from scratch) clears history and marks;
   * otherwise this is a re-fit of the current drawing and edits so far are kept.
   */
  load(model, W, H, bgCanvas, fresh) {
    const sizeChanged = W !== this.W || H !== this.H;
    this.W = W; this.H = H;
    this.model = clone(model);
    if (fresh || sizeChanged || !this.lambdaMap) {
      this.lambdaMap = new Float32Array(W * H).fill(1);
      this.suppress = new Uint8Array(W * H);
      this.cellMask = new Uint8Array(W * H);
      this.history = []; this.future = [];
    }
    if (sizeChanged || !this.lineMap) {
      this.lineMap = new Int8Array(W * H); // +1 line here, -1 no line
      this.impMap = new Int8Array(W * H);  // +1 detail, -1 simplify
    }
    // Simplify/detail marks outlive fresh fits on color images (they are importance there).
    for (let i = 0; i < W * H; i++) if (this.impMap[i]) this.lambdaMap[i] = this.impMap[i] > 0 ? DETAIL_MULT : SIMPLIFY_MULT;
    for (const c of [this.el.bg, this.el.mask]) { c.width = W; c.height = H; }
    if (bgCanvas) this.el.bg.getContext('2d').drawImage(bgCanvas, 0, 0, W, H);
    this.el.svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    this.el.stage.style.aspectRatio = `${W} / ${H}`;
    if (!this.el.lw.dataset.touched) {
      const ws = this.model.strokes.map((s) => s.w).sort((a, b) => a - b);
      if (ws.length) this.el.lw.value = (Math.round(ws[ws.length >> 1] * 2) / 2).toFixed(1);
    }
    this.el.lw.addEventListener('change', () => { this.el.lw.dataset.touched = '1'; }, { once: true });
    this.root.parentElement?.classList.remove('empty');
    this.render();
    this.renderMask();
  }

  // ---------- geometry ----------

  ctrl(s) {
    const A = this.model.nodes[s.a], B = this.model.nodes[s.b];
    return [A[0], A[1], s.c[0], s.c[1], s.c[2], s.c[3], B[0], B[1]];
  }

  /** Nearest curve to (x, y): {k, t, d, p}. */
  nearestStroke(x, y, skip = null) {
    let best = null;
    this.model.strokes.forEach((s, k) => {
      if (skip && skip.has(k)) return;
      const c = this.ctrl(s);
      const n = Math.max(8, Math.min(200, Math.ceil(Bz.polyLength(c) / 3)));
      const { xs, ys, ts } = Bz.sample(c, n);
      for (let j = 0; j < n; j++) {
        // distance to the chord between samples
        const ax = xs[j], ay = ys[j], dx = xs[j + 1] - ax, dy = ys[j + 1] - ay;
        const L2 = dx * dx + dy * dy;
        let u = L2 ? ((x - ax) * dx + (y - ay) * dy) / L2 : 0;
        u = Math.max(0, Math.min(1, u));
        const px = ax + u * dx, py = ay + u * dy, d = Math.hypot(x - px, y - py);
        if (!best || d < best.d) best = { k, t: ts[j] + u * (ts[j + 1] - ts[j]), d, p: [px, py] };
      }
    });
    return best;
  }

  nearestNode(x, y, r, skip = -1) {
    let best = -1, bd = r;
    const deg = this.degrees();
    this.model.nodes.forEach((n, i) => {
      if (i === skip || !deg[i]) return;
      const d = Math.hypot(n[0] - x, n[1] - y);
      if (d < bd) { bd = d; best = i; }
    });
    return best;
  }

  degrees() {
    const deg = new Int32Array(this.model.nodes.length);
    for (const s of this.model.strokes) { deg[s.a]++; deg[s.b]++; }
    return deg;
  }

  addNode(x, y) { this.model.nodes.push([x, y]); return this.model.nodes.length - 1; }

  addStroke(a, b, c, w) {
    const A = this.model.nodes[a], B = this.model.nodes[b];
    // keep control arms attached to the (possibly snapped) end points
    const cc = [c[2] + A[0] - c[0], c[3] + A[1] - c[1], c[4] + B[0] - c[6], c[5] + B[1] - c[7]];
    this.model.strokes.push({ a, b, c: cc, w, cls: 0, locked: true });
  }

  /** Split stroke k at t; returns the new node. */
  splitAt(k, t) {
    const s = this.model.strokes[k];
    const [l, r] = Bz.split(this.ctrl(s), t);
    const n = this.addNode(l[6], l[7]);
    const oldB = s.b;
    s.c = [l[2], l[3], l[4], l[5]]; s.b = n;
    this.model.strokes.push({ ...s, a: n, b: oldB, c: [r[2], r[3], r[4], r[5]] });
    return n;
  }

  /** A node at (x, y) joined to nearby geometry: an existing point, a split of a nearby curve, or a new point. */
  snapNode(x, y, r, skipStrokes) {
    const n = this.nearestNode(x, y, r);
    if (n >= 0) return n;
    const ns = this.nearestStroke(x, y, skipStrokes);
    if (ns && ns.d < r) {
      const s = this.model.strokes[ns.k];
      if (ns.t < 0.04) return s.a;
      if (ns.t > 0.96) return s.b;
      return this.splitAt(ns.k, ns.t);
    }
    return this.addNode(x, y);
  }

  /** Drop unused nodes and reindex. */
  compact() {
    const deg = this.degrees();
    const map = new Int32Array(this.model.nodes.length).fill(-1);
    const nodes = [];
    this.model.nodes.forEach((n, i) => { if (deg[i]) { map[i] = nodes.length; nodes.push(n); } });
    this.model.nodes = nodes;
    for (const s of this.model.strokes) { s.a = map[s.a]; s.b = map[s.b]; }
  }

  // ---------- history ----------

  snapshot() {
    return {
      model: clone(this.model), lambdaMap: this.lambdaMap.slice(), suppress: this.suppress.slice(),
      lineMap: this.lineMap.slice(), impMap: this.impMap.slice(), brushVer: this.brushVer,
    };
  }

  push() {
    this.history.push(this.snapshot());
    if (this.history.length > 40) this.history.shift();
    this.future = [];
  }

  restore(st) {
    const brushes = st.brushVer !== this.brushVer;
    this.model = st.model; this.lambdaMap = st.lambdaMap; this.suppress = st.suppress;
    this.lineMap = st.lineMap; this.impMap = st.impMap; this.brushVer = st.brushVer;
    this.render(); this.renderMask(); this.changed(brushes && this.colorMode ? 'retarget' : false);
  }

  undo() { if (this.history.length) { this.future.push(this.snapshot()); this.restore(this.history.pop()); } }
  redo() { if (this.future.length) { this.history.push(this.snapshot()); this.restore(this.future.pop()); } }

  clearMarks() {
    this.push();
    const brushes = this.lineMap.some((v) => v) || this.impMap.some((v) => v);
    this.lambdaMap.fill(1); this.suppress.fill(0); this.lineMap.fill(0); this.impMap.fill(0);
    if (brushes) this.brushVer++;
    this.renderMask(); this.changed(brushes && this.colorMode ? 'retarget' : false);
  }

  /**
   * Tell the page the drawing changed; with refit, re-fit it with the painted maps; with
   * 'retarget', the border or importance brushes changed too.
   */
  changed(refit) {
    if (refit) this.hooks.onRefit(clone(this.model), this.lambdaMap.slice(), this.suppress.slice(), refit === 'retarget');
    else this.hooks.onChange(clone(this.model), this.lambdaMap.slice(), this.suppress.slice());
  }

  // ---------- pointer ----------

  pt(e) {
    const m = this.el.svg.getScreenCTM().inverse();
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m);
    return [p.x, p.y];
  }

  /** One screen pixel in drawing units. */
  unit() {
    const r = this.el.svg.getBoundingClientRect();
    return r.width ? Math.max(this.W / r.width, this.H / r.height) : 1;
  }

  brushR() { return Number(this.el.brush.value) * this.unit() / 2; }

  down(e) {
    if (!this.model || e.button !== 0) return;
    this.el.svg.setPointerCapture(e.pointerId);
    const [x, y] = this.pt(e);
    const reach = 10 * this.unit();
    this.drag = { pts: [[x, y]] };
    if (this.tool === 'move') {
      this.push();
      const n = this.nearestNode(x, y, reach);
      const hit = this.nearestStroke(x, y);
      // Prefer the point when it is about as close as the curve.
      if (n >= 0 && (!hit || Math.hypot(this.model.nodes[n][0] - x, this.model.nodes[n][1] - y) < hit.d + 4 * this.unit())) {
        this.drag.node = n; this.drag.last = [x, y];
        return;
      }
      if (hit && hit.d < reach) { this.drag.stroke = hit; this.drag.last = [x, y]; }
      else this.history.pop();
      return;
    }
    if (this.tool === 'draw' || this.tool === 'line') { this.push(); this.renderLive(); return; }
    this.push();
    this.paint(x, y);
  }

  move(e) {
    if (!this.model) return;
    const [x, y] = this.pt(e);
    const r = BRUSHED.includes(this.tool) ? this.brushR() : 0;
    this.el.cursor.setAttribute('cx', x); this.el.cursor.setAttribute('cy', y); this.el.cursor.setAttribute('r', r);
    this.el.cursor.setAttribute('class', 'ed-cursor ' + this.tool);
    if (!this.drag) return;
    if (this.tool === 'draw' || this.tool === 'line') {
      const last = this.drag.pts[this.drag.pts.length - 1];
      if (Math.hypot(x - last[0], y - last[1]) >= 0.75 * this.unit()) { this.drag.pts.push([x, y]); this.renderLive(); }
    } else if (this.tool === 'move') {
      const [lx, ly] = this.drag.last, dx = x - lx, dy = y - ly;
      this.drag.last = [x, y];
      if (this.drag.node !== undefined) this.moveNode(this.drag.node, dx, dy);
      else if (this.drag.stroke) this.bend(this.drag.stroke, dx, dy);
      this.render();
    } else {
      // interpolate so fast strokes leave no gaps
      const last = this.drag.pts[this.drag.pts.length - 1];
      const steps = Math.max(1, Math.ceil(Math.hypot(x - last[0], y - last[1]) / (this.brushR() / 2)));
      for (let i = 1; i <= steps; i++) this.paint(last[0] + (x - last[0]) * i / steps, last[1] + (y - last[1]) * i / steps);
      this.drag.pts.push([x, y]);
    }
  }

  up() {
    if (!this.drag) return;
    const d = this.drag;
    this.drag = null;
    if (this.tool === 'draw') {
      this.el.live.setAttribute('d', '');
      if (this.commitDraw(d.pts)) { this.render(); this.changed(false); } else this.history.pop();
    } else if (this.tool === 'line') {
      this.el.live.setAttribute('d', '');
      if (this.commitLine(d.pts)) { this.brushVer++; this.renderMask(); this.changed('retarget'); } else this.history.pop();
    } else if (this.tool === 'move') {
      if (d.node !== undefined || d.stroke) { this.render(); this.changed(false); }
    } else if (this.tool === 'erase') {
      this.compact(); this.render(); this.changed(false);
    } else if (this.tool === 'cell') {
      this.commitCell();
      this.cellMask.fill(0);
      this.renderMask(); this.render(); this.changed(false);
    } else if (this.tool === 'noline') {
      this.compact(); this.render();
      this.brushVer++; this.renderMask(); this.changed('retarget');
    } else {
      if (this.colorMode) this.brushVer++;
      this.renderMask();
      this.changed(this.colorMode ? 'retarget' : true);
    }
  }

  /** Rasterize a "line here" stroke, one pixel wide, into the line map. */
  commitLine(raw) {
    if (raw.length < 2) return false;
    const pts = Bz.smoothChain(raw, 2);
    const { W, H } = this;
    let any = false;
    for (let k = 1; k < pts.length; k++) {
      const [ax, ay] = pts[k - 1], [bx, by] = pts[k];
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) * 2));
      for (let j = 0; j <= n; j++) {
        const x = Math.floor(ax + (bx - ax) * j / n), y = Math.floor(ay + (by - ay) * j / n);
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        this.lineMap[y * W + x] = 1; any = true;
      }
    }
    return any;
  }

  // ---------- tools ----------

  commitDraw(raw) {
    if (raw.length < 2) return false;
    let len = 0;
    for (let i = 1; i < raw.length; i++) len += Math.hypot(raw[i][0] - raw[i - 1][0], raw[i][1] - raw[i - 1][1]);
    if (len < 3 * this.unit()) return false;
    const pts = Bz.smoothChain(raw, 2);
    const cubics = Bz.fitPath(pts, Math.max(1.5, 2.5 * this.unit()));
    if (!cubics.length) return false;
    const w = Math.max(0.5, Number(this.el.lw.value) || 3);
    const reach = Math.max(w * 1.5, 10 * this.unit());
    const p0 = pts[0], p1 = pts[pts.length - 1];
    const a = this.snapNode(p0[0], p0[1], reach, null);
    // The far end may not snap onto the start (that would make a zero-length loop for short lines).
    let b = this.snapNode(p1[0], p1[1], reach, null);
    if (b === a && cubics.length === 1) b = this.addNode(p1[0], p1[1]);
    let prev = a;
    cubics.forEach((c, i) => {
      const next = i === cubics.length - 1 ? b : this.addNode(c[6], c[7]);
      this.addStroke(prev, next, c, w);
      prev = next;
    });
    return true;
  }

  moveNode(n, dx, dy) {
    const p = this.model.nodes[n];
    p[0] += dx; p[1] += dy;
    for (const s of this.model.strokes) {
      if (s.a === n) { s.c[0] += dx; s.c[1] += dy; s.locked = true; }
      if (s.b === n) { s.c[2] += dx; s.c[3] += dy; s.locked = true; }
    }
  }

  /** Bend a curve so its point at t follows the pointer (least change to the two control points). */
  bend(hit, dx, dy) {
    const s = this.model.strokes[hit.k];
    const t = Math.min(0.95, Math.max(0.05, hit.t)), mt = 1 - t;
    const b1 = 3 * t * mt * mt, b2 = 3 * t * t * mt, den = b1 * b1 + b2 * b2;
    s.c[0] += dx * b1 / den; s.c[1] += dy * b1 / den;
    s.c[2] += dx * b2 / den; s.c[3] += dy * b2 / den;
    s.locked = true;
  }

  paint(x, y) {
    const r = this.brushR();
    const { W, H } = this;
    const x0 = Math.max(0, Math.floor(x - r)), x1 = Math.min(W - 1, Math.ceil(x + r));
    const y0 = Math.max(0, Math.floor(y - r)), y1 = Math.min(H - 1, Math.ceil(y + r));
    const ctx = this.el.mask.getContext('2d');
    for (let yy = y0; yy <= y1; yy++) for (let xx = x0; xx <= x1; xx++) {
      if (Math.hypot(xx + 0.5 - x, yy + 0.5 - y) > r) continue;
      const i = yy * W + xx;
      if (this.tool === 'simplify') { this.lambdaMap[i] = SIMPLIFY_MULT; this.impMap[i] = -1; }
      else if (this.tool === 'detail') { this.lambdaMap[i] = DETAIL_MULT; this.impMap[i] = 1; }
      else if (this.tool === 'noline') { this.lineMap[i] = -1; this.suppress[i] = 1; }
      else if (this.tool === 'erase') this.suppress[i] = 1;
      else if (this.tool === 'cell') this.cellMask[i] = 1;
    }
    const colors = { simplify: 'rgba(47,125,224,0.28)', detail: 'rgba(232,140,30,0.3)', erase: 'rgba(120,120,120,0.22)', cell: 'rgba(40,170,90,0.3)', noline: 'rgba(220,40,40,0.25)' };
    ctx.fillStyle = colors[this.tool];
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
    if (this.tool === 'erase' || this.tool === 'noline') this.eraseAt(x, y, r);
  }

  /** Cut away the parts of curves inside the brush; the rest of each curve stays. */
  eraseAt(x, y, r) {
    const out = [];
    let changed = false;
    for (const s of this.model.strokes) {
      const c = this.ctrl(s);
      const n = Math.max(16, Math.ceil(Bz.polyLength(c) / 1.5));
      const { xs, ys, ts } = Bz.sample(c, n);
      const inside = [];
      let anyIn = false;
      for (let j = 0; j <= n; j++) { const v = Math.hypot(xs[j] - x, ys[j] - y) <= r + s.w / 2; inside.push(v); anyIn ||= v; }
      if (!anyIn) { out.push(s); continue; }
      changed = true;
      // keep each run of samples that lies outside the brush
      let j = 0;
      while (j <= n) {
        while (j <= n && inside[j]) j++;
        if (j > n) break;
        const start = j;
        while (j <= n && !inside[j]) j++;
        const t0 = ts[start], t1 = ts[j - 1];
        if (t1 - t0 < 1e-3) continue;
        let seg = Bz.split(c, t1)[0];
        if (t0 > 0) seg = Bz.split(seg, t0 / t1)[1];
        if (Bz.polyLength(seg) < 1) continue;
        const a = t0 === 0 ? s.a : this.addNode(seg[0], seg[1]);
        const b = t1 === 1 ? s.b : this.addNode(seg[6], seg[7]);
        out.push({ ...s, a, b, c: [seg[2], seg[3], seg[4], seg[5]] });
      }
    }
    if (changed) { this.model.strokes = out; this.render(); }
  }

  /**
   * Make the painted area one cell: remove curves that lie mostly inside it, then join open
   * ends near it to each other or to the nearest line.
   */
  commitCell() {
    const { W, H, cellMask } = this;
    const inside = (x, y) => {
      const xi = Math.floor(x), yi = Math.floor(y);
      return xi >= 0 && yi >= 0 && xi < W && yi < H && cellMask[yi * W + xi] === 1;
    };
    let any = false;
    for (let i = 0; i < cellMask.length; i++) if (cellMask[i]) { any = true; break; }
    if (!any) { this.history.pop(); return; }
    // 1. inner lines
    const keep = this.model.strokes.filter((s) => {
      const c = this.ctrl(s);
      const { xs, ys } = Bz.sample(c, 20);
      let n = 0;
      for (let j = 0; j <= 20; j++) if (inside(xs[j], ys[j])) n++;
      return n / 21 < 0.85;
    });
    const removed = this.model.strokes.length - keep.length;
    this.model.strokes = keep;
    for (let i = 0; i < cellMask.length; i++) if (cellMask[i]) this.suppress[i] = 1;
    this.compact();
    // 2. open ends in or next to the painted area
    const r = this.brushR();
    const near = (x, y) => {
      for (const [dx, dy] of [[0, 0], [r, 0], [-r, 0], [0, r], [0, -r]]) if (inside(x + dx, y + dy)) return true;
      return false;
    };
    const deg = this.degrees();
    let ends = [];
    this.model.nodes.forEach((n, i) => { if (deg[i] === 1 && near(n[0], n[1])) ends.push(i); });
    const w = Math.max(0.5, Number(this.el.lw.value) || 3);
    const lineTo = (a, b) => {
      const A = this.model.nodes[a], B = this.model.nodes[b];
      this.addStroke(a, b, Bz.line(A[0], A[1], B[0], B[1]), this.strokeWidthAt(a) || w);
    };
    const maxGap = Math.max(4 * r, 40 * this.unit());
    let joined = 0;
    // pair the closest ends first
    const pairs = [];
    for (let i = 0; i < ends.length; i++) for (let j = i + 1; j < ends.length; j++) {
      const A = this.model.nodes[ends[i]], B = this.model.nodes[ends[j]];
      const d = Math.hypot(A[0] - B[0], A[1] - B[1]);
      if (d < maxGap && !this.connected(ends[i], ends[j])) pairs.push([d, ends[i], ends[j]]);
    }
    pairs.sort((p, q) => p[0] - q[0]);
    const used = new Set();
    for (const [, a, b] of pairs) {
      if (used.has(a) || used.has(b)) continue;
      used.add(a); used.add(b);
      lineTo(a, b); joined++;
    }
    // remaining ends: run to the nearest other line
    ends = ends.filter((e) => !used.has(e));
    for (const e of ends) {
      const own = new Set(this.model.strokes.map((s, k) => (s.a === e || s.b === e ? k : -1)).filter((k) => k >= 0));
      const P = this.model.nodes[e];
      const ns = this.nearestStroke(P[0], P[1], own);
      if (!ns || ns.d > maxGap) continue;
      const target = this.snapNode(ns.p[0], ns.p[1], 0.5, own);
      if (target !== e) { lineTo(e, target); joined++; }
    }
    this.el.hint.textContent = `Made a cell: removed ${removed} inner curve${removed === 1 ? '' : 's'}, closed ${joined} gap${joined === 1 ? '' : 's'}.`;
  }

  strokeWidthAt(n) {
    const s = this.model.strokes.find((st) => st.a === n || st.b === n);
    return s ? s.w : 0;
  }

  /** Are nodes a and b ends of the same single curve? */
  connected(a, b) {
    return this.model.strokes.some((s) => (s.a === a && s.b === b) || (s.a === b && s.b === a));
  }

  // ---------- rendering ----------

  render() {
    const g = this.el.lines;
    const f = (v) => Math.round(v * 100) / 100;
    let html = '';
    for (const s of this.model.strokes) {
      const c = this.ctrl(s);
      html += `<path d="M${f(c[0])},${f(c[1])}C${f(c[2])},${f(c[3])} ${f(c[4])},${f(c[5])} ${f(c[6])},${f(c[7])}" stroke-width="${f(s.w)}"${s.locked ? ' class="locked"' : ''}/>`;
    }
    g.innerHTML = html;
    this.renderNodes();
  }

  renderNodes() {
    const g = this.el.nodes;
    if (!this.model || (!this.el.showPts.checked && this.tool !== 'move')) { g.innerHTML = ''; return; }
    const r = 3.5 * this.unit();
    const deg = this.degrees();
    g.innerHTML = this.model.nodes.map((n, i) => `<circle cx="${n[0]}" cy="${n[1]}" r="${r}" class="${deg[i] === 1 ? 'end' : ''}"/>`).join('');
  }

  renderLive() {
    const p = this.drag.pts;
    this.el.live.setAttribute('d', 'M' + p.map((q) => q[0].toFixed(1) + ',' + q[1].toFixed(1)).join('L'));
    this.el.live.setAttribute('stroke-width', this.tool === 'line' ? 2 * this.unit() : Math.max(0.5, Number(this.el.lw.value) || 3));
    this.el.live.setAttribute('class', 'ed-live ' + this.tool);
  }

  renderMask() {
    const { W, H } = this;
    const img = new ImageData(W, H);
    for (let i = 0; i < W * H; i++) {
      const m = this.lambdaMap[i];
      let r = 0, g = 0, b = 0, a = 0;
      if (m > 1) { r = 47; g = 125; b = 224; a = 70; } else if (m < 1) { r = 232; g = 140; b = 30; a = 76; }
      if (this.suppress[i]) { r = 120; g = 120; b = 120; a = 50; }
      if (this.cellMask[i]) { r = 40; g = 170; b = 90; a = 76; }
      if (this.lineMap[i] < 0) { r = 220; g = 40; b = 40; a = 64; }
      const j = i * 4;
      img.data[j] = r; img.data[j + 1] = g; img.data[j + 2] = b; img.data[j + 3] = a;
    }
    const ctx = this.el.mask.getContext('2d');
    ctx.putImageData(img, 0, 0);
    // "Line here" lines are one pixel wide in the map; draw them bolder so they show.
    ctx.fillStyle = 'rgba(150,40,200,0.85)';
    for (let i = 0; i < W * H; i++) if (this.lineMap[i] > 0) ctx.fillRect(i % W - 0.75, ((i / W) | 0) - 0.75, 2.5, 2.5);
  }
}
