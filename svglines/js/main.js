// UI for the raster-to-SVG fitter.
import { importSVG, svgSize, withSize } from './svgimport.js';
import { imageMaps, importanceParts, combineImportance, IMPORTANCE_PARTS, autoSubject, resample } from './analysis.js';
import { BorderEngine, METHODS, DEFAULT_INSTANCES, describe, mapImage } from './borders.js';
import { bordersUI, loadInstances } from './bordersui.js';
import { voteTarget } from './target.js';
import { detect } from './detect.js';
import { Editor } from './editor.js';
import { toSVG } from './svg.js';

const $ = (id) => document.getElementById(id);
const els = {
  file: $('file'), drop: $('drop'), sample: $('sample'), run: $('run'), download: $('download'),
  status: $('status'), orig: $('orig'), err: $('err'), fit: $('fit'), ghostCanvas: $('ghostCanvas'),
  origLayer: $('origLayer'), underLayer: $('underLayer'), underOpacity: $('underOpacity'),
  borderList: $('borderList'), addMethod: $('addMethod'), addBtn: $('addBtn'),
  widthMode: $('widthMode'), widthInputs: $('widthInputs'), w1: $('w1'), w2: $('w2'),
  lambda: $('lambda'), lambdaOut: $('lambdaOut'), effort: $('effort'), maxDim: $('maxDim'), invert: $('invert'),
  imageType: $('imageType'), colorOpts: $('colorOpts'),
  bwMin: $('bwMin'), bwMax: $('bwMax'),
  overlay: $('origOverlay'), boost: $('boost'), boostOut: $('boostOut'), tolerance: $('tolerance'), tolOut: $('tolOut'), floor: $('floor'), floorOut: $('floorOut'), lineW: $('lineW'), lineWOut: $('lineWOut'), importanceList: $('importanceList'),
  objPreset: $('objPreset'), objSliders: $('objSliders'), brushAll: $('brushAll'), costTable: $('costTable'),
  errView: $('errView'), errLegend: $('errLegend'), errOverlay: $('errOverlay'),
  detectOn: $('detectOn'), showImportance: $('showImportance'), restart: $('restart'),
};

let source = null;   // { canvas, name, outW, outH, drawable, w, h, svgText }
let lastSVG = null;
let jobId = 0;
let worker = null;
let busy = false;        // worker is running a job
let hasFit = false;      // worker holds a fit that can be re-fitted
let refitPending = false;
let refitTimer = 0;
let rerunTimer = 0;
let prepNoteText = '';  // what the importance stage found, for the status line
let lastFile = null;    // the file as loaded, so switching image type can start over from it
let loadSeq = 0;        // bumps on every load, so a slow analysis of an older file is dropped
let analysis = null;    // maps, boxes and importance of the color image being worked on
let userSubject = null; // { name, box } a subject box the user dragged, in analysis pixels
const ANALYSIS_SIZE = 800;

const lambdaValue = () => 0.5 * Math.pow(10, Number(els.lambda.value) / 40);

function setStatus(text) { els.status.textContent = text; }

function updateWidthInputs() {
  const m = els.widthMode.value;
  els.widthInputs.classList.toggle('hidden', m === 'free');
  els.w2.classList.toggle('hidden', m !== 'two');
}

function updateLambda() { els.lambdaOut.textContent = lambdaValue().toFixed(1); }

/** Draw any browser-decodable image (PNG, JPEG, WebP, GIF, BMP, AVIF, SVG...) to a working canvas. */
async function loadImageFile(blob, name) {
  const isSVG = blob.type === 'image/svg+xml' || /\.svg$/i.test(name || '');
  let svgText = null, size = null;
  prepNoteText = '';
  lastFile = { blob, name };
  if (userSubject && userSubject.name !== name) userSubject = null;
  analysis = null;
  drawOverlay();
  const seq = ++loadSeq;
  layers.clear();
  if (!isSVG && els.imageType.value === 'color') {
    const img = await decodeImage(blob);
    if (seq !== loadSeq) return;
    setLayer('original', img);
    const s = Math.min(1, 2048 / Math.max(img.naturalWidth, img.naturalHeight));
    const full = document.createElement('canvas');
    full.width = Math.round(img.naturalWidth * s); full.height = Math.round(img.naturalHeight * s);
    full.getContext('2d').drawImage(img, 0, 0, full.width, full.height);
    const input = await analyze(img, full, name, seq);
    if (!input) return; // another image was loaded meanwhile
    prepNoteText = prepNote().replace(/^\n/, '');
  }
  return loadImageFile2(blob, name, isSVG);
}

