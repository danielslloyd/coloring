// UI for the raster-to-SVG fitter.
import { importSVG, svgSize, withSize } from './svgimport.js';
import { imageMaps, importanceMap, autoSubject, resample, simplify, score } from './analysis.js';
import { kuwahara, meanShift, bilateral } from './methods.js';
import { detect } from './detect.js';
import { Editor } from './editor.js';
import { toSVG } from './svg.js';

const $ = (id) => document.getElementById(id);
const els = {
  file: $('file'), drop: $('drop'), sample: $('sample'), run: $('run'), download: $('download'),
  status: $('status'), orig: $('orig'), err: $('err'), fit: $('fit'), ghostCanvas: $('ghostCanvas'),
  origLayer: $('origLayer'), underLayer: $('underLayer'), underOpacity: $('underOpacity'),
  useModel: $('useModel'), modelOpts: $('modelOpts'),
  widthMode: $('widthMode'), widthInputs: $('widthInputs'), w1: $('w1'), w2: $('w2'),
  lambda: $('lambda'), lambdaOut: $('lambdaOut'), effort: $('effort'), maxDim: $('maxDim'), invert: $('invert'),
  imageType: $('imageType'), colorOpts: $('colorOpts'), merge: $('merge'), mergeOut: $('mergeOut'),
  bwMin: $('bwMin'), bwMax: $('bwMax'), modelStatus: $('modelStatus'), serverUrl: $('serverUrl'), temp: $('temp'),
  downloadColor: $('downloadColor'), stopModel: $('stopModel'),
  overlay: $('origOverlay'), clusterCount: $('clusterCount'), groupAgree: $('groupAgree'), lineAgree: $('lineAgree'), simplifyStrength: $('simplifyStrength'),
  detectOn: $('detectOn'), showImportance: $('showImportance'), rerunModel: $('rerunModel'),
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
let modelNote = '';     // how the color SVG was made (or why it wasn't)
let colorSVG = null;    // color SVG from the local model, for download
let lastFile = null;    // the file as loaded, so switching image type can start over from it
let loadSeq = 0;        // bumps on every load, so a slow model reply for an older file is dropped
let modelCtrl = null;   // aborts the running model request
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
  modelNote = '';
  colorSVG = null;
  lastFile = { blob, name };
  if (userSubject && userSubject.name !== name) userSubject = null;
  analysis = null;
  drawOverlay();
  const seq = ++loadSeq;
  modelCtrl?.abort();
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
    modelNote = prepNote().replace(/^\n/, '');
    if (els.useModel.checked && ensembleWeight('ensSimplify', 'model') > 0) {
      const svg = await colorSVGFromModel(input, img, name);
      if (seq !== loadSeq) return;
      if (svg) {
        colorSVG = svg;
        // The model is one of the simplifiers: its drawing joins the others' average by weight.
        const { acc, wsum, sw, sh } = analysis.simp;
        const drawn = await decodeImage(new Blob([withSize(svg, sw, sh)], { type: 'image/svg+xml' }));
        if (seq !== loadSeq) return;
        const c = document.createElement('canvas');
        c.width = sw; c.height = sh;
        const cg = c.getContext('2d', { willReadFrequently: true });
        cg.fillStyle = '#fff'; cg.fillRect(0, 0, sw, sh);
        cg.drawImage(drawn, 0, 0, sw, sh);
        const px = cg.getImageData(0, 0, sw, sh).data;
        const wm = ensembleWeight('ensSimplify', 'model');
        const all = Float32Array.from(acc);
        for (let i = 0; i < all.length; i++) all[i] += px[i] * wm;
        const blended = blendCanvas(all, wsum + wm, sw, sh);
        analysis.simp.labels.push('Unlimited-SVG');
        analysis.simplified = true;
        analysis.inputScore = scoreCanvas(analysis, blended);
        setLayer('simplified', blended);
        modelNote += '\nSimplified blend' + (wsum ? ` (${analysis.simp.labels.join(' + ')})` : '') + ` vs original: ${fmtScore(analysis.inputScore)}`;
        const b = await new Promise((r) => blended.toBlob(r, 'image/png'));
        return loadImageFile2(b, name, false);
      }
    }
    if (analysis?.simplified) {
      const b = await new Promise((r) => input.toBlob(r, 'image/png'));
      return loadImageFile2(b, name, false);
    }
  }
  return loadImageFile2(blob, name, isSVG);
}

/**
 * Send an image to the local Unlimited-SVG server. Returns the color SVG text, or null when the
 * server is not running (then the region pipeline works on the image's own colors).
 */
