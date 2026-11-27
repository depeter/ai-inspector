// Settings, setup status, and the list of non-model calls.

import { h, api, state, replace, num, duration, clock, dateTime, bytes, notice } from './core.js';

export async function settingsView({ refresh }) {
  const [settings, status] = await Promise.all([api('settings'), api('status')]);
  const root = h('div');
  let prices = settings.prices.map((p) => ({ ...p }));
  let rulesText = JSON.stringify(settings.rules || [], null, 2);
  let currency = settings.currency;
  const saved = h('span', { class: 'quiet', role: 'status' }, '');

  const grid = h('div', { class: 'price-grid' });
  const renderGrid = () => replace(grid,
    h('span', { class: 'col' }, 'Model name (use * as a wildcard)'), h('span', { class: 'col' }, 'Input'), h('span', { class: 'col' }, 'Cached input'), h('span', { class: 'col' }, 'Output'), h('span'),
    prices.map((p, i) => [
      h('input', { type: 'text', value: p.match, 'aria-label': 'Model name pattern', disabled: p.match === '*', oninput: (e) => (p.match = e.target.value) }),
      ...['input', 'cachedInput', 'output'].map((k) => h('input', { type: 'number', min: 0, step: 'any', value: p[k], 'aria-label': k, oninput: (e) => (p[k] = e.target.value) })),
      p.match === '*' ? h('span', { class: 'quiet' }, 'fallback') : h('button', { class: 'btn plain', onclick: () => {
        prices.splice(i, 1);
        renderGrid();
      } }, 'Remove'),
    ]));
  renderGrid();

  const save = async () => {
    let rules;
    try {
      rules = JSON.parse(rulesText || '[]');
      if (!Array.isArray(rules)) throw new Error('Rules must be a JSON array.');
    } catch (err) {
      replace(saved, `Rules were not saved: ${err.message}`);
      return;
    }
    const next = await api('settings', { method: 'PUT', body: { prices, currency, rules } });
    state.currency = next.currency;
    replace(saved, 'Saved');
    setTimeout(() => replace(saved, ''), 1600);
    refresh();
  };

  const patched = status.codex.some((c) => c.providers.some((p) => p.patched));
  replace(root,
    h('div', { class: 'view-head' }, h('div', null, h('h1', null, 'Settings'))),

    h('section', { style: { marginTop: 0 } },
      h('h2', null, 'Prices'),
      h('p', { class: 'lede' }, 'Per one million tokens. Enter what your gateway charges; the first matching row is used and the fallback row covers every other model. Rows marked as placeholders are a generic list price, not your contract.'),
      settings.prices.some((p) => p.placeholder) ? notice('warn', 'Costs shown across the tool use placeholder prices until you save your own.') : null,
      h('div', { class: 'panel', style: { marginTop: '12px' } }, grid,
        h('div', { style: { padding: '0 16px 14px', display: 'flex', gap: '12px', alignItems: 'center', flexWrap: 'wrap' } },
          h('button', { class: 'btn', onclick: () => {
            prices.unshift({ match: '', input: 0, cachedInput: 0, output: 0 });
            renderGrid();
          } }, 'Add a model'),
          h('label', { class: 'quiet' }, 'Currency ', h('input', { type: 'text', size: 5, value: currency, oninput: (e) => (currency = e.target.value) }))))),

    h('section', null,
      h('h2', null, 'Custom attribution rules'),
      h('p', { class: 'lede' }, 'Optional. If your team injects its own blocks, add rules so they are counted under the right source. Each rule is tried before the built-in ones: ',
        h('code', null, '{"match": "^<team_rules>", "category": "rules", "label": "Team rules"}'), '. Categories: ', state.categories.map((c) => c.id).join(', '), '.'),
      h('textarea', { rows: 6, value: rulesText, spellcheck: false, 'aria-label': 'Custom attribution rules as JSON', oninput: (e) => (rulesText = e.target.value) })),

    h('div', { style: { marginTop: '16px', display: 'flex', gap: '12px', alignItems: 'center' } }, h('button', { class: 'btn primary', onclick: save }, 'Save settings'), saved),

    h('section', null,
      h('h2', null, 'Setup'),
      h('div', { class: 'panel' }, h('dl', { class: 'kv' },
        h('dt', null, 'Codex routing'), h('dd', null, patched ? 'Codex is routed through the inspector.' : ['Codex talks to the gateway directly. Run ', h('code', null, 'inspector on'), ' and restart Codex to capture.']),
        status.codex.flatMap((c) => c.providers.map((p) => [h('dt', null, `Provider ${p.provider}`), h('dd', { class: 'mono' }, `${p.url}${p.patched ? '' : '  (direct)'}`)])),
        status.routes.flatMap((r) => [h('dt', null, `Route ${r.id}`), h('dd', { class: 'mono' }, `/p/${r.id}/  forwards to  ${r.upstream}`)]),
        h('dt', null, 'Token estimates'), h('dd', null, status.tokenizer.mode === 'tokenizer' ? 'o200k_base tokenizer, scaled to reported usage' : ['Character heuristic. Run ', h('code', null, 'npm install'), ' in the tool folder for tokenizer-based estimates.']),
        h('dt', null, 'Captures'), h('dd', null, `${num(status.captures)} stored in `, h('span', { class: 'mono' }, status.dataDir)),
        h('dt', null, 'Gateway TLS'), h('dd', null, status.insecureTls ? 'Certificate checks are off (--insecure-tls).' : 'Certificates are verified.'),
        h('dt', null, 'Version'), h('dd', null, status.version)))),

    h('section', null,
      h('h2', null, 'Stored data'),
      h('p', { class: 'lede' }, 'Captures hold full prompts, code and tool output in plain files on this machine. Authorization headers and API keys are masked before anything is written.'),
      h('button', { class: 'btn', onclick: async () => {
        if (!confirm(`Delete all ${status.captures} captures from disk? This cannot be undone.`)) return;
        await api('captures', { method: 'DELETE' });
        refresh();
        location.hash = '#/';
      } }, 'Delete all captures')));
  return root;
}

export async function otherView() {
  const { other } = await api('sessions');
  return h('div', null,
    h('div', { class: 'view-head' }, h('div', null, h('h1', null, 'Other calls'),
      h('p', { class: 'sub' }, 'Requests that passed through the inspector but are not model calls: model lists, WebSocket upgrades, replays and anything the gateway rejected before it reached a model.'))),
    other.length ? h('div', { class: 'panel' }, h('table', { class: 'data padded' },
      h('thead', null, h('tr', null, h('th', null, 'When'), h('th', null, 'Request'), h('th', { class: 'num' }, 'Status'), h('th', { class: 'num' }, 'Time'), h('th', { class: 'num' }, 'Size'), h('th', null, 'Note'))),
      h('tbody', null, other.map((o) => h('tr', null,
        h('td', { style: { whiteSpace: 'nowrap' } }, `${dateTime(o.ts)}`),
        h('td', { class: 'mono' }, h('a', { href: `#/r/${o.id}` }, `${o.method} ${o.path}`)),
        h('td', { class: 'num' }, o.status || '–'), h('td', { class: 'num' }, duration(o.durationMs)), h('td', { class: 'num' }, bytes(o.resBytes)),
        h('td', { class: 'quiet' }, o.replayOf ? `Replay${o.note ? `: ${o.note}` : ''}` : o.error || '')))))) : h('p', { class: 'quiet' }, 'Nothing here yet.'));
}

export { clock };
