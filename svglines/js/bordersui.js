// The Borders list: one row per method instance, with an on/off box, a weight slider,
// settings that fold out, duplicate and remove. Hovering a row reports it, so the page can
// show that instance's vote.
import { METHODS, newInstance, describe } from './borders.js';

const STORE = 'svglines.borders.v2';

export function loadInstances(fallback) {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE));
    // Methods that no longer exist (such as Unlimited-SVG) are dropped.
    const known = Array.isArray(saved) ? saved.filter((s) => METHODS[s.method]) : [];
    if (known.length) {
      return known.map((s) => Object.assign(newInstance(s.method, s.params, s.weight), { on: s.on !== false }));
    }
  } catch { /* fall through */ }
  return fallback();
}

function save(list) {
  try { localStorage.setItem(STORE, JSON.stringify(list.map(({ method, params, weight, on }) => ({ method, params, weight, on })))); } catch { /* private mode */ }
}

/**
 * @param {HTMLElement} root
 * @param {object[]} list instances (edited in place)
 * @param {{onChange:(what:'weight'|'settings')=>void, onHover:(inst:object|null)=>void}} cb
 */
export function bordersUI(root, list, cb) {
  const open = new Set();
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  function paramInput(inst, d) {
    const p = inst.params;
    const wrap = el('label', d.type === 'check' ? 'inline' : 'col');
    let input;
    if (d.type === 'check') {
      input = el('input'); input.type = 'checkbox'; input.checked = !!p[d.key];
      wrap.append(input, ' ' + d.label);
      input.onchange = () => { p[d.key] = input.checked; changed('settings'); };
    } else if (d.type === 'select') {
      input = el('select');
      for (const [v, t] of d.options) { const o = el('option', null, t); o.value = v; input.append(o); }
      input.value = p[d.key];
      wrap.append(d.label + ' ', input);
      input.onchange = () => { p[d.key] = input.value; changed('settings'); render(); };
    } else {
      const out = el('output', null, String(p[d.key]));
      input = el('input'); input.type = 'range'; input.min = d.min; input.max = d.max; input.step = d.step; input.value = p[d.key];
      const head = el('span', 'paramHead'); head.append(d.label + ' ', out);
      wrap.append(head, input);
      input.oninput = () => { out.textContent = input.value; };
      input.onchange = () => { p[d.key] = Number(input.value); changed('settings'); };
    }
    return wrap;
  }

  function row(inst, idx) {
    const r = el('div', 'bRow' + (inst.on ? '' : ' off'));
    r.dataset.id = inst.id;
    const top = el('div', 'bTop');
    const on = el('input'); on.type = 'checkbox'; on.checked = inst.on; on.title = 'Use this method';
    on.onchange = () => { inst.on = on.checked; r.classList.toggle('off', !inst.on); changed('weight'); };
    const name = el('button', 'bName linkish', describe(inst)); name.type = 'button'; name.title = 'Settings';
    name.onclick = () => { open.has(inst.id) ? open.delete(inst.id) : open.add(inst.id); render(); };
    const w = el('input'); w.type = 'range'; w.min = 0; w.max = 3; w.step = 0.1; w.value = inst.weight; w.title = 'Weight';
    const wOut = el('output', 'bWeight', inst.weight.toFixed(1));
    w.oninput = () => { wOut.textContent = Number(w.value).toFixed(1); };
    w.onchange = () => { inst.weight = Number(w.value); changed('weight'); };
    const dup = el('button', 'icon', '⧉'); dup.type = 'button'; dup.title = 'Add a copy to change its settings';
    dup.onclick = () => { const c = newInstance(inst.method, inst.params, inst.weight); list.splice(idx + 1, 0, c); open.add(c.id); changed('settings'); render(); };
    const del = el('button', 'icon', '✕'); del.type = 'button'; del.title = 'Remove';
    del.onclick = () => { list.splice(idx, 1); changed('settings'); render(); cb.onHover(null); };
    top.append(on, name, w, wOut, dup, del);
    r.append(top);
    if (open.has(inst.id)) {
      const box = el('div', 'bParams');
      for (const d of METHODS[inst.method].params) {
        if (d.showIf && !d.showIf(inst.params)) continue;
        box.append(paramInput(inst, d));
      }
      r.append(box);
    }
    r.onmouseenter = () => cb.onHover(inst);
    r.onmouseleave = () => cb.onHover(null);
    return r;
  }

  function render() {
    root.replaceChildren(...list.map(row));
  }

  function changed(what) {
    save(list);
    // Labels show settings, so refresh them (without rebuilding open rows mid-drag).
    for (const r of root.children) {
      const inst = list.find((i) => i.id === r.dataset.id);
      if (inst) r.querySelector('.bName').textContent = describe(inst);
    }
    cb.onChange(what);
  }

  render();
  return {
    render,
    add(method) { const c = newInstance(method); list.push(c); open.add(c.id); changed('settings'); render(); },
    highlight(id) { for (const r of root.children) r.classList.toggle('hot', r.dataset.id === id); },
  };
}