async function colorSVGFromModel(input, img, name) {
  const status = await checkModel();
  if (!status?.ready) {
    modelNote = (status?.error ? `Local model error: ${status.error}` : 'Local model not running, so borders come from the image colors') + prepNote();
    return null;
  }
  try {
    setStatus(`${name}: generating a color SVG with the local model…`);
    const t0 = performance.now();
    const ctrl = new AbortController();
    modelCtrl = ctrl;
    let latest = null, final = null, stoppedByUser = false;
    els.fit.innerHTML = '';
    els.err.getContext('2d').clearRect(0, 0, els.err.width, els.err.height);
    els.stopModel.classList.remove('hidden');
    els.stopModel.onclick = () => { stoppedByUser = true; ctrl.abort(); };
    try {
      const res = await fetch(serverUrl() + '/svg', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctrl.signal,
        body: JSON.stringify({ image: input.toDataURL('image/png'), temperature: Number(els.temp.value) || 0, stream: true }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      // Newline-delimited JSON: partial SVGs while the model writes, then the final one.
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.error) throw new Error(msg.error);
          if (msg.svg) final = msg;
          else if (msg.partial) {
            latest = msg.partial;
            drawPreview(latest);
            setStatus(`${name}: the local model is drawing… ${countShapes(latest)} shapes after ${Math.round(msg.seconds)} s`);
          }
        }
      }
    } catch (err) {
      if (!(stoppedByUser && err.name === 'AbortError')) throw err;
    } finally {
      if (modelCtrl === ctrl) { modelCtrl = null; els.stopModel.classList.add('hidden'); }
    }
    const secs = ((performance.now() - t0) / 1000).toFixed(0);
    if (stoppedByUser) {
      if (!latest) throw new Error('stopped before it drew anything');
      modelNote = `Stopped the local model after ${secs} s and used the ${countShapes(latest)} shapes it had drawn` + prepNote();
      modelNote += await scoreNote(latest);
      return latest;
    }
    if (!final) throw new Error('the server closed the connection');
    modelNote = `Color SVG from local model in ${secs} s, ${countShapes(final.svg)} shapes` +
      (final.stopped === 'loop' ? ' (it started repeating itself, so the repeats were cut off)' :
       final.stopped === 'length' ? ' (it hit the length limit, so parts may be missing)' : '') + prepNote();
    modelNote += await scoreNote(final.svg);
    return final.svg;
  } catch (err) {
    if (err.name === 'AbortError') return null; // superseded by another image
    modelNote = `Local model failed (${err.message}), so borders come from the image colors` + prepNote();
    return null;
  }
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
 * Analyze the image (edges, sharpness, faces, people, subject), and return the canvas to send to
 * the model: simplified where importance is low, when that option is on.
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
  an.importance = importanceMap(maps, W, H, an);
  els.rerunModel.classList.remove('hidden');
  let input = full;
  an.simplified = false;
  // Simplification ensemble: every checked filter runs at the size it will be used at (the
  // fit's working size, or 1024 px for the model) and the results are averaged by weight.
  // The model, when it's on, joins the average later (see loadImageFile).
  const filters = ensemble('ensSimplify').filter((f) => f.m !== 'model');
  const modelW = els.useModel.checked ? ensembleWeight('ensSimplify', 'model') : 0;
  if (filters.length || modelW) {
    const cap = modelW ? 1024 : Math.max(100, Number(els.maxDim.value) || 800);
    const s = Math.min(1, cap / Math.max(full.width, full.height));
    let src = full;
    if (s < 1) {
      src = document.createElement('canvas');
      src.width = Math.round(full.width * s); src.height = Math.round(full.height * s);
      src.getContext('2d').drawImage(full, 0, 0, src.width, src.height);
    }
    const sw = src.width, sh = src.height;
    const id = src.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, sw, sh);
    const imp = resample(an.importance, W, H, sw, sh);
    const strength = Number(els.simplifyStrength.value);
    const t = new Float32Array(sw * sh);
    for (let i = 0; i < t.length; i++) t[i] = strength * (1 - imp[i]);
    const acc = new Float32Array(sw * sh * 4);
    let wsum = 0;
    const t0 = performance.now();
    for (const f of filters) {
      setStatus(`${name}: simplifying (${f.label})…`);
      await new Promise(requestAnimationFrame);
      if (seq !== loadSeq) return null;
      const out = f.m === 'guided' ? simplify(id.data, sw, sh, imp, strength) :
        f.m === 'kuwahara' ? kuwahara(id.data, sw, sh, t) :
        f.m === 'bilateral' ? bilateral(id.data, sw, sh, t) : meanShift(id.data, sw, sh, t);
      for (let i = 0; i < acc.length; i++) acc[i] += out[i] * f.w;
      wsum += f.w;
    }
    an.simp = { acc, wsum, sw, sh, src, labels: filters.map((f) => f.label) };
    an.simplifyMs = Math.round(performance.now() - t0);
    input = wsum ? blendCanvas(acc, wsum, sw, sh) : src;
    an.simplified = wsum > 0;
    if (an.simplified) an.inputScore = scoreCanvas(an, input);
  }
  if (seq !== loadSeq) return null;
  analysis = an;
  if (an.simplified) setLayer('simplified', input);
  drawOverlay();
  return input;
}

