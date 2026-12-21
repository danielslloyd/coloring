// Runs the fitting pipeline off the main thread. Keeps the current fit so that changing
// simplicity or line widths re-fits from a warm start instead of starting over.
import { prepareTarget } from './raster.js';
import { colorTarget } from './regions.js';
import { fitDrawing, refit, importModel } from './fitter.js';
import { toSVG } from './svg.js';

let state = null; // { fitter, W, H, outW, outH, cache: [{lambda, mode, model}] }

function post(id, type, extra, transfer) {
  self.postMessage({ id, type, ...extra }, transfer || []);
}

function done(id, result, t0) {
  const { W, H, outW, outH } = state;
  const lambda = result.fitter.opts.lambda, mode = result.fitter.opts.widthMode;
  state.fitter = result.fitter;
  state.cache.push({ lambda, mode, model: result.model });
  if (state.cache.length > 24) state.cache.shift();
  post(id, 'done', {
    svg: toSVG(result.model, W, H, { outW, outH }), model: result.model, iou: result.iou, loss: result.loss,
    strokes: result.strokes, nodes: result.nodes, ms: performance.now() - t0, errorMap: result.errorMap.buffer,
    missMap: result.missMap.buffer, extraMap: result.extraMap.buffer, terms: result.terms, strokeValue: result.strokeValue.buffer, ...state.info,
  }, [result.errorMap.buffer, result.missMap.buffer, result.extraMap.buffer, result.strokeValue.buffer]);
}

function progress(id) {
  const { W, H, outW, outH } = state;
  return (p) => post(id, 'progress', { ...p, svg: toSVG(p.model, W, H, { outW, outH }) });
}

/** Cached model closest to the requested simplicity (on a log scale), preferring the same width mode. */
function nearest(lambda, mode) {
  let best = null, bestD = Infinity;
  for (const c of state.cache) {
    const d = Math.abs(Math.log(c.lambda) - Math.log(lambda)) + (c.mode === mode ? 0 : 0.5);
    if (d < bestD) { bestD = d; best = c; }
  }
  return best;
}

self.onmessage = (e) => {
  const m = e.data;
  const { id } = m;
  try {
    const t0 = performance.now();
    if (m.type === 'fit' || m.type === 'import') {
      const pixels = new Uint8ClampedArray(m.data);
      let target, info = {};
      if (m.target) {
        // Color images: the page already turned the border votes into a target.
        target = { T: new Float32Array(m.target.T), ink: new Uint8Array(m.target.ink), Wt: m.target.Wt ? new Float32Array(m.target.Wt) : null };
        info = m.info || {};
      } else if (m.opts.imageType === 'color') {
        post(id, 'stage', { msg: 'Finding color regions…' });
        target = colorTarget(pixels, m.width, m.height, m.opts.color);
        info = { regions: target.regions, borders: target.borders };
        post(id, 'target', { ...info, T: target.T.buffer.slice(0), labels: target.labels.buffer.slice(0) });
      } else {
        target = prepareTarget(pixels, m.width, m.height, m.opts);
      }
      state = { W: m.width, H: m.height, outW: m.outW, outH: m.outH, cache: [], info };
      if (m.type === 'fit') {
        post(id, 'stage', { msg: 'Tracing first guess…' });
        done(id, fitDrawing(target, m.width, m.height, m.opts, progress(id)), t0);
      } else {
        const r = importModel(target, m.width, m.height, m.opts, m.model);
        // Remember the exact import as the most detailed version.
        state.cache.push({ lambda: 1e-3, mode: m.opts.widthMode, model: r.model });
        done(id, r, t0);
      }
    } else if (m.type === 'setModel') {
      // The brush editor changed the model. It becomes the base for later re-fits; with
      // refit set, re-fit it now so painted simplify/detail areas take effect.
      if (!state) throw new Error('Nothing to edit yet.');
      const f = state.fitter;
      Object.assign(f.opts, m.opts, { lambdaMap: m.lambdaMap || null, suppressMap: m.suppressMap || null });
      // Border or importance brushes changed: trace the new target from here on.
      if (m.target) f.setTarget({ T: new Float32Array(m.target.T), ink: new Uint8Array(m.target.ink), Wt: m.target.Wt ? new Float32Array(m.target.Wt) : null });
      state.cache = [{ lambda: f.opts.lambda, mode: f.opts.widthMode, model: m.model }];
      if (m.refit) done(id, refit(f, m.model, progress(id)), t0);
      else post(id, 'stored', {});
    } else if (m.type === 'refit') {
      if (!state) throw new Error('Nothing to re-fit yet.');
      const f = state.fitter;
      Object.assign(f.opts, m.opts);
      const from = nearest(f.opts.lambda, f.opts.widthMode);
      done(id, refit(f, from.model, progress(id)), t0);
    }
  } catch (err) {
    post(id, 'error', { msg: String((err && err.stack) || err) });
  }
};
