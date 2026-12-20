// Skeletonization and tracing a skeleton into a graph of pixel chains.

const DX = [0, 1, 1, 1, 0, -1, -1, -1];
const DY = [-1, -1, 0, 1, 1, 1, 0, -1];

/**
 * Zhang-Suen thinning. Returns a new Uint8Array with a 1-pixel-wide skeleton.
 * @param {Uint8Array} mask
 */
export function thin(mask, w, h) {
  const img = new Uint8Array(w * h);
  // Keep a 1px empty border so neighbour lookups never leave the image.
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) img[y * w + x] = mask[y * w + x] ? 1 : 0;
  let candidates = [];
  for (let i = 0; i < img.length; i++) if (img[i]) candidates.push(i);
  const del = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (let pass = 0; pass < 2; pass++) {
      del.length = 0;
      const nextCand = [];
      for (const i of candidates) {
        if (!img[i]) continue;
        nextCand.push(i);
        const p2 = img[i - w], p3 = img[i - w + 1], p4 = img[i + 1], p5 = img[i + w + 1];
        const p6 = img[i + w], p7 = img[i + w - 1], p8 = img[i - 1], p9 = img[i - w - 1];
        const b = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
        if (b < 2 || b > 6) continue;
        const a = (!p2 && p3) + (!p3 && p4) + (!p4 && p5) + (!p5 && p6) +
                  (!p6 && p7) + (!p7 && p8) + (!p8 && p9) + (!p9 && p2);
        if (a !== 1) continue;
        if (pass === 0) {
          if (p2 * p4 * p6 || p4 * p6 * p8) continue;
        } else {
          if (p2 * p4 * p8 || p2 * p6 * p8) continue;
        }
        del.push(i);
      }
      for (const i of del) img[i] = 0;
      if (del.length) changed = true;
      candidates = nextCand;
    }
  }
  return img;
}

/** Number of separate skeleton branches leaving pixel i (0->1 transitions around it). */
function branches(img, i, w) {
  let n = 0;
  for (let k = 0; k < 8; k++) {
    const a = img[i + DY[k] * w + DX[k]];
    const b = img[i + DY[(k + 1) & 7] * w + DX[(k + 1) & 7]];
    if (!a && b) n++;
  }
  return n;
}

/**
 * Trace a 1px skeleton into a graph.
 * Nodes are junctions and end points; edges are pixel chains between them.
 * Closed loops with no junction get a node inserted at an arbitrary pixel.
 * Coordinates are pixel centers. The skeleton must have an empty 1px border.
 * @returns {{nodes: {x:number,y:number}[], edges: {a:number,b:number,pts:number[][]}[]}}
 */
export function traceSkeleton(img, w, h) {
  const nodeOf = new Int32Array(w * h).fill(-1);
  const isNodePx = new Uint8Array(w * h);
  const nodes = [];
  for (let i = 0; i < img.length; i++) {
    if (!img[i]) continue;
    const br = branches(img, i, w);
    if (br !== 2) isNodePx[i] = 1;
  }
  // Cluster adjacent node pixels into one node at their centroid.
  const stack = [];
  for (let i = 0; i < img.length; i++) {
    if (!isNodePx[i] || nodeOf[i] >= 0) continue;
    const id = nodes.length;
    let sx = 0, sy = 0, n = 0;
    stack.push(i); nodeOf[i] = id;
    while (stack.length) {
      const j = stack.pop();
      sx += j % w; sy += (j / w) | 0; n++;
      for (let k = 0; k < 8; k++) {
        const m = j + DY[k] * w + DX[k];
        if (isNodePx[m] && nodeOf[m] < 0) { nodeOf[m] = id; stack.push(m); }
      }
    }
    nodes.push({ x: sx / n + 0.5, y: sy / n + 0.5 });
  }
  const visited = new Uint8Array(w * h);
  const edges = [];
  const seenNodePair = new Set();
  const px = (i) => [(i % w) + 0.5, ((i / w) | 0) + 0.5];

  // Walk from pixel `start` (a chain pixel) away from `from`, until reaching a node pixel.
  function walk(startNode, start) {
    const pts = [[nodes[startNode].x, nodes[startNode].y]];
    let cur = start;
    for (;;) {
      visited[cur] = 1;
      pts.push(px(cur));
      let next = -1, endNode = -1;
      // Prefer 4-neighbours so staircase pixels are not skipped.
      for (const order of [[0, 2, 4, 6], [1, 3, 5, 7]]) {
        for (const k of order) {
          const m = cur + DY[k] * w + DX[k];
          if (!img[m]) continue;
          if (isNodePx[m]) {
            if (endNode < 0 && !(nodeOf[m] === startNode && pts.length <= 2)) endNode = nodeOf[m];
          } else if (!visited[m] && next < 0) next = m;
        }
        if (next >= 0) break;
      }
      if (next >= 0) { cur = next; continue; }
      if (endNode < 0) {
        // Dead end that is not a node (rare thinning artifact): end the chain here as its own node.
        endNode = nodes.length;
        const [x, y] = px(cur);
        nodes.push({ x, y });
      }
      pts.push([nodes[endNode].x, nodes[endNode].y]);
      return { a: startNode, b: endNode, pts };
    }
  }

  for (let i = 0; i < img.length; i++) {
    if (!isNodePx[i]) continue;
    const id = nodeOf[i];
    for (let k = 0; k < 8; k++) {
      const m = i + DY[k] * w + DX[k];
      if (!img[m]) continue;
      if (isNodePx[m]) {
        const other = nodeOf[m];
        if (other !== id) {
          const key = id < other ? id + ',' + other : other + ',' + id;
          if (!seenNodePair.has(key)) {
            seenNodePair.add(key);
            edges.push({ a: id, b: other, pts: [[nodes[id].x, nodes[id].y], [nodes[other].x, nodes[other].y]] });
          }
        }
      } else if (!visited[m]) {
        edges.push(walk(id, m));
      }
    }
  }
  // Remaining unvisited pixels form closed loops.
  for (let i = 0; i < img.length; i++) {
    if (!img[i] || visited[i] || isNodePx[i]) continue;
    const id = nodes.length;
    const [x, y] = px(i);
    nodes.push({ x, y });
    isNodePx[i] = 1; nodeOf[i] = id; visited[i] = 1;
    for (let k = 0; k < 8; k++) {
      const m = i + DY[k] * w + DX[k];
      if (img[m] && !visited[m] && !isNodePx[m]) { edges.push(walk(id, m)); break; }
    }
  }
  return { nodes, edges };
}