/** An averaged RGBA sum as a canvas. */
function blendCanvas(acc, wsum, w, h) {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < px.length; i++) px[i] = acc[i] / wsum;
  for (let i = 3; i < px.length; i += 4) px[i] = 255;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  c.getContext('2d').putImageData(new ImageData(px, w, h), 0, 0);
  return c;
}

/** Score a canvas against the original at the analysis size. */
function scoreCanvas(an, canvas) {
  const small = document.createElement('canvas');
  small.width = an.W; small.height = an.H;
  const sg = small.getContext('2d', { willReadFrequently: true });
  sg.drawImage(canvas, 0, 0, an.W, an.H);
  return score(an.rgba, sg.getImageData(0, 0, an.W, an.H).data, an.W, an.H, { subject: an.subject, maps: an.maps });
}

/** Checked methods of an ensemble with weight above 0: [{m, w, label}]. */
function ensemble(id) {
  return [...document.querySelectorAll(`#${id} input[type=checkbox][data-m]`)]
    .filter((c) => c.checked)
    .map((c) => ({ m: c.dataset.m, w: ensembleWeight(id, c.dataset.m), label: c.parentElement.textContent.trim() }))
    .filter((f) => f.w > 0);
}

function ensembleWeight(id, m) {
  return Number(document.querySelector(`#${id} input[data-w="${m}"]`)?.value) || 0;
}

function prepNote() {
  if (!analysis) return '';
  const parts = [];
  if (analysis.faces.length || analysis.people.length) parts.push(`${analysis.faces.length} face${analysis.faces.length === 1 ? '' : 's'}, ${analysis.people.length} ${analysis.people.length === 1 ? 'person' : 'people'} found`);
  else if (analysis.detectError) parts.push('face detection unavailable');
  if (analysis.simplified) parts.push(`simplified by ${analysis.simp.labels.join(' + ')} in ${(analysis.simplifyMs / 1000).toFixed(1)} s (changes the picture by ${fmtScore(analysis.inputScore)})`);
  return parts.length ? '\n' + parts.join('; ') : '';
}

const fmtScore = (sc) => `ΔE ${sc.colorError.toFixed(1)}` + (sc.subjectColorError != null ? ` (subject ${sc.subjectColorError.toFixed(1)})` : '') +
  `, edge match ${(sc.edgeMatch * 100).toFixed(0)}%`;

/** Score a color SVG against the original photo. */
async function scoreNote(svg) {
  if (!analysis) return '';
  try {
    const { W, H } = analysis;
    const url = URL.createObjectURL(new Blob([withSize(svg, W, H)], { type: 'image/svg+xml' }));
    const im = new Image();
    im.src = url;
    await im.decode();
    URL.revokeObjectURL(url);
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
    g.drawImage(im, 0, 0, W, H);
    analysis.score = score(analysis.rgba, g.getImageData(0, 0, W, H).data, W, H, { subject: analysis.subject, maps: analysis.maps });
    console.info('Model SVG vs original:', analysis.score);
    return `\nModel SVG vs original photo: ${fmtScore(analysis.score)}`;
  } catch (err) {
    console.warn('Scoring failed', err);
    return '';
  }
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

/** Redraw the Original panel and the layer under the fit from the chosen layers. */
function refreshLayers() {
  for (const sel of [els.origLayer, els.underLayer]) {
    for (const o of sel.options) o.disabled = o.value !== 'none' && !layers.has(o.value);
    if (sel.selectedOptions[0]?.disabled) sel.value = sel === els.origLayer ? 'original' : 'none';
  }
  const view = layers.get(els.origLayer.value) || layers.get('original') || source?.canvas;
  if (view) {
    const maxDim = Math.max(100, Number(els.maxDim.value) || 800);
    const s = Math.min(1, maxDim / Math.max(view.width, view.height));
    const cw = Math.max(1, Math.round(view.width * s)), ch = Math.max(1, Math.round(view.height * s));
    if (els.orig.width !== cw || els.orig.height !== ch) { els.orig.width = cw; els.orig.height = ch; }
    const g = els.orig.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, cw, ch);
    g.drawImage(view, 0, 0, cw, ch);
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
  analysis.importance = importanceMap(analysis.maps, analysis.W, analysis.H, analysis);
  drawOverlay();
  setStatus('Subject box moved. Press "Run model again" to use it.');
});

