// UI for the raster-to-SVG fitter.

const $ = (id) => document.getElementById(id);
const els = {
  file: $('file'), drop: $('drop'), sample: $('sample'), run: $('run'), download: $('download'),
  status: $('status'), orig: $('orig'), err: $('err'), fit: $('fit'), ghost: $('ghost'), ghostCanvas: $('ghostCanvas'),
  widthMode: $('widthMode'), widthInputs: $('widthInputs'), w1: $('w1'), w2: $('w2'),
  lambda: $('lambda'), lambdaOut: $('lambdaOut'), effort: $('effort'), maxDim: $('maxDim'), invert: $('invert'),
};

let source = null;   // { canvas, name, outW, outH }
let lastSVG = null;
let jobId = 0;
let worker = null;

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
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    let w = img.naturalWidth || 1024, h = img.naturalHeight || 1024;
    setSource(img, w, h, name);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function setSource(drawable, w, h, name) {
  const maxDim = Math.max(100, Number(els.maxDim.value) || 800);
  const scale = Math.min(1, maxDim / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
  const canvas = document.createElement('canvas');
  canvas.width = cw; canvas.height = ch;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, cw, ch);
  ctx.drawImage(drawable, 0, 0, cw, ch);
  source = { canvas, name, outW: w, outH: h, drawable, w, h };
  for (const c of [els.orig, els.ghostCanvas]) {
    c.width = cw; c.height = ch;
    c.getContext('2d').drawImage(canvas, 0, 0);
  }
  els.err.width = cw; els.err.height = ch;
  els.err.getContext('2d').clearRect(0, 0, cw, ch);
  els.fit.innerHTML = '';
  els.run.disabled = false;
  els.download.disabled = true;
  setStatus(`${name}: ${w}×${h}${scale < 1 ? `, working at ${cw}×${ch}` : ''}`);
  run();
}

function makeSample() {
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
  };
}

function run() {
  if (!source) return;
  if (worker) worker.terminate();
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  const id = ++jobId;
  const { canvas } = source;
  const img = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
  const t0 = performance.now();
  els.download.disabled = true;
  setStatus('Fitting…');
  worker.onmessage = (e) => {
    const m = e.data;
    if (m.id !== id) return;
    if (m.type === 'stage') setStatus(m.msg);
    if (m.type === 'progress') {
      showSVG(m.svg);
      const n = m.model.strokes.length;
      setStatus(m.stage === 'init'
        ? `First guess: ${n} curves. Refining…`
        : `Round ${m.round} of ${m.rounds}: ${n} curves`);
    }
    if (m.type === 'done') {
      showSVG(m.svg);
      lastSVG = m.svg;
      els.download.disabled = false;
      const ctx = els.err.getContext('2d');
      ctx.putImageData(new ImageData(new Uint8ClampedArray(m.errorMap), canvas.width, canvas.height), 0, 0);
      const widths = m.model.classW.length ? `\nWidths: ${m.model.classW.map((w) => w.toFixed(1)).join(', ')}` : '';
      setStatus(`Done in ${((performance.now() - t0) / 1000).toFixed(1)} s\n${m.strokes} curves, ${m.nodes} points\nMatch (IoU): ${(m.iou * 100).toFixed(1)}%${widths}`);
      worker.terminate(); worker = null;
    }
    if (m.type === 'error') {
      setStatus('Something went wrong:\n' + m.msg);
      console.error(m.msg);
    }
  };
  worker.postMessage({
    id, width: canvas.width, height: canvas.height, data: img.data.buffer,
    opts: options(), outW: source.outW, outH: source.outH,
  }, [img.data.buffer]);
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
els.run.addEventListener('click', run);
els.download.addEventListener('click', download);
els.widthMode.addEventListener('change', updateWidthInputs);
els.lambda.addEventListener('input', updateLambda);
els.maxDim.addEventListener('change', () => { if (source) setSource(source.drawable, source.w, source.h, source.name); });
els.ghost.addEventListener('change', () => els.ghostCanvas.classList.toggle('hidden', !els.ghost.checked));

function fail(err) { setStatus('Could not read that image. ' + (err?.message || '')); }

updateWidthInputs();
updateLambda();
