// Runs the fitting pipeline off the main thread.
import { prepareTarget } from './raster.js';
import { fitDrawing } from './fitter.js';
import { toSVG } from './svg.js';

self.onmessage = (e) => {
  const { id, width: W, height: H, data, opts, outW, outH } = e.data;
  try {
    const t0 = performance.now();
    const target = prepareTarget(new Uint8ClampedArray(data), W, H, opts);
    self.postMessage({ id, type: 'stage', msg: 'Tracing first guess…' });
    const result = fitDrawing(target, W, H, opts, (p) => {
      self.postMessage({ id, type: 'progress', ...p, svg: toSVG(p.model, W, H, { outW, outH }) });
    });
    const svg = toSVG(result.model, W, H, { outW, outH });
    self.postMessage({
      id, type: 'done', svg, model: result.model, iou: result.iou, loss: result.loss,
      strokes: result.strokes, nodes: result.nodes, ms: performance.now() - t0,
      errorMap: result.errorMap.buffer,
    }, [result.errorMap.buffer]);
  } catch (err) {
    self.postMessage({ id, type: 'error', msg: String(err && err.stack || err) });
  }
};
