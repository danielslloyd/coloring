// Face and person boxes, found in the page with MediaPipe Tasks (WebAssembly, runs locally).
// Loaded on first use from the CDN; if that fails (offline, blocked), detection returns nothing
// and everything else still works.

const VERSION = '1.5.0';
const WASM = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VERSION}/wasm`;
const FACE_MODEL = 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';
const OBJECT_MODEL = 'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite';

let loading = null;

async function load() {
  const vision = await import(`https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VERSION}/vision_bundle.mjs`);
  const files = await vision.FilesetResolver.forVisionTasks(WASM);
  const [face, objects] = await Promise.all([
    vision.FaceDetector.createFromOptions(files, {
      baseOptions: { modelAssetPath: FACE_MODEL }, runningMode: 'IMAGE', minDetectionConfidence: 0.5,
    }),
    vision.ObjectDetector.createFromOptions(files, {
      baseOptions: { modelAssetPath: OBJECT_MODEL }, runningMode: 'IMAGE', scoreThreshold: 0.35,
      categoryAllowlist: ['person'], maxResults: 20,
    }),
  ]);
  return { face, objects };
}

const box = (b, s) => ({ x: b.originX * s, y: b.originY * s, w: b.width * s, h: b.height * s });

/**
 * Find faces and people in a canvas. Boxes come back in the canvas's pixels.
 * The short-range face model expects faces of a reasonable size, so small faces are also looked
 * for in overlapping tiles.
 * @returns {Promise<{faces: object[], people: object[], error?: string}>}
 */
export async function detect(canvas) {
  try {
    loading ??= load();
    const { face, objects } = await loading;
    const people = objects.detect(canvas).detections.map((d) => ({ ...box(d.boundingBox, 1), score: d.categories[0]?.score ?? 0 }));
    const faces = face.detect(canvas).detections.map((d) => ({ ...box(d.boundingBox, 1), score: d.categories[0]?.score ?? 0 }));
    // Tiles: 2×2 with overlap, each scaled up, for faces too small for the whole-image pass.
    const W = canvas.width, H = canvas.height, tw = Math.ceil(W * 0.6), th = Math.ceil(H * 0.6);
    const tile = document.createElement('canvas');
    tile.width = tw * 2; tile.height = th * 2;
    const g = tile.getContext('2d');
    for (const [tx, ty] of [[0, 0], [W - tw, 0], [0, H - th], [W - tw, H - th]]) {
      g.drawImage(canvas, tx, ty, tw, th, 0, 0, tile.width, tile.height);
      for (const d of face.detect(tile).detections) {
        const b = box(d.boundingBox, 0.5);
        faces.push({ x: b.x + tx, y: b.y + ty, w: b.w, h: b.h, score: d.categories[0]?.score ?? 0 });
      }
    }
    return { faces: dedupe(faces), people: dedupe(people) };
  } catch (err) {
    loading = null;
    console.warn('Detection unavailable:', err);
    return { faces: [], people: [], error: err?.message || String(err) };
  }
}

/** Drop boxes that mostly overlap a higher-scoring one. */
function dedupe(boxes) {
  const out = [];
  for (const b of [...boxes].sort((p, q) => q.score - p.score)) {
    if (!out.some((o) => iou(o, b) > 0.4)) out.push(b);
  }
  return out;
}

function iou(a, b) {
  const x = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const y = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const i = x * y;
  return i / (a.w * a.h + b.w * b.h - i);
}
