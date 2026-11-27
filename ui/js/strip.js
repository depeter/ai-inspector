// The prompt strip: a request drawn as a tape of its chunks in the order they
// are sent, with an ink bar underneath marking how far the cache reached.

import { h, num, pct, catLabel, showTip, hideTip, tipRows } from './core.js';

/** Fold slivers into their left neighbour so a long history does not dissolve into gaps. */
export function simplify(bands, minTokens) {
  const out = [];
  for (const b of bands) {
    const last = out[out.length - 1];
    if (last && (b.tokens < minTokens || last.category === b.category)) {
      last.tokens += b.tokens;
      last.count += b.count || 1;
      if (b.tokens > last.biggest) {
        last.biggest = b.tokens;
        if (b.tokens >= minTokens) last.category = b.category;
      }
    } else out.push({ ...b, count: b.count || 1, biggest: b.tokens });
  }
  return out;
}

/**
 * @param {Array<{category:string, tokens:number, label?:string, from?:number}>} bands
 * @param {{max:number, total:number, cached?:number|null, big?:boolean, onPick?:(band)=>void, describe?:(band)=>Node}} opts
 */
export function strip(bands, opts) {
  const { max, total, cached, big, onPick } = opts;
  const shown = simplify(bands, max * (big ? 0.0015 : 0.004));
  const fill = h('div', { class: 'strip-fill', style: { width: `${Math.max(0.2, (total / max) * 100)}%` } },
    shown.map((b) => {
      const el = h('div', {
        class: 'band',
        dataset: { cat: b.category },
        style: { flexGrow: String(Math.max(1, b.tokens)) },
        onmousemove: (e) => showTip(e, opts.describe ? opts.describe(b) : tipRows(b.label || catLabel(b.category), [
          ['Tokens', num(b.tokens)],
          ['Share of this request', pct(total ? b.tokens / total : null)],
          b.count > 1 ? ['Chunks', num(b.count)] : null,
        ])),
        onmouseleave: hideTip,
        onclick: onPick ? (e) => {
          e.preventDefault();
          e.stopPropagation();
          onPick(b);
        } : null,
      });
      el._band = b;
      return el;
    }));
  const el = h('div', { class: big ? 'strip big' : 'strip' }, fill);
  if (cached != null && cached > 0) {
    el.append(h('div', {
      class: 'strip-cached',
      style: { width: `${Math.min(100, (cached / max) * 100)}%` },
      onmousemove: (e) => showTip(e, tipRows('Served from cache', [['Cached tokens', num(cached)], ['Of input', pct(total ? cached / total : null)]])),
      onmouseleave: hideTip,
    }));
  }
  return el;
}
