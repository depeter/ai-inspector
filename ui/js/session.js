// Session view: headline figures, the request timeline, and findings.

import { h, api, state, num, compact, pct, money, duration, clock, dateTime, catLabel, verdict, figures, notice, legend, icon, copyText } from './core.js';
import { strip } from './strip.js';

function findingBlock(f, sessionKey) {
  const levelText = { high: 'Worth fixing', medium: 'Worth a look', info: 'For reference', good: 'Healthy' }[f.level] || 'For reference';
  const levelIcon = { high: 'warn', medium: 'dot', info: 'ring', good: 'ok' }[f.level] || 'ring';
  const rows = (f.items || []).map((i) => h('tr', null,
    h('td', null, i.category ? h('span', { class: 'sw', dataset: { cat: i.category } }) : null,
      i.requestId ? h('a', { href: `#/r/${i.requestId}${i.segment != null ? `?seg=${i.segment}` : ''}` }, i.label) : i.label),
    h('td', { class: 'num' }, num(i.tokens)),
    h('td', { class: 'quiet' }, i.note || '')));
  return h('div', { class: 'finding', dataset: { level: f.level } },
    h('h3', null, h('span', { class: 'level' }, icon(levelIcon), levelText), f.title),
    h('p', null, f.detail, f.costPerRequest != null ? ` At the uncached rate that is ${money(f.costPerRequest)} per request.` : ''),
    rows.length ? h('details', { open: f.id === 'cache' && f.level !== 'good' },
      h('summary', null, `Show ${rows.length}${f.more ? ` of ${rows.length + f.more}` : ''} item${rows.length === 1 ? '' : 's'}`),
      h('table', { class: 'data', style: { marginTop: '6px', maxWidth: '900px' } },
        h('thead', null, h('tr', null, h('th', null, 'Item'), h('th', { class: 'num' }, 'Tokens'), h('th', null, 'Note'))),
        h('tbody', null, rows))) : null);
}

function timeline(session) {
  const max = Math.max(1, ...session.requests.map((r) => r.input));
  const rows = [];
  for (const r of session.requests) {
    if (r.turn) rows.push(h('div', { class: 'tl-turn', title: r.turn }, h('span', { class: 'quiet' }, 'User'), r.turn));
    const v = r.error ? 'error' : r.cache.verdict;
    rows.push(h('a', { class: 'tl-row', href: `#/r/${r.id}`, title: r.error || r.cache.note || '' },
      h('span', { class: 'n' }, r.n),
      strip(r.bands, { max, total: r.input, cached: r.usage && r.usage.cachedReported !== false ? r.usage.cached : null }),
      h('span', { class: 'num' }, r.inputIsEstimate ? `~${num(r.input)}` : num(r.input)),
      h('span', { class: 'num' }, !r.usage ? '–' : r.usage.cachedReported === false ? 'n/a' : `${compact(r.usage.cached)} (${pct(r.cache.hitRate)})`),
      h('span', { class: 'num' }, r.usage ? num(r.usage.output) : '–'),
      h('span', { class: 'num' }, money(r.cost)),
      verdict(v)));
  }
  return h('div', { class: 'panel timeline' },
    h('div', { class: 'tl-head' }, h('span', null, '#'), h('span', null, `Prompt, in the order sent (full width = ${num(max)} tokens)`),
      h('span', { class: 'num' }, 'Input'), h('span', { class: 'num' }, 'Cached'), h('span', { class: 'num' }, 'Output'), h('span', { class: 'num' }, 'Cost'), h('span', null, 'Cache')),
    rows);
}

function serverTable(tools) {
  if (!tools.servers.length) return null;
  return h('table', { class: 'data padded' },
    h('thead', null, h('tr', null, h('th', null, 'Tool source'), h('th', { class: 'num' }, 'Tools'), h('th', { class: 'num' }, 'Tokens per request'), h('th', { class: 'num' }, 'Calls'), h('th', { class: 'num' }, 'Never called'))),
    h('tbody', null, tools.servers.map((s) => h('tr', null,
      h('td', null, s.server === '(built-in)' ? 'Built-in tools' : `MCP: ${s.server}`),
      h('td', { class: 'num' }, num(s.tools)), h('td', { class: 'num' }, num(s.tokens)), h('td', { class: 'num' }, num(s.calls)), h('td', { class: 'num' }, num(s.unused))))));
}

