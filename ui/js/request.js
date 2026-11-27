// Request view: what one request was made of, how it met the cache, what came
// back, the HTTP exchange, and the replay editor.

import { h, api, state, replace, num, compact, pct, money, duration, clock, bytes, catLabel, verdict, figures, notice, legend, tipRows } from './core.js';
import { strip } from './strip.js';
import { replayPanel } from './replay.js';

function pretty(seg) {
  if (!seg.meta?.json) return seg.text;
  try {
    return JSON.stringify(JSON.parse(seg.text), null, 2);
  } catch {
    return seg.text;
  }
}

function highlight(text, needle) {
  if (!needle) return [text];
  const out = [];
  const lower = text.toLowerCase();
  const n = needle.toLowerCase();
  let at = 0;
  let hits = 0;
  while (hits < 500) {
    const i = lower.indexOf(n, at);
    if (i < 0) break;
    out.push(text.slice(at, i), h('mark', null, text.slice(i, i + n.length)));
    at = i + n.length;
    hits++;
  }
  out.push(text.slice(at));
  return out;
}

// ---- composition ------------------------------------------------------------------
function compositionPanel(d, ui, rerender) {
  const segs = d.request.segments;
  const total = d.est.total || 1;
  const needle = ui.filter.trim().toLowerCase();
  const match = (s) => !needle || s.label.toLowerCase().includes(needle) || s.text.toLowerCase().includes(needle);
  const visible = segs.filter(match);
  const selected = segs[ui.seg] || null;

  const row = (s, withSwatch) => {
    const btn = h('button', { class: 'tree-row', 'aria-current': s.i === ui.seg ? 'true' : null, title: s.label, onclick: () => {
      ui.seg = s.i;
      ui.child = null;
      rerender();
    } },
      withSwatch ? h('span', { class: 'sw', dataset: { cat: s.category } }) : h('span'),
      h('span', { class: 'label' }, s.label),
      h('span', { class: 'tok' }, `${s.approx ? '~' : ''}${num(s.cal)}`));
    if (s.i !== ui.seg || !s.children) return btn;
    return [btn, s.children.map((c, ci) => h('button', { class: 'tree-row child', 'aria-current': ui.child === ci ? 'true' : null, title: c.label, onclick: () => {
      ui.child = ui.child === ci ? null : ci;
      rerender();
    } }, h('span'), h('span', { class: 'label' }, c.label), h('span', { class: 'tok' }, num(c.cal))))];
  };

  let tree;
  if (!visible.length) tree = h('div', { class: 'tree-empty' }, `No chunk matches “${ui.filter}”.`);
  else if (ui.mode === 'order') tree = visible.map((s) => row(s, true));
  else {
    const groups = state.categories.map((c) => {
      const list = visible.filter((s) => s.category === c.id);
      return { c, list, tokens: list.reduce((t, s) => t + s.cal, 0) };
    }).filter((g) => g.list.length).sort((a, b) => b.tokens - a.tokens);
    tree = groups.map((g) => {
      const open = needle ? true : ui.open[g.c.id] ?? (selected ? selected.category === g.c.id : false);
      return h('div', { class: 'tree-group' },
        h('button', { 'aria-expanded': String(open), title: g.c.hint, onclick: () => {
          ui.open[g.c.id] = !open;
          rerender();
        } }, h('span', { class: 'caret' }),
          h('span', null, h('span', { class: 'sw', dataset: { cat: g.c.id }, style: { display: 'inline-block', marginRight: '7px' } }), g.c.label, h('span', { class: 'quiet', style: { fontWeight: 400 } }, `  ${g.list.length}`)),
          h('span', { class: 'tok' }, `${num(g.tokens)}  ${pct(g.tokens / total)}`)),
        open ? [...g.list].sort((a, b) => (ui.mode === 'source' ? b.cal - a.cal : a.i - b.i)).map((s) => row(s, false)) : null);
    });
  }

  const filterInput = h('input', { type: 'search', placeholder: 'Find in chunks', value: ui.filter, 'aria-label': 'Find in chunks', oninput: (e) => {
    ui.filter = e.target.value;
    rerender({ keepFocus: 'filter', resetScroll: true });
  } });
  filterInput.dataset.focus = 'filter';

  let viewer;
  if (!selected) viewer = h('div', { class: 'panel viewer' }, h('div', { class: 'tree-empty' }, 'Select a chunk on the left, or a block in the strip above, to read it.'));
  else {
    const child = ui.child != null && selected.children ? selected.children[ui.child] : null;
    const text = child ? child.text : pretty(selected);
    viewer = h('div', { class: 'panel viewer' },
      h('div', { class: 'viewer-head' },
        h('h3', null, h('span', { class: 'sw', dataset: { cat: selected.category }, style: { display: 'inline-block', marginRight: '8px' } }), selected.label, child ? ` / ${child.label}` : ''),
        h('div', { class: 'facts' },
          h('span', null, h('b', null, `${selected.approx ? '~' : ''}${num(child ? child.cal : selected.cal)}`), ' tokens'),
          h('span', null, h('b', null, pct((child ? child.cal : selected.cal) / total)), ' of this request'),
          h('span', null, h('b', null, num((child || selected).chars)), ' characters'),
          h('span', null, catLabel(selected.category)),
          selected.role ? h('span', null, `role ${selected.role}`) : null,
          h('span', { class: 'mono', title: 'Location in the request body' }, selected.ptr)),
        selected.approx ? h('div', { class: 'quiet', style: { marginTop: '4px' } }, 'Encrypted or binary content: its token count is a rough estimate from its size.') : null),
      h('pre', { class: 'text' }, highlight(text.length > 400_000 ? text.slice(0, 400_000) + '\n… (truncated for display; see the raw request)' : text, ui.filter.trim())));
  }

  return h('div', { class: 'split' },
    h('div', { class: 'panel tree' },
      h('div', { class: 'tree-tools' },
        filterInput,
        h('div', { class: 'seg-toggle', role: 'group', 'aria-label': 'Chunk order' },
          h('button', { 'aria-pressed': String(ui.mode === 'source'), onclick: () => { ui.mode = 'source'; rerender({ resetScroll: true }); } }, 'By source'),
          h('button', { 'aria-pressed': String(ui.mode === 'order'), onclick: () => { ui.mode = 'order'; rerender({ resetScroll: true }); } }, 'In order'))),
      tree),
    viewer);
}

