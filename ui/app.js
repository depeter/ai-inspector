// App shell: router, session rail, capture status, live updates.

import { h, api, state, replace, num, compact, pct, money, clock, dayLabel, notice } from './js/core.js';
import { sessionView } from './js/session.js';
import { requestView } from './js/request.js';
import { settingsView, otherView } from './js/settings.js';

const main = document.getElementById('main');
const railList = document.getElementById('rail-list');
const railCount = document.getElementById('rail-count');
const statusEl = document.getElementById('capture-status');
let sessions = [];
let route = { name: 'home', arg: null };
let renderSeq = 0;

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [path, qs] = raw.split('?');
  const parts = path.split('/').filter(Boolean);
  const query = new URLSearchParams(qs || '');
  if (parts[0] === 's' && parts[1]) return { name: 'session', arg: decodeURIComponent(parts[1]), query };
  if (parts[0] === 'r' && parts[1]) return { name: 'request', arg: parts[1], query };
  if (parts[0] === 'settings') return { name: 'settings', query };
  if (parts[0] === 'other') return { name: 'other', query };
  return { name: 'home', query };
}

function navigate(hash) {
  if (location.hash === hash) renderRoute();
  else location.hash = hash;
}

// ---- rail -----------------------------------------------------------------------------
function renderRail() {
  railCount.textContent = sessions.length ? `${sessions.length}` : '';
  if (!sessions.length) {
    replace(railList, h('p', { class: 'rail-empty' }, 'No sessions captured yet.'));
    return;
  }
  const items = [];
  let day = null;
  for (const s of sessions) {
    const d = dayLabel(s.lastTs);
    if (d !== day) {
      day = d;
      items.push(h('div', { class: 'rail-day' }, d));
    }
    const current = (route.name === 'session' && route.arg === s.key) || (route.name === 'request' && route.sessionKey === s.key);
    items.push(h('a', { class: 'rail-item', href: `#/s/${encodeURIComponent(s.key)}`, 'aria-current': current ? 'page' : null },
      h('span', { class: 'rail-title' }, s.title || 'Session without a user prompt'),
      h('span', { class: 'rail-meta' },
        h('span', null, clock(s.lastTs).slice(0, 5)),
        h('span', null, `${num(s.requests)} req`),
        h('span', null, `${compact(s.input)} in`),
        s.cacheReported === false ? h('span', { title: 'The gateway sends no cached-token count' }, 'cache n/a') : h('span', { title: 'Share of input tokens served from cache' }, `${pct(s.hitRate)} cached`),
        s.cost != null ? h('span', null, money(s.cost)) : null),
      h('span', { class: 'rail-meter', title: `${pct(s.hitRate)} of input tokens were served from cache` }, h('i', { style: { width: `${Math.round((s.hitRate || 0) * 100)}%` } }))));
  }
  replace(railList, items);
}

async function loadSessions() {
  const data = await api('sessions');
  sessions = data.sessions;
  state.currency = data.currency;
  renderRail();
}

async function loadStatus() {
  const s = await api('status');
  state.status = s;
  state.categories = s.categories;
  const patched = s.codex.flatMap((c) => c.providers).filter((p) => p.patched);
  if (patched.length) {
    const r = s.routes.find((x) => x.provider === patched[0].provider) || s.routes[0];
    replace(statusEl, h('strong', null, 'Capturing'), ` provider ${patched[0].provider}`, r ? [', forwarding to ', h('code', null, r.upstream)] : null);
  } else {
    replace(statusEl, h('strong', null, 'Not capturing.'), ' Codex is not routed through the inspector. Run ', h('code', null, 'inspector on'), ' and restart Codex.');
  }
}

