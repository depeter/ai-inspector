// One local HTTP server with three jobs:
//   /p/<route>/...  reverse proxy to the real gateway, capturing as it streams
//   /api/...        JSON API for the web UI
//   everything else the web UI's static files
// It listens on 127.0.0.1 only and rejects requests whose Host header is not a
// loopback name, so pages on other sites cannot reach it.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { UI_DIR, ROOT, readJson } from './paths.mjs';
import { redactHeaders, redactUrl } from './redact.mjs';
import { upstreamRequest, explainNetworkError } from './upstream.mjs';
import { applyEdits, analyzeRequest } from './analyze/request.mjs';
import { tokenizerInfo } from './analyze/tokens.mjs';
import { CATEGORIES } from './analyze/rules.mjs';
import { priceFor, costOf } from './analyze/cost.mjs';
import { sessionReport } from './analyze/report.mjs';
import { readState, configStatus } from './codex-config.mjs';

const VERSION = readJson(path.join(ROOT, 'package.json'), {}).version || '0.0.0';
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection']);
const MAX_CAPTURE_BYTES = 64 * 1024 * 1024;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon' };

function pairsOf(rawHeaders) {
  const pairs = [];
  for (let i = 0; i < rawHeaders.length; i += 2) pairs.push([rawHeaders[i], rawHeaders[i + 1]]);
  return pairs;
}

function headerValue(pairs, name) {
  const hit = pairs.find(([k]) => k.toLowerCase() === name);
  return hit ? hit[1] : null;
}

function outboundHeaders(pairs, body, { keepUpgrade = false } = {}) {
  const headers = {};
  for (const [k, v] of pairs) {
    const lower = k.toLowerCase();
    if (lower === 'host' || lower === 'content-length' || lower === 'accept-encoding') continue;
    if (HOP_BY_HOP.has(lower) && !(keepUpgrade && (lower === 'connection' || lower === 'upgrade'))) continue;
    if (headers[k] === undefined) headers[k] = v;
    else headers[k] = [].concat(headers[k], v);
  }
  // Ask for an uncompressed response so the stream can be read as it passes.
  headers['accept-encoding'] = 'identity';
  if (body && body.length) headers['content-length'] = String(body.length);
  return headers;
}

function inboundHeaders(rawHeaders) {
  const out = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (HOP_BY_HOP.has(rawHeaders[i].toLowerCase())) continue;
    out.push(rawHeaders[i], rawHeaders[i + 1]);
  }
  return out;
}

function decodeBody(buffer, encoding) {
  if (!buffer || !buffer.length) return '';
  const enc = String(encoding || '').toLowerCase().trim();
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buffer).toString('utf8');
    if (enc === 'br') return zlib.brotliDecompressSync(buffer).toString('utf8');
    if (enc === 'deflate') return zlib.inflateSync(buffer).toString('utf8');
    if (enc === 'zstd' && zlib.zstdDecompressSync) return zlib.zstdDecompressSync(buffer).toString('utf8');
    if (enc && enc !== 'identity') return `[${buffer.length} bytes of ${enc} data, not decoded]`;
  } catch {
    return `[${buffer.length} bytes of ${enc} data, could not be decoded]`;
  }
  return buffer.toString('utf8');
}

function joinUrl(base, rest) {
  return base.replace(/\/+$/, '') + '/' + rest.replace(/^\/+/, '');
}