async function decodeImage(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Importance stage: edges, sharpness, faces, people and the subject box, combined into an
 * importance map. Returns the full-size canvas, or null if superseded.
 */
async function analyze(img, full, name, seq) {
  const s = Math.min(1, ANALYSIS_SIZE / Math.max(img.naturalWidth, img.naturalHeight));
  const a = document.createElement('canvas');
  a.width = Math.max(1, Math.round(img.naturalWidth * s)); a.height = Math.max(1, Math.round(img.naturalHeight * s));
  const ag = a.getContext('2d', { willReadFrequently: true });
  ag.drawImage(img, 0, 0, a.width, a.height);
  const W = a.width, H = a.height;
  const rgba = ag.getImageData(0, 0, W, H).data;
  let found = { faces: [], people: [] };
  if (els.detectOn.checked) {
    setStatus(`${name}: looking for faces and people…`);
    found = await detect(a);
    if (seq !== loadSeq) return null;
  }
  setStatus(`${name}: measuring edges and detail…`);
  await new Promise(requestAnimationFrame);
  const maps = imageMaps(rgba, W, H);
  const an = { W, H, rgba, maps, faces: found.faces, people: found.people, detectError: found.error, name };
  an.subject = userSubject?.box || autoSubject(maps, W, H, found);
  an.parts = importanceParts(maps, W, H, an);
  an.parts.brush = brushPart(W, H);
  an.importance = combineImportance(an.parts, importanceWeights(), W, H);
  els.restart.classList.remove('hidden');
  const input = full;
  if (seq !== loadSeq) return null;
  analysis = an;
  // The importance stage's own pictures, as layers.
  importanceLayers();
  refreshLayers();
  return input;
}

/** A map (0..1, or scaled to its max) as a grayscale canvas, dark = high. */
function mapCanvas(map, W, H, max = 0) {
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  c.getContext('2d').putImageData(mapImage(map, W, H, max), 0, 0);
  return c;
}

function prepNote() {
  if (!analysis) return '';
  const parts = [];
  if (analysis.faces.length || analysis.people.length) parts.push(`${analysis.faces.length} face${analysis.faces.length === 1 ? '' : 's'}, ${analysis.people.length} ${analysis.people.length === 1 ? 'person' : 'people'} found`);
  else if (analysis.detectError) parts.push('face detection unavailable');
  return parts.length ? '\n' + parts.join('; ') : '';
}

// ---------- layers: every stage's picture, viewable in the Original panel and under the fit
const layers = new Map(); // name -> canvas at the layer's own size

function setLayer(name, drawable) {
  const w = drawable.naturalWidth || drawable.width, h = drawable.naturalHeight || drawable.height;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
  g.drawImage(drawable, 0, 0, w, h);
  layers.set(name, c);
  refreshLayers();
}

const LAYER_NAMES = [
  ['original', 'Original'],
  ...IMPORTANCE_PARTS.map(([k, label]) => ['imp:' + k, 'Importance: ' + label]),
  ['importance', 'Importance: heatmap'],
  ['votes', 'Borders: all traces by weight'],
  ['weight', 'Fit: loss weight'],
  ['target', 'Fit: target'],
  ['borders', 'Fit: target'],
  ['clusters', 'Clusters'],
  ['simplified', 'Simplified'],
];

/** Label for a layer name, including per-instance traces and regions. */
function layerLabel(name) {
  const [kind, id] = name.split(':');
  if (id && kind !== 'imp') {
    const inst = instances.find((i) => i.id === id);
    return inst ? `${kind === 'trace' ? 'Trace' : 'Regions'}: ${describe(inst)}` : null;
  }
  return LAYER_NAMES.find(([k]) => k === name)?.[1] || null;
}

/** Rebuild a layer picker from the layers that exist, keeping its choice when it still exists. */
function fillLayerSelect(sel, withNone) {
  const keep = sel.value;
  const order = [...LAYER_NAMES.map(([k]) => k), ...instances.flatMap((i) => ['trace:' + i.id, 'regions:' + i.id])];
  const names = order.filter((k, i) => layers.has(k) && order.indexOf(k) === i && layerLabel(k));
  const opts = (withNone ? [['none', 'nothing']] : []).concat(names.map((k) => [k, layerLabel(k)]));
  if (sel.options.length !== opts.length || opts.some(([v, t], i) => sel.options[i].value !== v || sel.options[i].textContent !== t)) {
    sel.replaceChildren(...opts.map(([v, t]) => { const o = document.createElement('option'); o.value = v; o.textContent = t; return o; }));
  }
  sel.value = opts.some(([v]) => v === keep) ? keep : opts[0]?.[0] ?? '';
}

/** Redraw the Original panel and the layer under the fit from the chosen layers. */
function refreshLayers() {
  fillLayerSelect(els.origLayer, false);
  fillLayerSelect(els.underLayer, true);
  const view = layers.get(els.origLayer.value) || layers.get('original') || source?.canvas;
  if (view) {
    const maxDim = Math.max(100, Number(els.maxDim.value) || 800);
    const s = Math.min(1, maxDim / Math.max(view.width, view.height));
    const cw = Math.max(1, Math.round(view.width * s)), ch = Math.max(1, Math.round(view.height * s));
    if (els.orig.width !== cw || els.orig.height !== ch) { els.orig.width = cw; els.orig.height = ch; }
    const g = els.orig.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, cw, ch);
    g.drawImage(view, 0, 0, cw, ch);
    // Hovering a border method shows its trace in red over the faded view.
    const tr = hovered && layers.get(hovered.layer || 'trace:' + hovered.id);
    if (tr) {
      g.fillStyle = 'rgba(255,255,255,0.7)'; g.fillRect(0, 0, cw, ch);
      g.drawImage(redOf(tr), 0, 0, cw, ch);
    }
  }
  const under = layers.get(els.underLayer.value);
  els.ghostCanvas.classList.toggle('hidden', !under || !source);
  if (under && source) {
    els.ghostCanvas.width = source.canvas.width; els.ghostCanvas.height = source.canvas.height;
    els.ghostCanvas.getContext('2d').drawImage(under, 0, 0, source.canvas.width, source.canvas.height);
    els.ghostCanvas.style.opacity = els.underOpacity.value;
  }
  drawOverlay();
}

const redCache = new WeakMap();
/** A grayscale map canvas (dark = high) as red ink on transparent. */
function redOf(c) {
  let r = redCache.get(c);
  if (r) return r;
  const src = c.getContext('2d').getImageData(0, 0, c.width, c.height);
  const out = new ImageData(c.width, c.height);
  for (let i = 0; i < src.data.length; i += 4) {
    out.data[i] = 220; out.data[i + 1] = 30; out.data[i + 2] = 30; out.data[i + 3] = 255 - src.data[i];
  }
  r = document.createElement('canvas');
  r.width = c.width; r.height = c.height;
  r.getContext('2d').putImageData(out, 0, 0);
  redCache.set(c, r);
  return r;
}