function topTable(session) {
  const total = session.totals.estInput || 1;
  return h('table', { class: 'data padded' },
    h('thead', null, h('tr', null, h('th', null, 'Chunk'), h('th', null, 'Source'), h('th', { class: 'num' }, 'Tokens'), h('th', { class: 'num' }, 'In requests'), h('th', { class: 'num' }, 'Cumulative'), h('th', null, 'Share of all input'))),
    h('tbody', null, session.topSegments.slice(0, 15).map((s) => h('tr', null,
      h('td', null, h('a', { href: `#/r/${s.id}?seg=${s.i}` }, s.label)),
      h('td', null, h('span', { class: 'sw', dataset: { cat: s.category } }), catLabel(s.category)),
      h('td', { class: 'num' }, num(s.tokens)), h('td', { class: 'num' }, num(s.requests)), h('td', { class: 'num' }, num(s.cumulative)),
      h('td', null, pct(s.cumulative / total), h('span', { class: 'share' }, h('i', { style: { width: `${Math.min(100, (s.cumulative / total) * 100)}%` } })))))));
}

export async function sessionView(key, { onDeleted } = {}) {
  const { session: s, currency } = await api(`sessions/${encodeURIComponent(key)}`);
  state.currency = currency;
  const t = s.totals;
  const reportUrl = `/api/sessions/${encodeURIComponent(key)}/report`;
  const copyBtn = h('button', { class: 'btn', onclick: async () => copyText(await (await fetch(reportUrl)).text(), copyBtn) }, 'Copy report');

  return h('div', null,
    h('div', { class: 'view-head' },
      h('div', null,
        h('h1', null, s.title || 'Session without a user prompt'),
        h('p', { class: 'sub' },
          h('span', null, s.client || 'Unknown client'),
          h('span', null, s.models.join(', ') || 'unknown model'),
          h('span', null, `${dateTime(s.firstTs)} to ${clock(s.lastTs)}`),
          h('span', { class: 'mono', title: 'Session id (prompt_cache_key)' }, String(s.key).slice(0, 18)))),
      h('div', { class: 'actions' },
        copyBtn,
        h('a', { class: 'btn', href: `${reportUrl}?download=1` }, 'Download report'),
        h('button', { class: 'btn', onclick: async () => {
          if (!confirm(`Delete this session's ${s.requests.length} captured requests from disk?`)) return;
          await api(`sessions/${encodeURIComponent(key)}`, { method: 'DELETE' });
          onDeleted?.();
        } }, 'Delete session'))),

    figures([
      ['Requests', num(t.requests), t.errors ? `${t.errors} failed` : null],
      ['Input tokens', compact(t.input), `${num(t.input)} reported by the gateway`],
      t.cacheReported === false && t.input ? ['Served from cache', 'Not reported', 'the gateway sends no cached-token count'] : ['Served from cache', pct(t.hitRate), `${num(t.cached)} tokens`],
      ['Output tokens', compact(t.output), t.reasoning ? `${num(t.reasoning)} of them reasoning` : null],
      ['Estimated cost', money(t.cost), s.placeholderPrices ? 'placeholder prices, see Settings' : null],
      ['Fixed overhead', compact(s.fixed.tokens), `per request, ${pct(s.fixed.share)} of the median request`],
    ]),

    h('section', null,
      h('h2', null, 'Requests'),
      h('p', { class: 'lede' }, 'Each row is one request, drawn left to right in the order the prompt is assembled. The dark bar under a row shows how much of it the gateway served from cache. Select a row to open the request.'),
      legend(),
      timeline(s)),

    h('section', null,
      h('h2', null, 'Findings'),
      h('p', { class: 'lede' }, 'Per-chunk numbers are estimates scaled to the input tokens the gateway reported for each request.'),
      h('div', { class: 'panel' }, s.findings.length ? s.findings.map((f) => findingBlock(f, key)) : h('div', { class: 'finding' }, 'Nothing to report yet.'))),

    s.tools.defined ? h('section', null,
      h('h2', null, 'Tool definitions by source'),
      h('p', { class: 'lede' }, `${num(s.tools.defined)} tool definitions cost about ${num(s.tools.tokens)} tokens on every request; the model made ${num(s.tools.totalCalls)} tool call${s.tools.totalCalls === 1 ? '' : 's'} in this session.`),
      h('div', { class: 'panel' }, serverTable(s.tools))) : null,

    h('section', null,
      h('h2', null, 'Largest chunks over the whole session'),
      h('p', { class: 'lede' }, 'Cumulative is a chunk’s size times the number of requests that carried it, which is what you pay for before caching.'),
      h('div', { class: 'panel' }, topTable(s))),

    t.requests && !t.input ? notice('warn', 'The gateway did not report token usage for this session, so totals are estimates only.') : null);
}

export { duration };