function readBody(req, limit = MAX_CAPTURE_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('request body too large'), { statusCode: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(body);
}

function loopbackHost(req) {
  const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}

/**
 * @param {{store: import('./store.mjs').Store, port: number, insecureTls?: boolean, log?: (msg: string) => void}} opts
 */
export function createInspector({ store, port, insecureTls = false, log = () => {} }) {
  /** Latest unredacted request headers per route. Memory only; used to authenticate replays. */
  const liveHeaders = new Map();
  const uiClients = new Set();
  const tunnels = new Set(); // sockets of pass-through WebSocket connections
  let stateCache = { at: 0, routes: {} };

  const routes = () => {
    if (Date.now() - stateCache.at > 1000) stateCache = { at: Date.now(), routes: readState().routes || {} };
    return stateCache.routes;
  };
  const insecure = () => insecureTls || store.settings.insecureTls === true;

  store.on('capture', (summary) => broadcast({ type: 'capture', id: summary.id, sessionKey: summary.sessionKey, replayOf: summary.replayOf }));
  store.on('change', () => broadcast({ type: 'change' }));
  function broadcast(event) {
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of uiClients) res.write(line);
  }

  // ---- upstream exchange shared by the proxy and replay -----------------------
  async function exchange({ routeId, upstreamUrl, method, pairs, body, restPath, onHead, onChunk, onRequest, extra = {} }) {
    const startedAt = Date.now();
    const record = {
      id: store.newId(),
      startedAt,
      route: routeId,
      upstreamUrl: redactUrl(upstreamUrl),
      ...extra,
      request: {
        method,
        path: redactUrl(new URL(restPath, 'http://x/').toString()).replace(/^http:\/\/x/, ''),
        headers: redactHeaders(pairs),
        body: decodeBody(body, headerValue(pairs, 'content-encoding')),
        bytes: body.length,
      },
      response: null,
    };
    const chunks = [];
    let size = 0;
    let truncated = false;
    try {
      const { res: upRes } = await upstreamRequest({
        url: upstreamUrl, method, headers: outboundHeaders(pairs, body), body, insecure: insecure(), onRequest,
      });
      const resPairs = pairsOf(upRes.rawHeaders);
      record.response = { status: upRes.statusCode, statusText: upRes.statusMessage, headers: redactHeaders(resPairs), body: '', bytes: 0 };
      onHead?.(upRes);
      for await (const chunk of upRes) {
        if (record.ttfbMs === undefined) record.ttfbMs = Date.now() - startedAt;
        size += chunk.length;
        if (size <= MAX_CAPTURE_BYTES) chunks.push(chunk);
        else truncated = true;
        onChunk?.(chunk);
      }
      record.response.body = decodeBody(Buffer.concat(chunks), headerValue(resPairs, 'content-encoding'));
      record.response.bytes = size;
      if (truncated) record.response.truncated = true;
    } catch (err) {
      if (record.response) {
        // Headers arrived, then the stream died: keep what was received.
        record.response.body = decodeBody(Buffer.concat(chunks), null);
        record.response.bytes = size;
        record.aborted = true;
        record.error = extra.clientGone?.() ? 'Client cancelled the request' : `Stream interrupted: ${err.message}`;
      } else if (extra.clientGone?.()) {
        record.aborted = true;
        record.error = 'Client cancelled the request before the gateway answered';
      } else {
        record.error = explainNetworkError(err, upstreamUrl);
        record.networkError = true;
      }
    }
    delete record.clientGone;
    record.durationMs = Date.now() - startedAt;
    let summary = null;
    try {
      summary = store.save(record);
    } catch (err) {
      log(`could not save capture: ${err.message}`);
    }
    return { record, summary };
  }

  // ---- reverse proxy ------------------------------------------------------------
  async function handleProxy(req, res, routeId, rest) {
    const route = routes()[routeId];
    if (!route) {
      return sendJson(res, 502, { error: { type: 'ai_inspector_error', message: `ai-inspector: no upstream is registered for route "${routeId}". Run "inspector on" again, or "inspector off" to bypass the inspector.` } });
    }
    const body = await readBody(req);
    const pairs = pairsOf(req.rawHeaders);
    let upReq = null;
    let gone = false;
    res.on('close', () => {
      if (!res.writableFinished) {
        gone = true;
        upReq?.destroy();
      }
    });
    const { record } = await exchange({
      routeId,
      upstreamUrl: joinUrl(route.upstream, rest),
      method: req.method,
      pairs,
      body,
      restPath: rest,
      onRequest: (r) => {
        upReq = r;
        if (gone) r.destroy();
      },
      onHead: (upRes) => {
        res.writeHead(upRes.statusCode, upRes.statusMessage, inboundHeaders(upRes.rawHeaders));
        res.flushHeaders();
      },
      onChunk: (chunk) => {
        if (!gone) res.write(chunk);
      },
      extra: { clientGone: () => gone },
    });
    // Remember credentials only once the gateway has accepted them.
    if (req.method === 'POST' && record.response && record.response.status < 400) liveHeaders.set(routeId, pairs);
    if (gone) return;
    if (!res.headersSent) {
      sendJson(res, 502, { error: { type: 'ai_inspector_error', message: `ai-inspector: ${record.error}` } });
    } else res.end();
    const u = record.response?.status;
    log(`${req.method} ${rest.split('?')[0]} -> ${u || 'ERR'} ${record.durationMs} ms${record.error ? ' (' + record.error + ')' : ''}`);
  }

  async function handleUpgrade(req, socket, head) {
    const m = /^\/p\/([A-Za-z0-9_-]+)\/(.*)$/.exec(req.url || '');
    const route = m && loopbackHost(req) ? routes()[m[1]] : null;
    if (!route) return socket.destroy();
    const pairs = pairsOf(req.rawHeaders);
    const upstreamUrl = joinUrl(route.upstream, m[2]);
    const startedAt = Date.now();
    const record = {
      id: store.newId(), startedAt, route: m[1], upstreamUrl: redactUrl(upstreamUrl), websocket: true,
      request: { method: req.method, path: '/' + m[2], headers: redactHeaders(pairs), body: '', bytes: 0 },
      response: null,
    };
    try {
      const headers = outboundHeaders(pairs, null, { keepUpgrade: true });
      delete headers['accept-encoding'];
      const up = await upstreamRequest({ url: upstreamUrl, method: req.method, headers, insecure: insecure() });
      const lines = [`HTTP/1.1 ${up.res.statusCode} ${up.res.statusMessage}`];
      for (let i = 0; i < up.res.rawHeaders.length; i += 2) lines.push(`${up.res.rawHeaders[i]}: ${up.res.rawHeaders[i + 1]}`);
      socket.write(lines.join('\r\n') + '\r\n\r\n');
      record.response = { status: up.res.statusCode, statusText: up.res.statusMessage, headers: redactHeaders(pairsOf(up.res.rawHeaders)), body: '', bytes: 0 };
      if (up.socket) {
        record.error = 'WebSocket traffic is passed through but not decoded. Set supports_websockets = false for this provider in config.toml to inspect it.';
        if (up.head?.length) socket.write(up.head);
        if (head?.length) up.socket.write(head);
        up.socket.pipe(socket);
        socket.pipe(up.socket);
        tunnels.add(socket).add(up.socket);
        const close = () => {
          tunnels.delete(socket);
          tunnels.delete(up.socket);
          up.socket.destroy();
          socket.destroy();
        };
        up.socket.on('error', close);
        socket.on('error', close);
        up.socket.on('close', close);
        socket.on('close', close);
      } else up.res.pipe(socket);
    } catch (err) {
      record.error = explainNetworkError(err, upstreamUrl);
      socket.destroy();
    }
    record.durationMs = Date.now() - startedAt;
    store.save(record);
  }

  // ---- replay ---------------------------------------------------------------------
  function expandExclusions(analysis, exclude) {
    const set = new Set(exclude || []);
    const callIds = new Set(analysis.request.segments.filter((s) => set.has(s.ptr) && s.meta.callId).map((s) => s.meta.callId));
    for (const s of analysis.request.segments) if (s.meta.callId && callIds.has(s.meta.callId)) set.add(s.ptr);
    return [...set];
  }

  function editedBody(source, payload) {
    if (typeof payload.rawBody === 'string') return JSON.parse(payload.rawBody);
    const original = JSON.parse(source.record.request.body);
    return applyEdits(original, {
      exclude: expandExclusions(source.analysis, payload.exclude),
      edits: payload.edits || {},
      overrides: payload.overrides || {},
    });
  }

  function previewReplay(payload) {
    const source = store.getFull(payload.sourceId);
    if (!source) throw Object.assign(new Error('That request no longer exists.'), { statusCode: 404 });
    const body = editedBody(source, payload);
    const next = analyzeRequest(body, { rules: store.settings.rules });
    const scale = source.analysis.est.scale || 1;
    const sum = (segs) => {
      const by = Object.fromEntries(CATEGORIES.map((c) => [c.id, 0]));
      let total = 0;
      for (const s of segs) {
        by[s.category] += s.tokens;
        total += s.tokens;
      }
      for (const k of Object.keys(by)) by[k] = Math.round(by[k] * scale);
      return { total: Math.round(total * scale), byCategory: by, segments: segs.length };
    };
    return { before: sum(source.analysis.request.segments), after: sum(next.segments), model: body.model, body };
  }

  async function runReplay(payload) {
    const source = store.getFull(payload.sourceId);
    if (!source) throw Object.assign(new Error('That request no longer exists.'), { statusCode: 404 });
    const routeId = source.record.route;
    const route = routes()[routeId];
    if (!route) throw Object.assign(new Error(`No upstream is registered for route "${routeId}". Run "inspector on" first.`), { statusCode: 409 });

    let pairs = liveHeaders.get(routeId);
    if (!pairs) {
      const token = process.env.AI_INSPECTOR_TOKEN;
      if (!token) {
        throw Object.assign(new Error('No credentials in memory yet. Tokens are never written to disk, so after a restart the inspector needs to see one live Codex request before it can replay. Send any prompt from Codex, or start the inspector with AI_INSPECTOR_TOKEN set.'), { statusCode: 409 });
      }
      pairs = source.record.request.headers.filter(([, v]) => !/^\S*\s?\[redacted/.test(v)).concat([['Authorization', `Bearer ${token}`]]);
    }
    pairs = pairs.filter(([k]) => !['content-length', 'content-encoding', 'content-type'].includes(k.toLowerCase()));
    pairs.push(['Content-Type', 'application/json']);

    const body = Buffer.from(JSON.stringify(editedBody(source, payload)));
    const restPath = source.record.request.path;
    const { record, summary } = await exchange({
      routeId, upstreamUrl: joinUrl(route.upstream, restPath), method: 'POST', pairs, body, restPath,
      extra: { replayOf: source.record.id, note: String(payload.note || '').slice(0, 200) || null },
    });
    return { id: record.id, error: record.error || summary?.error || null };
  }

  // ---- API ------------------------------------------------------------------------
  function requestDetail(id) {
    const entry = store.getFull(id);
    if (!entry) return null;
    const { record, analysis } = entry;
    const summary = store.summaries.get(id);
    const session = !record.replayOf && analysis.kind === 'model' ? store.session(analysis.sessionKey) : null;
    const row = session?.requests.find((r) => r.id === id) || null;
    const idx = session ? session.requests.findIndex((r) => r.id === id) : -1;
    const fallback = session ? session.requests.map((r) => r.scale).find(Boolean) : null;
    const scale = analysis.est.scale || fallback || 1;
    const price = priceFor(summary.model, store.settings.prices);

    let cacheDiff = null;
    if (row?.cache.divergeAt && row.cache.prevId) {
      const prev = store.getFull(row.cache.prevId);
      const at = row.cache.divergeAt.index;
      const p = prev?.analysis.request.segments[at];
      const c = analysis.request.segments[at];
      cacheDiff = {
        index: at,
        prev: p ? { label: p.label, category: p.category, tokens: Math.round(p.tokens * scale), text: p.text.slice(0, 200_000) } : null,
        cur: c ? { label: c.label, category: c.category, tokens: Math.round(c.tokens * scale), text: c.text.slice(0, 200_000) } : null,
      };
    }

    return {
      summary,
      session: session ? {
        key: session.key, n: idx + 1, count: session.requests.length,
        prevId: idx > 0 ? session.requests[idx - 1].id : null,
        nextId: idx >= 0 && idx < session.requests.length - 1 ? session.requests[idx + 1].id : null,
      } : null,
      source: record.replayOf ? store.summaries.get(record.replayOf) || { id: record.replayOf, missing: true } : null,
      request: {
        url: record.upstreamUrl, method: record.request.method, path: record.request.path, headers: record.request.headers, bytes: record.request.bytes,
        api: analysis.request.api, model: analysis.request.model, params: analysis.request.params,
        segments: analysis.request.segments.map((s) => ({
          ...s, cal: Math.round(s.tokens * scale),
          children: s.children ? s.children.map((c) => ({ ...c, cal: Math.round(c.tokens * scale) })) : undefined,
        })),
      },
      response: {
        status: record.response?.status || 0, statusText: record.response?.statusText || '', headers: record.response?.headers || [],
        bytes: record.response?.bytes || 0, truncated: Boolean(record.response?.truncated), ...analysis.response,
      },
      est: {
        raw: analysis.est.total, scale: analysis.est.scale, usedScale: scale,
        total: Math.round(analysis.est.total * scale),
        byCategory: Object.fromEntries(Object.entries(analysis.est.byCategory).map(([k, v]) => [k, Math.round(v * scale)])),
      },
      cache: row?.cache || null,
      cacheDiff,
      turn: row?.turn || null,
      cost: costOf(analysis.response.usage, price),
      price,
      timing: { startedAt: record.startedAt, durationMs: record.durationMs, ttfbMs: record.ttfbMs ?? null },
      error: analysis.error,
      replays: store.replaysOf(id),
      unusedTools: session ? session.tools.unused.map((t) => t.name) : [],
      canReplay: analysis.kind === 'model' && Boolean(record.request.body),
      hasCredentials: liveHeaders.has(record.route) || Boolean(process.env.AI_INSPECTOR_TOKEN),
    };
  }

  async function handleApi(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent);
    const method = req.method;

    if (method !== 'GET') {
      // A custom header forces a CORS preflight, which this server never grants.
      if (req.headers['x-ai-inspector'] !== '1') return sendJson(res, 403, { error: 'Missing x-ai-inspector header.' });
    }
    const payload = async () => {
      const raw = (await readBody(req, 128 * 1024 * 1024)).toString('utf8');
      return raw ? JSON.parse(raw) : {};
    };

    if (parts[0] === 'status' && method === 'GET') {
      const state = readState();
      let config = [];
      try {
        config = configStatus();
      } catch {
        /* codex not installed */
      }
      return sendJson(res, 200, {
        version: VERSION, port, tokenizer: tokenizerInfo(), categories: CATEGORIES,
        routes: Object.entries(state.routes || {}).map(([id, r]) => ({ id, provider: r.provider, upstream: redactUrl(r.upstream) })),
        codex: config.map((c) => ({ file: c.file, providers: c.providers.map((p) => ({ provider: p.provider, patched: p.patched, url: redactUrl(p.url) })) })),
        captures: store.summaries.size, dataDir: store.dir,
        insecureTls: insecure(),
      });
    }

    if (parts[0] === 'events' && method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(': connected\n\n');
      uiClients.add(res);
      req.on('close', () => uiClients.delete(res));
      return;
    }

    if (parts[0] === 'sessions' && parts.length === 1 && method === 'GET') {
      return sendJson(res, 200, { sessions: store.sessionRows(), other: store.others(), currency: store.settings.currency });
    }
    if (parts[0] === 'sessions' && parts.length >= 2) {
      const key = parts[1];
      if (method === 'DELETE' && parts.length === 2) return sendJson(res, 200, { deleted: store.deleteSession(key) });
      const session = store.session(key);
      if (!session) return sendJson(res, 404, { error: 'No such session.' });
      if (parts[2] === 'report' && method === 'GET') {
        const md = sessionReport(session, { settings: store.settings, tokenizer: tokenizerInfo() });
        res.writeHead(200, {
          'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store',
          ...(url.searchParams.has('download') ? { 'content-disposition': `attachment; filename="codex-session-${String(key).slice(0, 8)}.md"` } : {}),
        });
        return res.end(md);
      }
      if (method === 'GET') return sendJson(res, 200, { session, currency: store.settings.currency });
    }

    if (parts[0] === 'requests' && parts.length >= 2 && method === 'GET') {
      if (parts[2] === 'raw') {
        const record = store.getRecord(parts[1]);
        if (!record) return sendJson(res, 404, { error: 'No such request.' });
        const text = parts[3] === 'response' ? record.response?.body || '' : record.request.body || '';
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(text);
      }
      const detail = requestDetail(parts[1]);
      return detail ? sendJson(res, 200, detail) : sendJson(res, 404, { error: 'No such request.' });
    }

    if (parts[0] === 'replay' && method === 'POST') {
      const body = await payload();
      if (parts[1] === 'preview') {
        const p = previewReplay(body);
        return sendJson(res, 200, { before: p.before, after: p.after, model: p.model, body: body.wantBody ? JSON.stringify(p.body, null, 2) : undefined });
      }
      return sendJson(res, 200, await runReplay(body));
    }

    if (parts[0] === 'settings') {
      if (method === 'GET') return sendJson(res, 200, store.settings);
      if (method === 'PUT') return sendJson(res, 200, store.saveSettings(await payload()));
    }

    if (parts[0] === 'captures' && method === 'DELETE') return sendJson(res, 200, { deleted: store.clear() });

    return sendJson(res, 404, { error: 'Unknown API endpoint.' });
  }

  function serveStatic(res, pathname) {
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const file = path.normalize(path.join(UI_DIR, rel));
    if (!file.startsWith(UI_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
    });
    fs.createReadStream(file).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!loopbackHost(req)) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        return res.end('ai-inspector only answers on localhost.');
      }
      const proxied = /^\/p\/([A-Za-z0-9_-]+)\/?(.*)$/.exec(req.url || '');
      if (proxied) return await handleProxy(req, res, proxied[1], proxied[2]);
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405);
        return res.end();
      }
      return serveStatic(res, url.pathname);
    } catch (err) {
      log(`error: ${err.stack || err.message}`);
      if (!res.headersSent) sendJson(res, err.statusCode || 500, { error: err.message });
      else res.end();
    }
  });
  server.on('upgrade', (req, socket, head) => {
    handleUpgrade(req, socket, head).catch(() => socket.destroy());
  });
  // Streaming model responses can run for many minutes.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 60_000;

  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve(server.address().port));
    }),
    close: () => new Promise((resolve) => {
      for (const res of uiClients) res.end();
      for (const socket of tunnels) socket.destroy();
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
  };
}