/** Boxes (and optionally the importance map) over the Original panel. */
function drawOverlay() {
  const o = els.overlay;
  if (!analysis || els.imageType.value !== 'color') {
    o.width = 1; o.height = 1;
    o.classList.add('hidden');
    return;
  }
  o.classList.remove('hidden');
  o.width = els.orig.width; o.height = els.orig.height;
  const g = o.getContext('2d');
  const k = o.width / analysis.W;
  g.clearRect(0, 0, o.width, o.height);
  if (els.showImportance.checked) {
    const { W, H, importance } = analysis;
    const img = new ImageData(W, H);
    for (let i = 0; i < importance.length; i++) {
      const v = importance[i];
      img.data[i * 4] = 255 * v; img.data[i * 4 + 1] = 60; img.data[i * 4 + 2] = 255 * (1 - v); img.data[i * 4 + 3] = 140;
    }
    const t = document.createElement('canvas');
    t.width = W; t.height = H;
    t.getContext('2d').putImageData(img, 0, 0);
    g.drawImage(t, 0, 0, o.width, o.height);
  }
  const lw = Math.max(1.5, o.width / 400);
  const rect = (b, color, dash = []) => {
    g.setLineDash(dash.map((d) => d * lw));
    g.strokeStyle = color; g.lineWidth = lw;
    g.strokeRect(b.x * k, b.y * k, b.w * k, b.h * k);
  };
  for (const p of analysis.people) rect(p, '#2f80ed', [4, 3]);
  for (const f of analysis.faces) rect(f, '#eb5757');
  if (analysis.subject) {
    rect(analysis.subject, '#f2c94c', [8, 4]);
    // corner handles
    g.setLineDash([]); g.fillStyle = '#f2c94c';
    const b = analysis.subject, hs = lw * 4;
    for (const [x, y] of [[b.x, b.y], [b.x + b.w, b.y], [b.x, b.y + b.h], [b.x + b.w, b.y + b.h]]) g.fillRect(x * k - hs / 2, y * k - hs / 2, hs, hs);
  }
}

// Drag the subject box: inside moves it, near a corner resizes it.
let drag = null;
function overlayPoint(e) {
  const r = els.overlay.getBoundingClientRect();
  return { x: (e.clientX - r.left) / r.width * analysis.W, y: (e.clientY - r.top) / r.height * analysis.H, scale: analysis.W / r.width };
}
els.overlay.addEventListener('pointerdown', (e) => {
  if (!analysis?.subject) return;
  const p = overlayPoint(e), b = analysis.subject, near = 14 * p.scale;
  const corner = [[0, 0], [1, 0], [0, 1], [1, 1]].find(([cx, cy]) => Math.hypot(p.x - (b.x + cx * b.w), p.y - (b.y + cy * b.h)) < near);
  const inside = p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;
  if (!corner && !inside) return;
  drag = { corner, start: p, box: { ...b } };
  els.overlay.setPointerCapture(e.pointerId);
  e.preventDefault();
});
els.overlay.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const p = overlayPoint(e), dx = p.x - drag.start.x, dy = p.y - drag.start.y, b0 = drag.box;
  let b;
  if (drag.corner) {
    const [cx, cy] = drag.corner;
    let x0 = b0.x + (cx ? 0 : dx), y0 = b0.y + (cy ? 0 : dy), x1 = b0.x + b0.w + (cx ? dx : 0), y1 = b0.y + b0.h + (cy ? dy : 0);
    if (x1 < x0) [x0, x1] = [x1, x0];
    if (y1 < y0) [y0, y1] = [y1, y0];
    b = { x: x0, y: y0, w: Math.max(8, x1 - x0), h: Math.max(8, y1 - y0) };
  } else {
    b = { ...b0, x: b0.x + dx, y: b0.y + dy };
  }
  b.x = Math.max(0, Math.min(analysis.W - b.w, b.x)); b.y = Math.max(0, Math.min(analysis.H - b.h, b.y));
  analysis.subject = b;
  drawOverlay();
});
els.overlay.addEventListener('pointerup', () => {
  if (!drag) return;
  drag = null;
  userSubject = { name: analysis.name, box: { ...analysis.subject } };
  analysis.parts = importanceParts(analysis.maps, analysis.W, analysis.H, analysis);
  analysis.parts.brush = brushPart(analysis.W, analysis.H);
  recombineImportance();
  setStatus('Subject box moved: re-fitting with the new importance…');
});