const countShapes = (svg) => (svg.match(/<(path|rect|circle|ellipse|polygon|polyline|line)\b/g) || []).length;

let previewBusy = false;
/** Show a partial color SVG (the Model SVG layer) while the model is still writing it. */
async function drawPreview(svg) {
  if (previewBusy) return; // drop frames rather than queue them
  previewBusy = true;
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  try {
    const im = new Image();
    im.src = url;
    await im.decode();
    setLayer('model', im);
    if (els.origLayer.value !== 'model') { els.origLayer.value = 'model'; refreshLayers(); }
  } catch {
    // a partial that doesn't render; the next one will
  } finally {
    URL.revokeObjectURL(url);
    previewBusy = false;
  }
}

const serverUrl = () => els.serverUrl.value.trim().replace(/\/+$/, '');

async function checkModel() {
  try {
    const res = await fetch(serverUrl() + '/health', { signal: AbortSignal.timeout(1500) });
    const s = await res.json();
    els.modelStatus.textContent = s.ready ? 'Local model: ready' : s.error ? 'Local model: error (see server window)' : 'Local model: loading…';
    els.modelStatus.className = 'modelStatus ' + (s.ready ? 'ok' : 'off');
    return s;
  } catch {
    els.modelStatus.textContent = 'Local model: not running (photos will use their own colors)';
    els.modelStatus.className = 'modelStatus off';
    return null;
  }
}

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
  source = { canvas, name, outW: w, outH: h, drawable, w, h, svgText };
  layers.delete('clusters'); layers.delete('borders');
  if (!layers.has('original')) layers.set('original', canvas);
  if (colorSVG && svgText === colorSVG) {
    layers.set('model', canvas);
    if (els.origLayer.value === 'model') els.origLayer.value = 'original'; // back to the photo once it's done
  }
  refreshLayers();
  els.err.width = cw; els.err.height = ch;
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
    effort: els.effort.value,
    invert: els.invert.checked,
    imageType: els.imageType.value,
    color: {
      mergeDelta: Number(els.merge.value),
      minWidth: Number(els.bwMin.value) > 0 ? Number(els.bwMin.value) : undefined,
      maxWidth: Number(els.bwMax.value) > 0 ? Number(els.bwMax.value) : undefined,
      groups: ensemble('ensGroups').map(({ m, w }) => ({ m, w })),
      groupAgree: Number(els.groupAgree.value),
      k: Number(els.clusterCount.value) || 16,
      lines: ensemble('ensLines').map(({ m, w }) => ({ m, w })),
      lineAgree: Number(els.lineAgree.value),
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
function run() {
  if (!source) return;
  freshWorker();
  const { canvas } = source;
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
  if (els.imageType.value === 'color') note = modelNote || (source.svgText ? 'Borders from the SVG\'s colors' : '');
  current = { id: msg.id, t0: msg.t0, note, kind: msg.type };
  els.downloadColor.classList.toggle('hidden', !(source.svgText && els.imageType.value === 'color'));
  busy = true;
  els.download.disabled = true;
  setStatus(msg.type === 'import' ? 'Importing…' : 'Fitting…');
  worker.postMessage(msg, [img.data.buffer]);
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
  // Simplify / detail brushes: re-fit the edited drawing with the painted maps.
  onRefit(model, lambdaMap, suppressMap) {
    pendingEdit = { model, lambdaMap, suppressMap };
    if (!busy) sendEdit();
  },
});

function sendEdit() {
  if (!pendingEdit || !hasFit) return;
  const { model, lambdaMap, suppressMap } = pendingEdit;
  pendingEdit = null;
  const id = ++jobId;
  current = { id, t0: performance.now(), note: '', kind: 'edit' };
  busy = true;
  setStatus('Re-fitting the painted areas…');
  worker.postMessage({ type: 'setModel', id, opts: options(), model, lambdaMap, suppressMap, refit: true });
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
    if (m.labels) showClusters(new Int32Array(m.labels));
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
    els.err.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(m.errorMap), canvas.width, canvas.height), 0, 0);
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