// ---- views ----------------------------------------------------------------------------
function homeView() {
  if (sessions.length) {
    const totals = sessions.reduce((t, s) => ({ requests: t.requests + s.requests, input: t.input + s.input, cached: t.cached + s.cached, cost: t.cost + (s.cost || 0) }), { requests: 0, input: 0, cached: 0, cost: 0 });
    return h('div', { class: 'empty' },
      h('h1', null, `${num(sessions.length)} session${sessions.length === 1 ? '' : 's'} captured`),
      h('p', null, `${num(totals.requests)} requests carrying ${num(totals.input)} input tokens, ${pct(totals.input ? totals.cached / totals.input : null)} of them served from cache, for an estimated ${money(totals.cost)}.`),
      h('p', { style: { marginTop: '10px' } }, 'Pick a session on the left to see how its prompts were assembled, or ', h('a', { href: `#/s/${encodeURIComponent(sessions[0].key)}` }, 'open the most recent one'), '.'));
  }
  const port = state.status?.port || 8787;
  return h('div', { class: 'empty' },
    h('h1', null, 'Nothing captured yet'),
    h('p', null, 'The inspector sits between Codex and your model gateway and records every request so you can see what the prompt is made of.'),
    h('ol', null,
      h('li', null, 'Route Codex through the inspector. This rewrites the provider ', h('code', null, 'base_url'), ' in your Codex config and keeps the original next to it.', h('pre', null, '.\\inspector.cmd on')),
      h('li', null, 'Restart Codex (CLI, IDE extension or desktop app) so it reads the changed config, then use it as usual.'),
      h('li', null, 'Sessions appear here as requests arrive. When you are done, restore the direct connection.', h('pre', null, '.\\inspector.cmd off'))),
    h('p', { class: 'quiet' }, `Listening on 127.0.0.1:${port}. Your token is forwarded to the gateway and masked before anything is stored.`));
}

async function renderRoute() {
  const seq = ++renderSeq;
  route = parseHash();
  for (const a of document.querySelectorAll('.topnav a')) a.setAttribute('aria-current', a.getAttribute('href') === `#/${route.name}` ? 'page' : 'false');
  try {
    let view;
    if (route.name === 'session') view = await sessionView(route.arg, { onDeleted: async () => {
      await loadSessions();
      navigate('#/');
    } });
    else if (route.name === 'request') view = await requestView(route.arg, route.query, { navigate });
    else if (route.name === 'settings') view = await settingsView({ refresh: () => Promise.all([loadSessions(), loadStatus()]) });
    else if (route.name === 'other') view = await otherView();
    else view = homeView();
    if (seq !== renderSeq) return;
    replace(main, view);
    if (route.name === 'request') {
      const back = main.querySelector('.crumbs a[href^="#/s/"]');
      route.sessionKey = back ? decodeURIComponent(back.getAttribute('href').slice(4)) : null;
    }
    renderRail();
    if (!route.keepScroll) window.scrollTo(0, 0);
  } catch (err) {
    if (seq !== renderSeq) return;
    replace(main, notice('error', err.message), h('p', { style: { marginTop: '12px' } }, h('a', { href: '#/' }, 'Go to the overview')));
  }
}

// ---- live updates ---------------------------------------------------------------------
function connect() {
  const es = new EventSource('/api/events');
  let timer = null;
  es.onmessage = (e) => {
    const event = JSON.parse(e.data);
    clearTimeout(timer);
    timer = setTimeout(async () => {
      await loadSessions();
      const affectsSession = route.name === 'session' && (event.type === 'change' || event.sessionKey === route.arg);
      if (affectsSession || route.name === 'home' || route.name === 'other') {
        const y = window.scrollY;
        await renderRoute();
        window.scrollTo(0, y);
      }
    }, 400);
  };
  es.onerror = () => {
    replace(statusEl, h('strong', null, 'Inspector stopped.'), ' Start it again with ', h('code', null, 'inspector start'), '. If Codex is still routed through it, Codex requests will fail until you do, or until you run ', h('code', null, 'inspector off'), '.');
  };
  es.onopen = () => loadStatus().catch(() => {});
}

window.addEventListener('hashchange', renderRoute);
try {
  await loadStatus();
  await loadSessions();
} catch (err) {
  replace(main, notice('error', `Cannot reach the inspector: ${err.message}`));
}
await renderRoute();
connect();