async function loadImageFile2(blob, name, isSVG) {
  let svgText = null, size = null;
  if (isSVG) {
    svgText = await blob.text();
    size = svgSize(svgText);
    if (!size) throw new Error('That SVG could not be parsed.');
    blob = new Blob([withSize(svgText, size.w, size.h)], { type: 'image/svg+xml' });
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const w = size ? size.w : img.naturalWidth || 1024, h = size ? size.h : img.naturalHeight || 1024;
    setSource(img, w, h, name, svgText);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function setSource(drawable, w, h, name, svgText = null) {
  const maxDim = Math.max(100, Number(els.maxDim.value) || 800);
  // Vector input can be drawn at any size, so SVGs are scaled up to the working size too.
  const scale = svgText ? maxDim / Math.max(w, h) : Math.min(1, maxDim / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
  const canvas = document.createElement('canvas');
  canvas.width = cw; canvas.height = ch;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, cw, ch);
  ctx.drawImage(drawable, 0, 0, cw, ch);
  if (source?.name !== name) editor.resetBrushes(); // a new image: its brush marks don't carry over
  source = { canvas, name, outW: w, outH: h, drawable, w, h, svgText };
  layers.delete('clusters'); layers.delete('borders');
  if (!layers.has('original')) layers.set('original', canvas);
  refreshLayers();
  els.err.width = cw; els.err.height = ch;
  lastResult = null; els.errOverlay.innerHTML = ''; drawCostTable(null);
  els.err.getContext('2d').clearRect(0, 0, cw, ch);
  els.fit.innerHTML = '';
  els.run.disabled = false;
  els.download.disabled = true;
  setStatus(`${name}: ${Math.round(w)}×${Math.round(h)}${scale < 1 ? `, working at ${cw}×${ch}` : ''}`);
  run();
}

function makeSample() {
  lastFile = null;
  layers.clear();
  analysis = null;
  const c = document.createElement('canvas');
  c.width = 600; c.height = 600;
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, 600, 600);
  g.strokeStyle = '#111'; g.lineCap = 'round'; g.lineJoin = 'round';
  g.filter = 'blur(0.6px)';
  const jitter = (v) => v + (Math.random() - 0.5) * 1.5;
  // Sun
  g.lineWidth = 5;
  g.beginPath(); g.arc(470, 120, 55, 0, Math.PI * 2); g.stroke();
  g.lineWidth = 3;
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2;
    g.beginPath();
    g.moveTo(470 + Math.cos(a) * 70, 120 + Math.sin(a) * 70);
    g.lineTo(jitter(470 + Math.cos(a) * 100), jitter(120 + Math.sin(a) * 100));
    g.stroke();
  }
  // House
  g.lineWidth = 6;
  g.beginPath();
  g.moveTo(80, 330); g.lineTo(200, 220); g.lineTo(320, 330); g.closePath();
  g.moveTo(100, 330); g.lineTo(100, 520); g.lineTo(300, 520); g.lineTo(300, 330);
  g.stroke();
  g.lineWidth = 3;
  g.strokeRect(170, 420, 60, 100);
  g.strokeRect(120, 360, 45, 40);
  g.strokeRect(240, 360, 45, 40);
  // Flower
  g.lineWidth = 4;
  g.beginPath(); g.moveTo(460, 540); g.bezierCurveTo(440, 470, 480, 420, 460, 360); g.stroke();
  g.beginPath(); g.moveTo(455, 470); g.bezierCurveTo(500, 450, 520, 470, 530, 440); g.bezierCurveTo(500, 430, 480, 440, 455, 470); g.stroke();
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    g.beginPath();
    g.ellipse(460 + Math.cos(a) * 26, 330 + Math.sin(a) * 26, 22, 11, a, 0, Math.PI * 2);
    g.stroke();
  }
  g.beginPath(); g.arc(460, 330, 10, 0, Math.PI * 2); g.stroke();
  // Ground
  g.lineWidth = 3;
  g.beginPath(); g.moveTo(30, 540); g.bezierCurveTo(200, 525, 380, 560, 570, 538); g.stroke();
  setSource(c, 600, 600, 'Sample drawing');
}

function options() {
  const mode = els.widthMode.value;
  const ws = [els.w1.value, els.w2.value].map(Number).filter((v) => v > 0);
  const need = mode === 'one' ? 1 : mode === 'two' ? 2 : 0;
  return {
    widthMode: mode,
    widths: need && ws.length >= need ? ws.slice(0, need).sort((a, b) => a - b) : null,
    lambda: lambdaValue(),
    ...objState.w,
    brushAll: objState.brushAll,
    effort: els.effort.value,
    invert: els.invert.checked,
    imageType: els.imageType.value,
    color: {
      boost: Number(els.boost.value),
      tolerance: Number(els.tolerance.value),
      floor: Number(els.floor.value),
      minWidth: Number(els.bwMin.value) > 0 ? Number(els.bwMin.value) : undefined,
      maxWidth: Number(els.bwMax.value) > 0 ? Number(els.bwMax.value) : undefined,
    },
  };
}

function freshWorker() {
  if (worker) worker.terminate();
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = onWorkerMessage;
  hasFit = false;
  pendingEdit = null;
}

/** Start over from the source: exact import for stroked SVGs, otherwise trace and fit the raster. */
let runSeq = 0;
async function run() {
  if (!source) return;
  const mySeq = ++runSeq;
  const { canvas } = source;
  editor.setColorMode(colorRaster());
  let built = null;
  if (els.imageType.value === 'color' && !source.svgText) {
    try {
      built = await bordersTarget(canvas);
    } catch (err) {
      setStatus('Something went wrong tracing borders:\n' + err.message);
      console.error(err);
      return;
    }
    if (mySeq !== runSeq) return; // settings changed again meanwhile
  }
  freshWorker();
  const img = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
  const msg = {
    id: ++jobId, width: canvas.width, height: canvas.height, data: img.data.buffer,
    opts: options(), outW: source.outW, outH: source.outH, t0: performance.now(),
  };
  let note = '';
  if (source.svgText && els.imageType.value !== 'color') {
    try {
      const imp = importSVG(source.svgText, canvas.width, canvas.height);
      if (imp.stroked) {
        msg.type = 'import';
        msg.model = imp.model;
        note = `Imported ${imp.stroked} curves from the SVG` + (imp.filled ? ` (skipped ${imp.filled} filled shapes)` : '');
      } else {
        note = 'This SVG has only filled shapes, so it was traced as an image';
      }
    } catch (err) {
      note = 'Could not read the SVG directly, so it was traced as an image';
      console.warn(err);
    }
  }
  msg.type ??= 'fit';
  if (els.imageType.value === 'color') note = prepNoteText || (source.svgText ? 'Borders from the SVG\'s colors' : '');
  const transfer = [img.data.buffer];
  if (built) {
    msg.target = built.target;
    transfer.push(built.target.T, built.target.ink, built.target.Wt);
    note = [note, built.note].filter(Boolean).join('\n');
  }
  current = { id: msg.id, t0: msg.t0, note, kind: msg.type };
  busy = true;
  els.download.disabled = true;
  setStatus(msg.type === 'import' ? 'Importing…' : 'Fitting…');
  worker.postMessage(msg, transfer);
}

// ---------- borders: method instances, their traces, votes and the fit target ----------
const engine = new BorderEngine();
const instances = loadInstances(DEFAULT_INSTANCES);
let hovered = null;
const bui = bordersUI(els.borderList, instances, {
  onChange() { scheduleRerun(); },
  onHover(inst) { hovered = inst; refreshLayers(); },
});
for (const [k, m] of Object.entries(METHODS)) {
  const o = document.createElement('option');
  o.value = k; o.textContent = m.label;
  els.addMethod.append(o);
}
els.addBtn.addEventListener('click', () => bui.add(els.addMethod.value));