/** The Clusters layer: each region filled with its mean color. Scored against the original. */
function showClusters(labels) {
  const { canvas } = source;
  const W = canvas.width, H = canvas.height;
  const px = canvas.getContext('2d').getImageData(0, 0, W, H).data;
  const n = labels.reduce((a, b) => Math.max(a, b), 0) + 1;
  const sum = new Float64Array(n * 3), cnt = new Uint32Array(n);
  for (let i = 0; i < labels.length; i++) {
    const l = labels[i];
    sum[l * 3] += px[i * 4]; sum[l * 3 + 1] += px[i * 4 + 1]; sum[l * 3 + 2] += px[i * 4 + 2]; cnt[l]++;
  }
  const img = new ImageData(W, H);
  for (let i = 0; i < labels.length; i++) {
    const l = labels[i], c = cnt[l] || 1;
    img.data[i * 4] = sum[l * 3] / c; img.data[i * 4 + 1] = sum[l * 3 + 1] / c; img.data[i * 4 + 2] = sum[l * 3 + 2] / c; img.data[i * 4 + 3] = 255;
  }
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  c.getContext('2d').putImageData(img, 0, 0);
  layers.set('clusters', c);
  // How close the regions are to the original photo.
  if (analysis && current) {
    const a = document.createElement('canvas');
    a.width = analysis.W; a.height = analysis.H;
    const g = a.getContext('2d', { willReadFrequently: true });
    g.drawImage(c, 0, 0, analysis.W, analysis.H);
    const sc = score(analysis.rgba, g.getImageData(0, 0, analysis.W, analysis.H).data, analysis.W, analysis.H, { subject: analysis.subject, maps: analysis.maps });
    current.note = (current.note ? current.note + '\n' : '') + `Clusters vs original: ${fmtScore(sc)}`;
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
  drawOverlay();
  if (els.imageType.value === 'color' && els.useModel.checked) checkModel();
}
function scheduleRerun() {
  clearTimeout(rerunTimer);
  rerunTimer = setTimeout(() => { if (source) run(); }, 250);
}
els.imageType.addEventListener('change', () => {
  updateImageType();
  // A raster may need to go through the local model now, so start over from the file.
  if (lastFile && source?.name === lastFile.name) loadImageFile(lastFile.blob, lastFile.name).catch(fail);
  else scheduleRerun();
});
els.merge.addEventListener('input', () => { els.mergeOut.textContent = els.merge.value; scheduleRerun(); });
// Groups and lines re-run the fit; simplification starts over from the file.
for (const id of ['ensGroups', 'ensLines']) $(id).addEventListener('change', scheduleRerun);
for (const el of [els.clusterCount, els.groupAgree, els.lineAgree]) el.addEventListener('change', scheduleRerun);
for (const el of [$('ensSimplify'), els.simplifyStrength]) el.addEventListener('change', (e) => {
  if (e.target === els.useModel || e.target.closest?.('#modelOpts')) return;
  if (lastFile) loadImageFile(lastFile.blob, lastFile.name);
});
els.bwMin.addEventListener('change', scheduleRerun);
els.bwMax.addEventListener('change', scheduleRerun);
els.serverUrl.addEventListener('change', checkModel);
els.showImportance.addEventListener('change', drawOverlay);
els.rerunModel.addEventListener('click', () => { if (lastFile) loadImageFile(lastFile.blob, lastFile.name).catch(fail); });
els.downloadColor.addEventListener('click', () => {
  const text = colorSVG || source?.svgText;
  if (!text) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
  a.download = (source?.name || 'drawing').replace(/\.[^.]+$/, '') + '-color.svg';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
els.run.addEventListener('click', run);
els.download.addEventListener('click', download);
els.widthMode.addEventListener('change', () => { updateWidthInputs(); scheduleRefit(); });
els.w1.addEventListener('change', scheduleRefit);
els.w2.addEventListener('change', scheduleRefit);
els.lambda.addEventListener('input', () => { updateLambda(); scheduleRefit(); });
els.maxDim.addEventListener('change', () => { if (source) setSource(source.drawable, source.w, source.h, source.name, source.svgText); });
for (const el of [els.origLayer, els.underLayer]) el.addEventListener('change', refreshLayers);
els.underOpacity.addEventListener('input', () => { els.ghostCanvas.style.opacity = els.underOpacity.value; });
els.useModel.addEventListener('change', () => {
  els.modelOpts.classList.toggle('hidden', !els.useModel.checked);
  if (els.useModel.checked) checkModel();
});

function fail(err) { setStatus('Could not read that image. ' + (err?.message || '')); }

updateWidthInputs();
updateLambda();
updateImageType();
els.mergeOut.textContent = els.merge.value;
