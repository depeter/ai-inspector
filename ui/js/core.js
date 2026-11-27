// Shared helpers: DOM builder, API client, formatting, tooltip.
// All captured text is inserted as text nodes, never as HTML.

export const state = { status: null, categories: [], currency: 'USD' };

export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && !k.startsWith('aria') && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function replace(target, ...children) {
  target.replaceChildren();
  append(target, children);
}

export async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api/${path}`, {
    method,
    headers: method === 'GET' ? undefined : { 'content-type': 'application/json', 'x-ai-inspector': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* plain text */
  }
  if (!res.ok) throw new Error((data && data.error && (data.error.message || data.error)) || `Request failed (${res.status})`);
  return data;
}

// ---- formatting -----------------------------------------------------------------
const nf = new Intl.NumberFormat('en-US');
export const num = (n) => (n == null || Number.isNaN(n) ? '–' : nf.format(Math.round(n)));
export function compact(n) {
  if (n == null) return '–';
  const a = Math.abs(n);
  if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M';
  if (a >= 1e4) return Math.round(n / 1e3) + 'k';
  if (a >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(Math.round(n));
}
export const pct = (x) => (x == null || Number.isNaN(x) ? '–' : `${Math.round(x * 100)}%`);
export function money(x) {
  if (x == null) return '–';
  const sym = state.currency === 'USD' ? '$' : state.currency === 'EUR' ? '€' : state.currency === 'GBP' ? '£' : state.currency + ' ';
  const a = Math.abs(x);
  return sym + (a >= 100 ? x.toFixed(0) : a >= 1 ? x.toFixed(2) : a >= 0.01 ? x.toFixed(3) : x.toFixed(4));
}
export function duration(ms) {
  if (ms == null) return '–';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`;
}
export const clock = (ts) => (ts ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '–');
export function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(Date.now() - 864e5);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
}
export const dateTime = (ts) => (ts ? new Date(ts).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '–');
export const bytes = (n) => (n == null ? '–' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

export function catLabel(id) {
  return state.categories.find((c) => c.id === id)?.label || id;
}

// ---- small shared pieces --------------------------------------------------------
const ICONS = {
  ok: 'M2 6.5l2.6 2.6L10 3.6',
  dot: null,
  warn: 'M6 1.5l5 9H1z',
};
export function icon(kind) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 12 12');
  svg.setAttribute('aria-hidden', 'true');
  const add = (tag, attrs) => {
    const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    svg.append(n);
  };
  if (kind === 'ok') add('path', { d: ICONS.ok, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
  else if (kind === 'warn') add('path', { d: ICONS.warn, fill: 'currentColor' });
  else if (kind === 'ring') add('circle', { cx: 6, cy: 6, r: 4, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 });
  else if (kind === 'half') {
    add('circle', { cx: 6, cy: 6, r: 4.5, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5 });
    add('path', { d: 'M6 1.5a4.5 4.5 0 010 9z', fill: 'currentColor' });
  } else add('circle', { cx: 6, cy: 6, r: 4.5, fill: 'currentColor' });
  return svg;
}

const VERDICTS = {
  ok: ['ok', 'Reused'],
  partial: ['half', 'Partial miss'],
  miss: ['dot', 'Cache miss'],
  break: ['warn', 'Prefix break'],
  first: ['ring', 'First request'],
  unknown: ['ring', 'No usage'],
  unreported: ['ring', 'Not reported'],
  error: ['warn', 'Failed'],
};
export function verdict(v) {
  const [ico, label] = VERDICTS[v] || VERDICTS.unknown;
  return h('span', { class: 'verdict', dataset: { v } }, icon(ico), label);
}

export function figures(items) {
  return h('dl', { class: 'figures' }, items.filter(Boolean).map(([label, value, note]) =>
    h('div', { class: 'figure' }, h('dt', null, label), h('dd', null, value, note ? h('small', null, note) : null))));
}

export function notice(kind, ...children) {
  return h('div', { class: 'notice', dataset: { kind }, role: kind === 'error' ? 'alert' : null }, h('div', null, ...children));
}

export function legend({ cached = true } = {}) {
  return h('ul', { class: 'legend', 'aria-label': 'Prompt sources' },
    state.categories.map((c) => h('li', { title: c.hint }, h('span', { class: 'sw', dataset: { cat: c.id } }), c.label)),
    cached ? h('li', { title: 'The part of the request the gateway reported as served from its prompt cache.' }, h('span', { class: 'cached-key' }), 'Served from cache') : null);
}

// ---- tooltip --------------------------------------------------------------------
const tip = () => document.getElementById('tooltip');
export function showTip(event, content) {
  const el = tip();
  replace(el, content);
  el.hidden = false;
  const pad = 12;
  const r = el.getBoundingClientRect();
  let x = event.clientX + pad;
  let y = event.clientY + pad;
  if (x + r.width > innerWidth - 8) x = event.clientX - r.width - pad;
  if (y + r.height > innerHeight - 8) y = event.clientY - r.height - pad;
  el.style.left = `${Math.max(4, x)}px`;
  el.style.top = `${Math.max(4, y)}px`;
}
export function hideTip() {
  tip().hidden = true;
}
export function tipRows(title, rows) {
  return h('div', null, h('b', null, title), rows.filter(Boolean).map(([k, v]) => h('div', { class: 't-row' }, h('span', null, k), h('span', null, v))));
}

export function copyText(text, button) {
  const done = () => {
    if (!button) return;
    const old = button.textContent;
    button.textContent = 'Copied';
    setTimeout(() => (button.textContent = old), 1400);
  };
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text).then(done);
  const ta = h('textarea', { value: text, style: { position: 'fixed', opacity: 0 } });
  document.body.append(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
  done();
}