// ---------- importance ensemble: parts weighted into one heatmap ----------
const IMP_STORE = 'svglines.importance.v1';
const impState = (() => {
  const d = Object.fromEntries(IMPORTANCE_PARTS.map(([k, , w]) => [k, { on: true, w }]));
  try { Object.assign(d, JSON.parse(localStorage.getItem(IMP_STORE)) || {}); } catch { /* defaults */ }
  return d;
})();
function importanceWeights() {
  return Object.fromEntries(Object.entries(impState).map(([k, v]) => [k, v.on ? v.w : 0]));
}
/** The Simplify (-1) / Detail (+1) brush marks from the editor, at the analysis size. */
function brushPart(W, H) {
  const m = editor.impMap;
  if (!m || !editor.W) return new Float32Array(W * H);
  return resample(Float32Array.from(m), editor.W, editor.H, W, H);
}
function importanceLayers() {
  const { W, H, parts } = analysis;
  for (const [k] of IMPORTANCE_PARTS) {
    if (!parts[k]) continue;
    // The brush part runs -1..1: show it with 0 as mid gray.
    const p = k === 'brush' ? parts[k].map((v) => (v + 1) / 2) : parts[k];
    layers.set('imp:' + k, mapCanvas(p, W, H, 1));
  }
  layers.set('importance', mapCanvas(analysis.importance, W, H, 1));
}
/** Recombine the importance heatmap; true when there's an analysis to recombine. */
function updateImportance() {
  try { localStorage.setItem(IMP_STORE, JSON.stringify(impState)); } catch { /* private mode */ }
  if (!analysis) return false;
  analysis.importance = combineImportance(analysis.parts, importanceWeights(), analysis.W, analysis.H);
  importanceLayers();
  engine.srcCanvas = null; // simplify filters and the loss weights depend on importance
  refreshLayers();
  drawOverlay();
  return true;
}
function recombineImportance() {
  if (updateImportance()) scheduleRerun();
}
for (const [k, label] of IMPORTANCE_PARTS) {
  const st = impState[k];
  const r = document.createElement('div'); r.className = 'bRow' + (st.on ? '' : ' off');
  const top = document.createElement('div'); top.className = 'bTop';
  const on = document.createElement('input'); on.type = 'checkbox'; on.checked = st.on;
  const name = document.createElement('span'); name.className = 'bName'; name.textContent = label;
  const w = document.createElement('input'); w.type = 'range'; w.min = 0; w.max = 2; w.step = 0.05; w.value = st.w; w.title = 'Weight';
  const out = document.createElement('output'); out.className = 'bWeight'; out.textContent = Number(st.w).toFixed(2);
  on.onchange = () => { st.on = on.checked; r.classList.toggle('off', !st.on); recombineImportance(); };
  w.oninput = () => { out.textContent = Number(w.value).toFixed(2); };
  w.onchange = () => { st.w = Number(w.value); recombineImportance(); };
  top.append(on, name, w, out);
  r.append(top);
  r.onmouseenter = () => { hovered = { layer: 'imp:' + k }; refreshLayers(); };
  r.onmouseleave = () => { hovered = null; refreshLayers(); };
  els.importanceList.append(r);
}

const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r)));

/** Trace every instance that's on, add the votes up and turn them into the fit target. */
async function bordersTarget(canvas) {
  const W = canvas.width, H = canvas.height;
  if (engine.srcCanvas !== canvas) {
    const rgba = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
    const imp = analysis ? resample(analysis.importance, analysis.W, analysis.H, W, H) : null;
    engine.reset(rgba, W, H, imp);
    engine.srcCanvas = canvas;
  }
  const lines = [];
  for (const inst of instances) {
    const use = inst.on && inst.weight > 0;
    const cached = engine.traces.has(BorderEngine.key(inst));
    if (!use && !cached) continue;
    if (!cached) { setStatus(`Tracing borders: ${describe(inst)}…`); await nextFrame(); }
    const t = engine.trace(inst);
    layers.set('trace:' + inst.id, mapCanvas(t.trace, W, H, 1));
    if (t.labels) layers.set('regions:' + inst.id, regionsCanvas(t.labels, t.colors, W, H));
    if (use) lines.push(`${describe(inst)} ×${inst.weight}: ` + (t.regions ? `${t.regions} regions, ` : '') + `${(t.ms / 1000).toFixed(1)} s`);
  }
  const votes = engine.votes(instances);
  // The border brushes: "Line here" adds a trace of its own weight; "No line" drops all traces.
  const lm = editor.lineMap && editor.W === W && editor.H === H ? editor.lineMap : null;
  let painted = 0;
  if (lm) {
    const lw = Number(els.lineW.value);
    for (let i = 0; i < votes.length; i++) {
      if (lm[i] > 0) { votes[i] += lw; painted++; } else if (lm[i] < 0) { votes[i] = 0; painted++; }
    }
  }
  const o = options().color;
  const tgt = voteTarget(votes, engine.rgba, W, H, { importance: engine.importance, minWidth: o.minWidth, maxWidth: o.maxWidth, boost: o.boost, tolerance: o.tolerance, floor: o.floor });
  if (lm) {
    // Under "No line", no target ink, and ink there costs more than usual.
    for (let i = 0; i < votes.length; i++) {
      if (lm[i] < 0) { tgt.T[i] = 0; tgt.ink[i] = 0; tgt.Wt[i] = Math.max(tgt.Wt[i], 3); }
    }
  }
  if (painted) lines.push('Your border brushes');
  layers.set('votes', mapCanvas(tgt.conf, W, H));
  layers.set('weight', mapCanvas(tgt.Wt, W, H));
  layers.set('target', mapCanvas(tgt.T, W, H, 1));
  for (const k of [...layers.keys()]) {
    const [kind, id] = k.split(':');
    if (id && kind !== 'imp' && !instances.some((i) => i.id === id)) layers.delete(k);
  }
  refreshLayers();
  return { target: { T: tgt.T.buffer, ink: tgt.ink.buffer, Wt: tgt.Wt.buffer }, note: lines.join('\n') };
}

