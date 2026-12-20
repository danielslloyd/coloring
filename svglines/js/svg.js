// SVG export for a fitted model snapshot.

const f = (v) => {
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? '0' : String(r);
};

/**
 * Join strokes into longer paths through nodes where exactly two strokes of equal width meet.
 * @returns {{w:number, d:string}[]}
 */
export function toPaths(model) {
  const { nodes, strokes } = model;
  const inc = nodes.map(() => []);
  strokes.forEach((s, k) => { inc[s.a].push(k); if (s.b !== s.a) inc[s.b].push(k); });
  const used = new Uint8Array(strokes.length);
  const sameW = (a, b) => Math.round(strokes[a].w * 10) === Math.round(strokes[b].w * 10);
  const passThrough = (n, from) => {
    if (inc[n].length !== 2) return -1;
    const other = inc[n][0] === from ? inc[n][1] : inc[n][0];
    return !used[other] && sameW(from, other) ? other : -1;
  };
  const seg = (k, forward) => {
    const s = strokes[k];
    const A = nodes[s.a], Bn = nodes[s.b];
    const c = s.c;
    return forward
      ? { start: A, cmd: `C${f(c[0])},${f(c[1])} ${f(c[2])},${f(c[3])} ${f(Bn[0])},${f(Bn[1])}`, end: s.b }
      : { start: Bn, cmd: `C${f(c[2])},${f(c[3])} ${f(c[0])},${f(c[1])} ${f(A[0])},${f(A[1])}`, end: s.a };
  };
  const paths = [];
  // Start chains at nodes that are not simple pass-throughs, then handle closed loops.
  const order = [];
  strokes.forEach((s, k) => { if (inc[s.a].length !== 2 || inc[s.b].length !== 2) order.push(k); });
  strokes.forEach((_, k) => order.push(k));
  for (const k0 of order) {
    if (used[k0]) continue;
    const s0 = strokes[k0];
    // Walk backwards first so the path starts at a chain end.
    // Strokes touching a chain end come first in `order`, so only loops start mid-chain.
    const startK = k0;
    const startFwd = passThrough(s0.a, k0) < 0 || passThrough(s0.b, k0) >= 0;
    const first = seg(startK, startFwd);
    used[startK] = 1;
    let d = `M${f(first.start[0])},${f(first.start[1])} ${first.cmd}`;
    let endNode = first.end, cur = startK;
    for (;;) {
      const nk = passThrough(endNode, cur);
      if (nk < 0) break;
      const fwd = strokes[nk].a === endNode;
      const sg = seg(nk, fwd);
      used[nk] = 1;
      d += ` ${sg.cmd}`;
      endNode = sg.end; cur = nk;
    }
    const startNode = startFwd ? s0.a : s0.b;
    if (endNode === startNode) d += 'Z';
    paths.push({ w: s0.w, d });
  }
  return paths;
}

/**
 * Build an SVG document.
 * @param {object} model snapshot from Fitter
 * @param {number} W working width (viewBox)
 * @param {number} H working height
 * @param {{outW?:number,outH?:number,color?:string}} opt
 */
export function toSVG(model, W, H, opt = {}) {
  const paths = toPaths(model);
  const color = opt.color || '#000';
  const groups = new Map();
  for (const p of paths) {
    const key = String(Math.round(p.w * 10) / 10);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p.d);
  }
  let body = '';
  for (const [w, ds] of groups) {
    body += `  <g stroke-width="${w}">\n` + ds.map((d) => `    <path d="${d}"/>`).join('\n') + '\n  </g>\n';
  }
  const ow = opt.outW || W, oh = opt.outH || H;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${ow}" height="${oh}">
 <g id="lines" fill="none" stroke="${color}" stroke-linecap="round" stroke-linejoin="round">
${body} </g>
</svg>
`;
}
