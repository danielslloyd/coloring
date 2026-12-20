// UI for the raster-to-SVG fitter.
import { importSVG, svgSize, withSize } from './svgimport.js';

const $ = (id) => document.getElementById(id);
const els = {
  file: $('file'), drop: $('drop'), sample: $('sample'), run: $('run'), download: $('download'),
  status: $('status'), orig: $('orig'), err: $('err'), fit: $('fit'), ghost: $('ghost'), ghostCanvas: $('ghostCanvas'),
  widthMode: $('widthMode'), widthInputs: $('widthInputs'), w1: $('w1'), w2: $('w2'),
  lambda: $('lambda'), lambdaOut: $('lambdaOut'), effort: $('effort'), maxDim: $('maxDim'), invert: $('invert'),
  imageType: $('imageType'), colorOpts: $('colorOpts'), merge: $('merge'), mergeOut: $('mergeOut'),
  bwMin: $('bwMin'), bwMax: $('bwMax'), modelStatus: $('modelStatus'), serverUrl: $('serverUrl'), temp: $('temp'),
  downloadColor: $('downloadColor'), stopModel: $('stopModel'),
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
  const seq = ++loadSeq;
  modelCtrl?.abort();
  if (!isSVG && els.imageType.value === 'color') {
    const svg = await colorSVGFromModel(blob, name);
    if (seq !== loadSeq) return; // another image was loaded meanwhile
    if (svg) {
      colorSVG = svg;
      blob = new Blob([svg], { type: 'image/svg+xml' });
      return loadImageFile2(blob, name, true);
    }
  }
  return loadImageFile2(blob, name, isSVG);
}

/**
 * Send an image to the local Unlimited-SVG server. Returns the color SVG text, or null when the
 * server is not running (then the region pipeline works on the image's own colors).
 */
async function colorSVGFromModel(blob, name) {
  const status = await checkModel();
  if (!status?.ready) {
    modelNote = status?.error ? `Local model error: ${status.error}` : 'Local model not running, so borders come straight from the image colors (best for flat-color art)';
    return null;
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const s = Math.min(1, 2048 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * s); c.height = Math.round(img.naturalHeight * s);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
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
        body: JSON.stringify({ image: c.toDataURL('image/png'), temperature: Number(els.temp.value) || 0, stream: true }),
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
            drawPreview(latest, img.naturalWidth, img.naturalHeight);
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
      modelNote = `Stopped the local model after ${secs} s and used the ${countShapes(latest)} shapes it had drawn`;
      return latest;
    }
    if (!final) throw new Error('the server closed the connection');
    modelNote = `Color SVG from local model in ${secs} s` +
      (final.stopped === 'loop' ? ' (it started repeating itself, so the repeats were cut off)' :
       final.stopped === 'length' ? ' (it hit the length limit, so parts may be missing)' : '');
    return final.svg;
  } catch (err) {
    if (err.name === 'AbortError') return null; // superseded by another image
    modelNote = `Local model failed (${err.message}), so borders come straight from the image colors`;
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

const countShapes = (svg) => (svg.match(/<(path|rect|circle|ellipse|polygon|polyline|line)\b/g) || []).length;

let previewBusy = false;
/** Show a partial color SVG in the Original panel while the model is still writing it. */
async function drawPreview(svg, w, h) {
  if (previewBusy) return; // drop frames rather than queue them
  previewBusy = true;
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  try {
    const im = new Image();
    im.src = url;
    await im.decode();
    const maxDim = Math.max(100, Number(els.maxDim.value) || 800);
    const s = Math.min(1, maxDim / Math.max(w, h));
    const cw = Math.max(1, Math.round(w * s)), ch = Math.max(1, Math.round(h * s));
    if (els.orig.width !== cw || els.orig.height !== ch) { els.orig.width = cw; els.orig.height = ch; }
    const g = els.orig.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, cw, ch);
    g.drawImage(im, 0, 0, cw, ch);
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
  for (const c of [els.orig, els.ghostCanvas]) {
    c.width = cw; c.height = ch;
    c.getContext('2d').drawImage(canvas, 0, 0);
  }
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
    },
  };
}

function freshWorker() {
  if (worker) worker.terminate();
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = onWorkerMessage;
  hasFit = false;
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
  }
  if (m.type === 'progress') {
    showSVG(m.svg);
    const n = m.model.strokes.length;
    const verb = current.kind === 'refit' ? 'Re-fitting' : 'Round';
    setStatus(m.stage === 'init' ? `First guess: ${n} curves. Refining…` : `${verb} ${m.round}: ${n} curves`);
  }
  if (m.type === 'done') {
    busy = false;
    hasFit = true;
    showSVG(m.svg);
    lastSVG = m.svg;
    els.download.disabled = false;
    els.err.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(m.errorMap), canvas.width, canvas.height), 0, 0);
    const regions = m.regions ? `\n${m.regions} color regions, ${m.borders} borders` : '';
    const widths = m.model.classW.length ? `\nWidths: ${m.model.classW.map((w) => w.toFixed(1)).join(', ')}` : '';
    const what = current.kind === 'refit' ? 'Re-fitted' : current.kind === 'import' ? 'Imported' : 'Done';
    setStatus(`${what} in ${((performance.now() - current.t0) / 1000).toFixed(1)} s` +
      (current.note ? `\n${current.note}` : '') +
      `${regions}\n${m.strokes} curves, ${m.nodes} points\nMatch (IoU): ${(m.iou * 100).toFixed(1)}%${widths}`);
    if (refitPending) requestRefit();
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
  if (els.imageType.value === 'color') checkModel();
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
els.bwMin.addEventListener('change', scheduleRerun);
els.bwMax.addEventListener('change', scheduleRerun);
els.serverUrl.addEventListener('change', checkModel);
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
els.ghost.addEventListener('change', () => els.ghostCanvas.classList.toggle('hidden', !els.ghost.checked));

function fail(err) { setStatus('Could not read that image. ' + (err?.message || '')); }

updateWidthInputs();
updateLambda();
updateImageType();
els.mergeOut.textContent = els.merge.value;