/** Each region in its mean color from the original. */
function regionsCanvas(labels, colors, W, H) {
  const img = new ImageData(W, H);
  for (let i = 0; i < labels.length; i++) {
    const c = colors[labels[i]];
    img.data[i * 4] = c[0]; img.data[i * 4 + 1] = c[1]; img.data[i * 4 + 2] = c[2]; img.data[i * 4 + 3] = 255;
  }
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  cv.getContext('2d').putImageData(img, 0, 0);
  return cv;
}

let current = null; // { id, t0, note, kind }

/** Re-fit the current result with new settings, starting from the closest earlier result. */
function requestRefit() {
  if (!hasFit) return;
  if (busy) { refitPending = true; return; }
  refitPending = false;
  const id = ++jobId;
  current = { id, t0: performance.now(), note: '', kind: 'refit' };
  busy = true;
  setStatus('Re-fitting…');
  worker.postMessage({ type: 'refit', id, opts: options() });
}

// ---------- objective: the fit's terms, their weights, presets, and what each costs ----------
const OBJ_TERMS = [
  // key, label, min, max, step
  ['wMiss', 'Missed ink', 0, 4, 0.05],
  ['wExtra', 'Extra ink', 0, 4, 0.05],
  ['wPoint', 'Per point', 0, 20, 0.25],
  ['wEnd', 'Loose ends', 0, 40, 0.5],
  ['wLen', 'Length (per px)', 0, 1, 0.01],
  ['wBend', 'Bend (per radian)', 0, 10, 0.1],
];
const OBJ_PRESETS = {
  faithful: { wMiss: 1, wExtra: 1, wPoint: 0, wEnd: 0, wLen: 0, wBend: 0 },
  clean: { wMiss: 1, wExtra: 1.5, wPoint: 1, wEnd: 2, wLen: 0.05, wBend: 1.5 },
  coloring: { wMiss: 1, wExtra: 1.25, wPoint: 0.5, wEnd: 12, wLen: 0.03, wBend: 1 },
};
const OBJ_STORE = 'svglines.objective.v1';
const objState = (() => {
  const d = { preset: 'faithful', w: { ...OBJ_PRESETS.faithful }, brushAll: true };
  try {
    const saved = JSON.parse(localStorage.getItem(OBJ_STORE));
    if (saved) { d.preset = saved.preset || d.preset; Object.assign(d.w, saved.w || {}); d.brushAll = saved.brushAll !== false; }
  } catch { /* defaults */ }
  return d;
})();
const objInputs = {};
function saveObjective() {
  try { localStorage.setItem(OBJ_STORE, JSON.stringify(objState)); } catch { /* private mode */ }
}
function showObjective() {
  els.objPreset.value = objState.preset;
  els.brushAll.checked = objState.brushAll;
  for (const [k] of OBJ_TERMS) { objInputs[k].range.value = objState.w[k]; objInputs[k].out.textContent = Number(objState.w[k]).toFixed(2); }
}
for (const [k, label, min, max, step] of OBJ_TERMS) {
  const row = document.createElement('label'); row.className = 'objRow';
  const name = document.createElement('span'); name.textContent = label;
  const range = document.createElement('input'); Object.assign(range, { type: 'range', min, max, step });
  const out = document.createElement('output');
  range.addEventListener('input', () => { out.textContent = Number(range.value).toFixed(2); });
  range.addEventListener('change', () => {
    objState.w[k] = Number(range.value);
    objState.preset = 'custom';
    showObjective(); saveObjective(); scheduleRefit();
  });
  row.append(name, range, out);
  els.objSliders.append(row);
  objInputs[k] = { range, out };
}
els.objPreset.addEventListener('change', () => {
  objState.preset = els.objPreset.value;
  if (OBJ_PRESETS[objState.preset]) Object.assign(objState.w, OBJ_PRESETS[objState.preset]);
  showObjective(); saveObjective(); scheduleRefit();
});
els.brushAll.addEventListener('change', () => { objState.brushAll = els.brushAll.checked; saveObjective(); scheduleRefit(); });
showObjective();

const COST_ROWS = [
  ['missed', 'Missed ink', 'wMiss', (v) => v.toFixed(0) + ' px²'],
  ['extra', 'Extra ink', 'wExtra', (v) => v.toFixed(0) + ' px²'],
  ['curves', 'Per curve', 'lambda', (v) => v + ' curves'],
  ['points', 'Per point', 'wPoint', (v) => v + ' points'],
  ['ends', 'Loose ends', 'wEnd', (v) => v + ' ends'],
  ['length', 'Length', 'wLen', (v) => v.toFixed(0) + ' px'],
  ['bend', 'Bend', 'wBend', (v) => v.toFixed(1) + ' rad'],
];
/** The objective, term by term: amount, weight, cost. */
function drawCostTable(terms) {
  if (!terms) { els.costTable.innerHTML = ''; return; }
  const o = options();
  let total = 0, html = '<tr><th>Term</th><th>Amount</th><th>Weight</th><th>Cost</th></tr>';
  for (const [k, label, wk, fmt] of COST_ROWS) {
    const t = terms[k], w = o[wk];
    total += t.cost;
    html += `<tr><td>${label}</td><td>${fmt(t.amount)}</td><td${w ? '' : ' class="zero"'}>${Number(w).toFixed(2)}</td><td${t.cost ? '' : ' class="zero"'}>${t.cost.toFixed(0)}</td></tr>`;
  }
  html += `<tr class="total"><td>Total</td><td></td><td></td><td>${total.toFixed(0)}</td></tr>`;
  els.costTable.innerHTML = html;
}