// ---- cache --------------------------------------------------------------------------
function diffTexts(a, b) {
  let p = 0;
  const max = Math.min(a.length, b.length);
  while (p < max && a[p] === b[p]) p++;
  let s = 0;
  while (s < max - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const ctx = 240;
  const head = a.slice(Math.max(0, p - ctx), p);
  const tail = a.slice(a.length - s, a.length - s + ctx);
  return {
    prefixChars: p,
    before: [p > ctx ? '… ' : '', head, h('del', null, a.slice(p, a.length - s) || '(nothing)'), tail, s > ctx ? ' …' : ''],
    after: [p > ctx ? '… ' : '', head, h('ins', null, b.slice(p, b.length - s) || '(nothing)'), tail, s > ctx ? ' …' : ''],
  };
}

function cachePanel(d) {
  const c = d.cache;
  if (!c) return notice('info', d.summary.replayOf ? 'Replays are not part of a session, so there is no previous request to compare with. The cached-token count above is what the gateway reported.' : 'No cache analysis is available for this request.');
  const u = d.response.usage;
  const blocks = [
    h('div', { class: 'notice', dataset: { kind: c.verdict === 'break' ? 'error' : c.verdict === 'miss' || c.verdict === 'partial' ? 'warn' : 'info' } },
      h('div', null, h('div', { style: { fontWeight: 600, marginBottom: '2px' } }, verdict(c.verdict)), c.note)),
    figures([
      ['Input tokens', u ? num(u.input) : '–'],
      u && u.cachedReported === false ? ['Served from cache', 'Not reported'] : ['Served from cache', u ? num(u.cached) : '–', u ? `${pct(c.hitRate)} of input` : null],
      ['Reusable prefix', num(c.sharedTokens), c.prevId ? `${num(c.sharedSegments)} chunks identical to the compared request` : 'nothing to compare with'],
      ['Billed in full despite being reusable', num(c.missed), c.missed && d.price ? `${money((c.missed * (d.price.input - (d.price.cachedInput ?? d.price.input))) / 1e6)} more than a cache hit` : null],
      ['Idle before this request', c.idleMs == null ? '–' : duration(c.idleMs)],
    ]),
  ];
  if (c.prevId) blocks.push(h('p', { class: 'quiet', style: { marginTop: '10px' } }, 'Compared with ', h('a', { href: `#/r/${c.prevId}` }, 'the earlier request that shares the longest prefix'), '.'));

  if (d.cacheDiff && c.relation === 'diverged') {
    const { prev, cur, index } = d.cacheDiff;
    const same = prev && cur && prev.label === cur.label;
    const diff = same ? diffTexts(prev.text, cur.text) : null;
    blocks.push(h('section', null,
      h('h2', null, `Where the prefix stopped matching: chunk ${index + 1}`),
      h('p', { class: 'lede' }, same
        ? `The same chunk is present in both requests but its text differs from character ${num(diff.prefixChars + 1)}. Everything after that point in the prompt cannot be served from cache.`
        : 'A different chunk sits at this position than in the compared request, so the prompts diverge here.'),
      h('div', { class: 'two' },
        h('div', { class: 'panel' }, h('h3', null, 'Compared request', h('span', { class: 'quiet' }, prev ? `${prev.label}, ${num(prev.tokens)} tokens` : 'no chunk at this position')),
          prev ? h('pre', { class: 'text short' }, same ? diff.before : prev.text.slice(0, 6000)) : null),
        h('div', { class: 'panel' }, h('h3', null, 'This request', h('span', { class: 'quiet' }, cur ? `${cur.label}, ${num(cur.tokens)} tokens` : 'no chunk at this position')),
          cur ? h('pre', { class: 'text short' }, same ? diff.after : cur.text.slice(0, 6000)) : null))));
  }
  blocks.push(h('p', { class: 'quiet', style: { marginTop: '14px', maxWidth: '86ch' } },
    'The reusable prefix is worked out by comparing chunks in request order (instructions, tools, then input). The gateway decides what it actually serves from cache; that figure comes straight from its usage report.'));
  return h('div', null, blocks);
}

// ---- response -------------------------------------------------------------------------
function responsePanel(d) {
  const r = d.response;
  const u = r.usage;
  const items = r.output.map((o) => h('div', { class: 'out-item' },
    h('h4', null, o.type === 'message' ? 'Assistant message' : o.type === 'tool_call' ? `Tool call: ${o.name}` : o.type === 'reasoning' ? `Reasoning${o.encryptedChars ? ` (encrypted, ${num(o.encryptedChars)} chars)` : ''}` : o.type),
    h('pre', { class: 'text short' }, o.text || (o.type === 'reasoning' ? '(no summary returned)' : '(empty)'))));
  return h('div', null,
    d.error ? notice('error', d.error) : null,
    figures([
      ['Status', `${r.status || '–'} ${r.statusText || ''}`.trim(), r.state ? `response ${r.state}` : null],
      ['Output tokens', u ? num(u.output) : '–', u && u.reasoning ? `${num(u.reasoning)} reasoning, ${num(u.output - u.reasoning)} visible` : null],
      ['Time to first byte', duration(d.timing.ttfbMs)],
      ['Total time', duration(d.timing.durationMs), u && d.timing.durationMs ? `${num((u.output / d.timing.durationMs) * 1000)} output tokens per second` : null],
      ['Response size', bytes(r.bytes), r.streamed ? `${num(r.eventCount)} stream events` : 'not streamed'],
    ]),
    h('section', null,
      h('h2', null, 'What the model returned'),
      h('div', { class: 'panel' }, items.length ? items : h('div', { class: 'tree-empty' }, 'No output items were returned.'))),
    r.streamed ? h('section', null,
      h('h2', null, 'Stream events'),
      h('div', { class: 'panel' }, h('table', { class: 'data padded' },
        h('thead', null, h('tr', null, h('th', null, 'Event type'), h('th', { class: 'num' }, 'Count'))),
        h('tbody', null, Object.entries(r.eventTypes).sort((a, b) => b[1] - a[1]).map(([k, v]) => h('tr', null, h('td', { class: 'mono' }, k), h('td', { class: 'num' }, num(v)))))))) : null);
}

// ---- http -----------------------------------------------------------------------------
function headerTable(pairs) {
  return h('table', { class: 'data padded' }, h('tbody', null, pairs.map(([k, v]) => h('tr', null, h('td', { class: 'mono', style: { whiteSpace: 'nowrap' } }, k), h('td', { class: 'mono' }, v)))));
}

function httpPanel(d) {
  const p = d.request.params;
  const params = [
    ['API', d.request.api], ['Model', d.request.model], ['Reasoning effort', p.effort], ['Reasoning summary', p.summary], ['Verbosity', p.verbosity],
    ['Stream', p.stream], ['Store', p.store], ['Tool choice', p.toolChoice], ['Parallel tool calls', p.parallelToolCalls],
    ['prompt_cache_key', p.promptCacheKey], ['Service tier', p.serviceTier || d.response.serviceTier], ['Max output tokens', p.maxOutputTokens],
    ['Include', p.include ? p.include.join(', ') : null], ['previous_response_id', p.previousResponseId],
  ].filter(([, v]) => v != null && v !== '');
  return h('div', null,
    h('div', { class: 'panel' },
      h('dl', { class: 'kv' },
        h('dt', null, 'Request'), h('dd', { class: 'mono' }, `${d.request.method} ${d.request.url}`),
        h('dt', null, 'Sent'), h('dd', null, `${new Date(d.timing.startedAt).toLocaleString()} (${bytes(d.request.bytes)} body)`),
        h('dt', null, 'Client'), h('dd', null, `${d.summary.client}${d.summary.originator ? ` (originator ${d.summary.originator})` : ''}`),
        h('dt', null, 'Raw bodies'), h('dd', null,
          h('a', { href: `/api/requests/${d.summary.id}/raw/request`, target: '_blank', rel: 'noopener' }, 'Request body'), '   ',
          h('a', { href: `/api/requests/${d.summary.id}/raw/response`, target: '_blank', rel: 'noopener' }, 'Response body')))),
    h('section', null, h('h2', null, 'Request parameters'),
      h('div', { class: 'panel' }, h('dl', { class: 'kv' }, params.map(([k, v]) => [h('dt', null, k), h('dd', { class: 'mono' }, String(v))])))),
    h('div', { class: 'two', style: { marginTop: '28px' } },
      h('div', { class: 'panel' }, h('h3', null, 'Request headers', h('span', { class: 'quiet' }, 'secrets are masked before storage')), headerTable(d.request.headers)),
      h('div', { class: 'panel' }, h('h3', null, 'Response headers'), headerTable(d.response.headers))));
}

// ---- view ------------------------------------------------------------------------------
export async function requestView(id, query, { navigate }) {
  const d = await api(`requests/${id}`);
  const u = d.response.usage;
  const segs = d.request.segments;
  const ui = {
    tab: query.get('tab') || 'composition',
    seg: query.has('seg') ? Number(query.get('seg')) : null,
    child: null, mode: 'source', filter: '', open: {},
    replay: { exclude: new Set(), edits: new Map(), model: '', effort: '', note: '', editing: null },
  };
  const root = h('div');
  const panelHost = h('div', { class: 'tabpanel', role: 'tabpanel' });
  const stripHost = h('div');

  const tabs = [
    ['composition', 'What was sent', segs.length],
    ['cache', 'Cache'],
    ['response', 'Response'],
    ['http', 'HTTP'],
    d.canReplay ? ['replay', 'Edit and replay', d.replays.length || null] : null,
  ].filter(Boolean);

  const renderStrip = () => {
    const total = d.est.total || 1;
    replace(stripHost, strip(segs.map((s) => ({ category: s.category, tokens: s.cal, label: s.label, from: s.i })), {
      max: total, total, cached: u ? u.cached : null, big: true,
      describe: (b) => tipRows(b.count > 1 ? `${b.label} and ${b.count - 1} more` : b.label, [['Source', catLabel(b.category)], ['Tokens', num(b.tokens)], ['Share', pct(b.tokens / total)]]),
      onPick: (b) => {
        ui.tab = 'composition';
        ui.seg = b.from;
        ui.child = null;
        ui.filter = '';
        render({ reveal: true });
      },
    }),
    h('div', { class: 'strip-scale' }, h('span', null, '0'), h('span', null, `${num(total)} tokens${d.est.scale ? '' : ' (estimate)'}`)));
    for (const el of stripHost.querySelectorAll('.band')) {
      const b = el._band;
      const sel = ui.seg != null && segs[ui.seg] && b.from <= ui.seg && ui.seg < b.from + b.count;
      el.classList.toggle('is-active', Boolean(sel));
    }
  };

  const tabBar = h('div', { class: 'tabs', role: 'tablist' });
  function render(opts = {}) {
    replace(tabBar, tabs.map(([key, label, count]) => h('button', { class: 'tab', role: 'tab', 'aria-selected': String(ui.tab === key), onclick: () => {
      ui.tab = key;
      render();
    } }, label, count ? h('span', { class: 'count' }, num(count)) : null)));
    renderStrip();
    const caret = opts.keepFocus ? document.activeElement?.selectionStart : null;
    // Rebuilding the panel recreates the chunk list; remember where it was scrolled to.
    const oldTree = panelHost.querySelector('.tree');
    const treeScroll = oldTree && !opts.resetScroll && !opts.reveal ? oldTree.scrollTop : null;
    if (ui.tab === 'composition') replace(panelHost, compositionPanel(d, ui, render));
    else if (ui.tab === 'cache') replace(panelHost, cachePanel(d));
    else if (ui.tab === 'response') replace(panelHost, responsePanel(d));
    else if (ui.tab === 'http') replace(panelHost, httpPanel(d));
    else if (ui.tab === 'replay') replace(panelHost, replayPanel(d, ui.replay, { rerender: render, navigate }));
    if (opts.keepFocus) {
      const el = panelHost.querySelector(`[data-focus="${opts.keepFocus}"]`);
      if (el) {
        el.focus();
        if (caret != null && el.setSelectionRange) el.setSelectionRange(caret, caret);
      }
    }
    const tree = panelHost.querySelector('.tree');
    if (tree && treeScroll != null) tree.scrollTop = treeScroll;
    if (tree && opts.reveal) {
      // Scroll only the list, never the page, to show the selected chunk.
      const current = tree.querySelector('.tree-row[aria-current="true"]');
      if (current) tree.scrollTop += current.getBoundingClientRect().top - tree.getBoundingClientRect().top - tree.clientHeight / 3;
    }
  }

  const s = d.session;
  const src = d.source;
  const title = src ? `Replay of a captured request${d.summary.note ? `: ${d.summary.note}` : ''}` : s ? `Request ${s.n} of ${s.count}` : `${d.request.method} ${d.request.path}`;
  const scaleNote = d.est.scale
    ? `Chunk sizes are tokenizer estimates multiplied by ${d.est.scale.toFixed(2)} so they add up to the reported input.`
    : 'The gateway reported no usage for this request, so chunk sizes are unscaled estimates.';

  replace(root,
    h('div', { class: 'crumbs' },
      s ? h('a', { href: `#/s/${encodeURIComponent(s.key)}` }, 'Back to session') : null,
      src && !src.missing ? h('a', { href: `#/r/${src.id}?tab=replay` }, 'Back to the original request') : null,
      s?.prevId ? h('a', { href: `#/r/${s.prevId}` }, 'Previous request') : null,
      s?.nextId ? h('a', { href: `#/r/${s.nextId}` }, 'Next request') : null),
    h('div', { class: 'view-head' },
      h('div', null,
        h('h1', null, title),
        h('p', { class: 'sub' },
          h('span', null, d.summary.model || 'unknown model'),
          d.request.params.effort ? h('span', null, `${d.request.params.effort} reasoning`) : null,
          h('span', null, clock(d.timing.startedAt)),
          h('span', null, duration(d.timing.durationMs)),
          h('span', null, d.summary.client)),
        d.turn ? h('p', { class: 'sub', style: { color: 'var(--ink)', maxWidth: '90ch' } }, h('span', { class: 'quiet' }, 'New user message: '), d.turn) : null)),
    d.error ? notice('error', d.error) : null,
    d.summary.kind === 'websocket' ? null : figures([
      ['Input tokens', u ? num(u.input) : `~${num(d.est.total)}`, u ? 'reported by the gateway' : 'estimate, no usage reported'],
      u && u.cachedReported === false ? ['Served from cache', 'Not reported', 'no cached-token count in the usage'] : ['Served from cache', u ? pct(u.input ? u.cached / u.input : null) : '–', u ? `${num(u.cached)} tokens` : null],
      ['Output tokens', u ? num(u.output) : '–', u && u.reasoning ? `${num(u.reasoning)} reasoning` : null],
      ['Estimated cost', money(d.cost), d.price?.placeholder ? 'placeholder prices' : null],
      d.cache ? ['Cache', verdict(d.error ? 'error' : d.cache.verdict)] : null,
    ]),
    segs.length ? h('section', null,
      h('h2', null, 'Prompt, in the order sent'),
      h('p', { class: 'lede' }, `${num(segs.length)} chunks. ${scaleNote} Select a block to read it.`),
      legend(),
      stripHost) : null,
    segs.length || d.response.status ? [tabBar, panelHost] : null);
  if (!segs.length && ui.tab === 'composition') ui.tab = 'http';
  render();
  // The view is attached to the page after this returns; reveal a chunk linked to with ?seg= then.
  if (ui.seg != null) requestAnimationFrame(() => render({ reveal: true }));
  return root;
}