let lastResult = null; // { W, H, model, strokeValue, maps: {both, missed, extra} } of the last fit
const ERR_LEGENDS = {
  both: '<i class="miss"></i>missed <i class="extra"></i>extra',
  missed: '<i class="miss"></i>missed, times its weight',
  extra: '<i class="extra"></i>extra, times its weight',
  ends: '<i class="end"></i>loose end',
  value: '<i class="gain"></i>earns its cost <i class="loss"></i>costs more than it earns',
};
/** Draw the picked error view: an error map, or the fit's loose ends or curve values on a faded one. */
function drawErrorView() {
  const view = els.errView.value;
  els.errLegend.innerHTML = ERR_LEGENDS[view];
  els.errOverlay.innerHTML = '';
  if (!lastResult) return;
  const { W, H, model, strokeValue, maps } = lastResult;
  const g = els.err.getContext('2d');
  g.putImageData(new ImageData(new Uint8ClampedArray(maps[view] || maps.both), W, H), 0, 0);
  if (view !== 'ends' && view !== 'value') return;
  g.fillStyle = 'rgba(255,255,255,0.7)'; g.fillRect(0, 0, W, H);
  els.errOverlay.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const f = (v) => v.toFixed(1);
  let svg = '';
  if (view === 'ends') {
    const deg = new Int32Array(model.nodes.length);
    for (const s of model.strokes) { deg[s.a]++; deg[s.b]++; }
    const r = Math.max(3, Math.max(W, H) / 150);
    for (const s of model.strokes) {
      const A = model.nodes[s.a], B = model.nodes[s.b];
      svg += `<path d="M${f(A[0])},${f(A[1])}C${f(s.c[0])},${f(s.c[1])} ${f(s.c[2])},${f(s.c[3])} ${f(B[0])},${f(B[1])}" stroke="#555" stroke-width="${f(Math.max(1, s.w * 0.6))}" fill="none"/>`;
    }
    model.nodes.forEach((n, i) => { if (deg[i] === 1) svg += `<circle cx="${f(n[0])}" cy="${f(n[1])}" r="${f(r)}" fill="none" stroke="#e0302f" stroke-width="${f(r / 2.5)}"/>`; });
  } else {
    // Color each curve by its worth relative to the per-curve cost: green earns, red costs.
    const scale = Math.max(1, options().lambda) * 3;
    model.strokes.forEach((s, k) => {
      const v = strokeValue[k] ?? 0, a = Math.min(1, Math.abs(v) / scale);
      const col = v >= 0 ? `rgba(42,157,74,${0.25 + 0.75 * a})` : `rgba(224,48,47,${0.45 + 0.55 * a})`;
      const A = model.nodes[s.a], B = model.nodes[s.b];
      svg += `<path d="M${f(A[0])},${f(A[1])}C${f(s.c[0])},${f(s.c[1])} ${f(s.c[2])},${f(s.c[3])} ${f(B[0])},${f(B[1])}" stroke="${col}" stroke-width="${f(Math.max(1.5, s.w))}" stroke-linecap="round" fill="none"><title>${v.toFixed(1)}</title></path>`;
    });
  }
  els.errOverlay.innerHTML = svg;
}
els.errView.addEventListener('change', drawErrorView);

// ---------- brush editor ----------
let pendingEdit = null;
const editor = new Editor(document.getElementById('editorRoot'), {
  // A plain edit: show it, make it the download, and make it the base for later re-fits.
  onChange(model, lambdaMap, suppressMap) {
    if (!source) return;
    const { canvas } = source;
    lastSVG = toSVG(model, canvas.width, canvas.height, { outW: source.outW, outH: source.outH });
    showSVG(lastSVG);
    worker?.postMessage({ type: 'setModel', id: -1, opts: options(), model, lambdaMap, suppressMap, refit: false });
  },
  // Painting brushes: re-fit the edited drawing with the painted maps. With retarget (border
  // or importance brushes on a color image), rebuild the target first.
  onRefit(model, lambdaMap, suppressMap, retarget) {
    pendingEdit = { model, lambdaMap, suppressMap, retarget: retarget || pendingEdit?.retarget };
    if (!busy) sendEdit();
  },
});
const colorRaster = () => els.imageType.value === 'color' && source && !source.svgText;

async function sendEdit() {
  if (!pendingEdit || !hasFit) return;
  const { model, lambdaMap, suppressMap, retarget } = pendingEdit;
  pendingEdit = null;
  const id = ++jobId;
  current = { id, t0: performance.now(), note: '', kind: 'edit' };
  busy = true;
  const msg = { type: 'setModel', id, opts: options(), model, lambdaMap, suppressMap, refit: true };
  const transfer = [];
  if (retarget && colorRaster()) {
    setStatus('Re-tracing borders with your brushes…');
    try {
      if (analysis) { analysis.parts.brush = brushPart(analysis.W, analysis.H); updateImportance(); }
      const built = await bordersTarget(source.canvas);
      msg.target = built.target;
      transfer.push(built.target.T, built.target.ink, built.target.Wt);
      current.note = built.note;
    } catch (err) {
      busy = false;
      setStatus('Something went wrong tracing borders:\n' + err.message);
      console.error(err);
      return;
    }
    if (current?.id !== id) return; // a full run started meanwhile
  }
  setStatus('Re-fitting the painted areas…');
  worker.postMessage(msg, transfer);
}

function scheduleRefit() {
  clearTimeout(refitTimer);
  refitTimer = setTimeout(requestRefit, 120);
}

function onWorkerMessage(e) {
  const m = e.data;
  if (!current || m.id !== current.id) return;
  const { canvas } = source;
  if (m.type === 'stage') setStatus(m.msg);
  if (m.type === 'target') {
    // Show the border drawing the fitter is tracing until the error map replaces it.
    const T = new Float32Array(m.T), img = new ImageData(canvas.width, canvas.height);
    for (let i = 0; i < T.length; i++) { const v = 255 - 255 * T[i]; img.data.set([v, v, v, 255], i * 4); }
    els.err.getContext('2d').putImageData(img, 0, 0);
    layers.set('borders', els.err.cloneNode());
    layers.get('borders').getContext('2d').putImageData(img, 0, 0);
    refreshLayers();
  }
  if (m.type === 'progress') {
    showSVG(m.svg);
    const n = m.model.strokes.length;
    const verb = current.kind === 'refit' || current.kind === 'edit' ? 'Re-fitting' : 'Round';
    setStatus(m.stage === 'init' ? `First guess: ${n} curves. Refining…` : `${verb} ${m.round}: ${n} curves`);
  }
  if (m.type === 'done') {
    busy = false;
    hasFit = true;
    showSVG(m.svg);
    lastSVG = m.svg;
    els.download.disabled = false;
    lastResult = { W: canvas.width, H: canvas.height, model: m.model, strokeValue: new Float32Array(m.strokeValue),
      maps: { both: m.errorMap, missed: m.missMap, extra: m.extraMap } };
    drawErrorView();
    drawCostTable(m.terms);
    const regions = m.regions ? `\n${m.regions} color regions` + (m.borders ? `, ${m.borders} borders` : '') : '';
    const widths = m.model.classW.length ? `\nWidths: ${m.model.classW.map((w) => w.toFixed(1)).join(', ')}` : '';
    editor.load(m.model, canvas.width, canvas.height, canvas, current.kind === 'fit' || current.kind === 'import');
    const what = current.kind === 'refit' || current.kind === 'edit' ? 'Re-fitted' : current.kind === 'import' ? 'Imported' : 'Done';
    setStatus(`${what} in ${((performance.now() - current.t0) / 1000).toFixed(1)} s` +
      (current.note ? `\n${current.note}` : '') +
      `${regions}\n${m.strokes} curves, ${m.nodes} points\nMatch (IoU): ${(m.iou * 100).toFixed(1)}%${widths}`);
    if (pendingEdit) sendEdit();
    else if (refitPending) requestRefit();
  }
  if (m.type === 'error') {
    busy = false;
    setStatus('Something went wrong:\n' + m.msg);
    console.error(m.msg);
  }
}

function showSVG(svg) {
  els.fit.innerHTML = svg.replace(/^<\?xml[^>]*>\s*/, '');
  const el = els.fit.querySelector('svg');
  if (el) { el.removeAttribute('width'); el.removeAttribute('height'); }
}

function download() {
  if (!lastSVG) return;
  const blob = new Blob([lastSVG], { type: 'image/svg+xml' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (source?.name || 'drawing').replace(/\.[^.]+$/, '') + '-lines.svg';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

els.file.addEventListener('change', () => {
  const f = els.file.files[0];
  els.file.value = ''; // allow choosing the same file again
  if (f) loadImageFile(f, f.name).catch(fail);
});
els.drop.addEventListener('dragover', (e) => { e.preventDefault(); els.drop.classList.add('over'); });
els.drop.addEventListener('dragleave', () => els.drop.classList.remove('over'));
els.drop.addEventListener('drop', (e) => {
  e.preventDefault(); els.drop.classList.remove('over');
  const f = e.dataTransfer.files[0]; if (f) loadImageFile(f, f.name).catch(fail);
});
window.addEventListener('paste', (e) => {
  const item = [...e.clipboardData.items].find((i) => i.type.startsWith('image/'));
  if (item) loadImageFile(item.getAsFile(), 'Pasted image').catch(fail);
});
els.sample.addEventListener('click', makeSample);
function updateImageType() {
  els.colorOpts.classList.toggle('hidden', els.imageType.value !== 'color');
  editor.setColorMode(els.imageType.value === 'color' && !source?.svgText);
  drawOverlay();
}
function scheduleRerun() {
  clearTimeout(rerunTimer);
  rerunTimer = setTimeout(() => { if (source) run(); }, 250);
}
els.imageType.addEventListener('change', () => {
  updateImageType();
  // A raster gets the importance stage in color mode, so start over from the file.
  if (lastFile && source?.name === lastFile.name) loadImageFile(lastFile.blob, lastFile.name).catch(fail);
  else scheduleRerun();
});
els.bwMin.addEventListener('change', scheduleRerun);
{
  const show = () => { els.boostOut.textContent = `×${els.boost.value}`; els.tolOut.textContent = `${els.tolerance.value} px`; els.floorOut.textContent = els.floor.value; els.lineWOut.textContent = `×${els.lineW.value}`; };
  show();
  for (const r of [els.boost, els.tolerance, els.floor, els.lineW]) { r.addEventListener('input', show); r.addEventListener('change', scheduleRerun); }
}
els.bwMax.addEventListener('change', scheduleRerun);
els.showImportance.addEventListener('change', drawOverlay);
els.restart.addEventListener('click', () => { if (lastFile) loadImageFile(lastFile.blob, lastFile.name).catch(fail); });
els.run.addEventListener('click', run);
els.download.addEventListener('click', download);
els.widthMode.addEventListener('change', () => { updateWidthInputs(); scheduleRefit(); });
els.w1.addEventListener('change', scheduleRefit);
els.w2.addEventListener('change', scheduleRefit);
els.lambda.addEventListener('input', () => { updateLambda(); scheduleRefit(); });
els.maxDim.addEventListener('change', () => { if (source) setSource(source.drawable, source.w, source.h, source.name, source.svgText); });
for (const el of [els.origLayer, els.underLayer]) el.addEventListener('change', refreshLayers);
els.underOpacity.addEventListener('input', () => { els.ghostCanvas.style.opacity = els.underOpacity.value; });

function fail(err) { setStatus('Could not read that image. ' + (err?.message || '')); }

updateWidthInputs();
updateLambda();
updateImageType();

