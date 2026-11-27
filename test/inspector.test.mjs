import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-inspector-test-'));
process.env.AI_INSPECTOR_HOME = path.join(tmp, 'data');
process.env.CODEX_HOME = path.join(tmp, 'codex');
fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });

const { createMockGateway } = await import('./mock-gateway.mjs');
const { sessionScript, mockScript, runSession, baseBody, contextItems, user } = await import('./fixtures.mjs');
const { Store } = await import('../src/store.mjs');
const { createInspector } = await import('../src/server.mjs');
const { turnOn, turnOff, patchText, restoreText, findProviders } = await import('../src/codex-config.mjs');
const { analyzeRequest, applyEdits } = await import('../src/analyze/request.mjs');
const { redactHeaders } = await import('../src/redact.mjs');

const TOKEN = 'test-token';
const steps = sessionScript();
let gateway, gatewayPort, inspector, port, store, base, results;

const api = async (p, init) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/${p}`, init);
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
};
const post = (p, body) => api(p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ai-inspector': '1' }, body: JSON.stringify(body) });

before(async () => {
  gateway = createMockGateway({ requireToken: TOKEN, script: mockScript(steps) });
  gatewayPort = await gateway.listen();
  fs.writeFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), [
    'model = "gpt-test"',
    'model_provider = "corp"',
    '',
    '[model_providers.corp]',
    'name = "Corporate gateway"',
    `base_url = "http://127.0.0.1:${gatewayPort}/compatible/v1/"  # team endpoint`,
    'env_key = "CORP_TOKEN"',
    'wire_api = "responses"',
    '',
    '[projects."C:\\\\repo"]',
    'trust_level = "trusted"',
    '',
  ].join('\r\n'));

  store = new Store(process.env.AI_INSPECTOR_HOME);
  inspector = createInspector({ store, port: 0 });
  port = await inspector.listen();
  turnOn({ port });
  base = `http://127.0.0.1:${port}/p/corp`;
  results = await runSession(base, steps, { token: TOKEN });
});

after(async () => {
  await inspector.close();
  await gateway.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('config: on rewrites base_url, keeps CRLF and comments, off restores byte-for-byte', () => {
  const file = path.join(process.env.CODEX_HOME, 'config.toml');
  const patched = fs.readFileSync(file, 'utf8');
  assert.match(patched, new RegExp(`base_url = "http://127\\.0\\.0\\.1:${port}/p/corp/"  # team endpoint`));
  assert.ok(patched.includes('\r\n') && !/[^\r]\n/.test(patched), 'CRLF line endings preserved');
  const [p] = findProviders(patched);
  assert.equal(p.patched, true);
  assert.equal(p.original, `http://127.0.0.1:${gatewayPort}/compatible/v1/`);
  const original = fs.readFileSync(file + '.ai-inspector.bak', 'utf8');
  assert.equal(restoreText(patched).text, original);
  // Running `on` twice must not stack markers.
  assert.equal(patchText(patched, port).text, patched);
});

test('config: dotted keys, quoted ids, openai_base_url and non-provider tables', () => {
  const toml = [
    'openai_base_url = "https://api.example.com/v1"',
    'model_providers."my corp".base_url = \'https://a.example.com/x\'',
    '[model_providers.second]',
    '  base_url="https://b.example.com/v1"',
    '[mcp_servers.thing]',
    'base_url = "https://not-a-provider.example.com"',
  ].join('\n');
  const { text, routes } = patchText(toml, 9000);
  assert.deepEqual(Object.keys(routes).sort(), ['my_corp', 'openai', 'second']);
  assert.equal(routes.second.upstream, 'https://b.example.com/v1');
  assert.ok(text.includes('base_url = "https://not-a-provider.example.com"'), 'unrelated base_url untouched');
  assert.ok(text.includes('  base_url="http://127.0.0.1:9000/p/second/"'));
  assert.equal(restoreText(text).text, toml);
});

test('proxy: forwards to the gateway path and streams the response through unchanged', () => {
  assert.equal(results.length, steps.length);
  for (const r of results) {
    assert.equal(r.status, 200);
    assert.match(r.text, /event: response\.completed/);
    assert.equal(r.headers.get('x-ratelimit-remaining-tokens'), '987654');
  }
  const first = gateway.log.find((l) => l.method === 'POST');
  assert.equal(first.url, '/compatible/v1/responses');
  assert.equal(first.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(first.headers.host, `127.0.0.1:${gatewayPort}`);
  assert.deepEqual(JSON.parse(first.body), steps[0].body);
});

test('proxy: gateway errors and auth failures pass through and are captured', async () => {
  const bad = await fetch(`${base}/responses`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' }, body: JSON.stringify(baseBody({ sessionId: 'sess-auth', input: [user('hi')] })) });
  assert.equal(bad.status, 401);
  assert.match(await bad.text(), /Invalid personal token/);
  const models = await fetch(`${base}/models`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(models.status, 200);
  const { body } = await api('sessions');
  assert.ok(body.other.some((o) => o.path === '/models' && o.status === 200), 'non-model call listed separately');
});

test('proxy: unknown route and unreachable gateway produce readable errors', async () => {
  const unknown = await fetch(`http://127.0.0.1:${port}/p/nope/responses`, { method: 'POST', body: '{}' });
  assert.equal(unknown.status, 502);
  assert.match((await unknown.json()).error.message, /no upstream is registered/);

  const statePath = path.join(process.env.AI_INSPECTOR_HOME, 'state.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  state.routes.dead = { provider: 'dead', upstream: 'http://127.0.0.1:1/v1' };
  fs.writeFileSync(statePath, JSON.stringify(state));
  await new Promise((r) => setTimeout(r, 1100)); // route cache refresh
  const dead = await fetch(`http://127.0.0.1:${port}/p/dead/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(baseBody({ sessionId: 'sess-dead', input: [user('hi')] })) });
  assert.equal(dead.status, 502);
  assert.match((await dead.json()).error.message, /refused the connection/);
});

test('proxy: WebSocket upgrades are tunnelled and flagged as not decoded', async () => {
  const http = await import('node:http');
  const echo = http.createServer();
  echo.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (d) => socket.write(d));
    socket.on('error', () => {});
  });
  const echoPort = await new Promise((r) => echo.listen(0, '127.0.0.1', () => r(echo.address().port)));
  const statePath = path.join(process.env.AI_INSPECTOR_HOME, 'state.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  state.routes.ws = { provider: 'ws', upstream: `http://127.0.0.1:${echoPort}/v1` };
  fs.writeFileSync(statePath, JSON.stringify(state));
  await new Promise((r) => setTimeout(r, 1100));

  const echoed = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/p/ws/responses', headers: { Connection: 'Upgrade', Upgrade: 'websocket', Authorization: `Bearer ${TOKEN}` } });
    req.on('upgrade', (res, socket) => {
      assert.equal(res.statusCode, 101);
      socket.write('ping-through-tunnel');
      socket.once('data', (d) => {
        socket.destroy();
        resolve(d.toString());
      });
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(echoed, 'ping-through-tunnel');
  echo.closeAllConnections?.();
  echo.close();
  const { body } = await api('sessions');
  const entry = body.other.find((o) => o.kind === 'websocket');
  assert.ok(entry, 'upgrade recorded');
  assert.match(entry.error, /not decoded/);
});

test('security: the token never reaches disk and non-loopback hosts are refused', async () => {
  const dir = process.env.AI_INSPECTOR_HOME;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const files = walk(dir);
  assert.ok(files.some((f) => f.endsWith('.json.gz')));
  for (const f of files) {
    const raw = fs.readFileSync(f);
    const text = f.endsWith('.gz') ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8');
    assert.ok(!text.includes(TOKEN), `${path.basename(f)} contains the token`);
  }
  assert.deepEqual(redactHeaders([['Authorization', 'Bearer abc123'], ['x-ratelimit-remaining-tokens', '5'], ['X-Api-Key', 'k']]), [
    ['Authorization', 'Bearer [redacted, 6 chars]'], ['x-ratelimit-remaining-tokens', '5'], ['X-Api-Key', '[redacted, 1 chars]'],
  ]);

  const http = await import('node:http');
  const status = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port, path: '/api/status', headers: { host: 'evil.example.com' } }, (res) => resolve(res.statusCode));
  });
  assert.equal(status, 403);
  const noHeader = await api('captures', { method: 'DELETE' });
  assert.equal(noHeader.status, 403);
});

test('analysis: chunks are attributed to their sources', () => {
  const a = analyzeRequest(steps[7].body);
  const by = (kind) => a.segments.filter((s) => s.kind === kind);
  assert.equal(by('base_instructions').length, 1);
  assert.ok(by('base_instructions')[0].children.some((c) => c.label === 'Editing constraints'));
  assert.equal(by('tool_builtin').length, 3);
  assert.equal(by('tool_mcp').length, 11);
  assert.equal(by('tool_mcp')[0].meta.server, 'jira');
  assert.equal(by('skills_catalog')[0].children.filter((c) => c.meta.skill).length, 6);
  assert.equal(by('agents_md')[0].label, 'AGENTS.md (C:\\repo)');
  assert.equal(by('agents_md')[0].category, 'rules');
  assert.deepEqual(by('personalization').map((s) => s.category), ['personal']);
  assert.deepEqual(by('memories').map((s) => s.category), ['personal']);
  assert.equal(by('environment')[0].category, 'harness');
  assert.equal(by('skill_body')[0].label, 'Loaded skill: release-notes');
  assert.equal(by('tool_output').find((s) => s.meta.callId === 'call_2').label, 'mcp__github__get_pull_request result');
  assert.equal(by('reasoning').length, 1);
  assert.ok(by('reasoning')[0].approx);
  assert.equal(by('user_message').length, 3);
  for (const s of a.segments) assert.ok(s.ptr.startsWith('/'), 'every chunk has a pointer');
});

test('analysis: namespaced tools and code-mode calls (Codex 0.167 shapes)', () => {
  const body = baseBody({
    tools: [],
    input: [
      { type: 'additional_tools', id: 'at_1', role: 'developer', tools: [{ type: 'namespace', name: 'functions', description: '', tools: [
        { type: 'custom', name: 'exec', description: 'Run JavaScript code to orchestrate tool calls' },
        { type: 'function', name: 'mcp__omni__ask_helpers', description: 'Ask helpers', parameters: {} },
      ] }] },
      user('go'),
      { type: 'custom_tool_call', name: 'exec', call_id: 'c1', input: 'const r = await tools.mcp__omni__ask_helpers({questions: []});' },
      { type: 'custom_tool_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'Script completed\n' }, { type: 'input_text', text: 'answer' }] },
    ],
  });
  const a = analyzeRequest(body);
  const tools = a.segments.filter((s) => s.category === 'tools');
  assert.deepEqual(tools.map((s) => s.label), ['exec', 'mcp__omni__ask_helpers']);
  assert.equal(tools[1].meta.server, 'omni');
  assert.equal(tools[1].ptr, '/input/0/tools/0/tools/1');
  const callSeg = a.segments.find((s) => s.kind === 'tool_call');
  assert.deepEqual(callSeg.meta.nested, ['mcp__omni__ask_helpers']);
  assert.equal(a.segments.find((s) => s.kind === 'tool_output').text, 'Script completed\n\nanswer');
});

test('analysis: untagged memory blocks, non-string instructions and unattributed fields', () => {
  const body = baseBody({ input: [
    { type: 'message', role: 'developer', content: [
      { type: 'input_text', text: '## Memory\nYou have access to a memory folder with guidance from prior runs.' },
      { type: 'input_text', text: 'TEAM MODE ACTIVE: level full.' },
    ] },
    user('hi'),
  ] });
  body.instructions = [{ type: 'message', role: 'system', content: [{ type: 'input_text', text: 'You are Codex.' }] }];
  body.vendor_context = { policy: 'x'.repeat(600) };
  const a = analyzeRequest(body);
  assert.deepEqual(a.segments.filter((s) => s.kind === 'base_instructions').map((s) => [s.ptr, s.text]), [['/instructions/0', 'You are Codex.']]);
  const mem = a.segments.find((s) => s.kind === 'memories');
  assert.equal(mem.category, 'personal');
  assert.equal(mem.label, 'Memory instructions');
  assert.equal(a.segments.find((s) => s.text.startsWith('TEAM MODE')).category, 'harness');
  const extra = a.segments.find((s) => s.kind === 'unattributed');
  assert.equal(extra.label, 'Request field “vendor_context”');
  assert.equal(extra.ptr, '/vendor_context');
  // A custom rule moves a team block to the right source.
  const b = analyzeRequest(body, { rules: [{ match: '^TEAM MODE ACTIVE', category: 'personal', label: 'Team mode' }] });
  assert.deepEqual([b.segments.find((s) => s.text.startsWith('TEAM MODE')).category, b.segments.find((s) => s.text.startsWith('TEAM MODE')).label], ['personal', 'Team mode']);

  const obj = analyzeRequest({ ...baseBody({ input: [user('hi')] }), instructions: { text: 'Base text', provenance: 'model' } });
  assert.equal(obj.segments.find((s) => s.kind === 'base_instructions').text, 'Base text');
});

test('session: totals, timeline and findings', async () => {
  const { body } = await api('sessions');
  const row = body.sessions.find((s) => s.key === 'sess-0001');
  assert.ok(row, 'session grouped by prompt_cache_key');
  assert.equal(row.requests, 8);
  assert.equal(row.client, 'CLI');

  const { body: detail } = await api('sessions/sess-0001');
  const s = detail.session;
  assert.equal(s.requests.length, 8);
  assert.ok(s.totals.input > 0 && s.totals.cached > 0);
  // Calibration: each request's chunks add up to the input the gateway reported.
  for (const r of s.requests) {
    const sum = r.bands.reduce((t, b) => t + b.tokens, 0);
    assert.ok(Math.abs(sum - r.usage.input) <= r.bands.length, `request ${r.n}: ${sum} vs ${r.usage.input}`);
  }
  assert.deepEqual(s.requests.filter((r) => r.turn).map((r) => r.n), [1, 5, 8]);

  assert.equal(s.requests[4].cache.verdict, 'break');
  assert.match(s.requests[4].cache.note, /tool list changed/i);
  assert.equal(s.requests[6].cache.verdict, 'miss');
  for (const n of [2, 3, 4, 6, 8]) assert.equal(s.requests[n - 1].cache.verdict, 'ok', `request ${n}`);

  const finding = (id) => s.findings.find((f) => f.id === id);
  assert.ok(finding('fixed-overhead').tokens > 3000);
  // Jira was never called; GitHub was called once; built-ins shell and apply_patch were called.
  const unused = s.tools.unused.map((t) => t.name);
  assert.equal(unused.filter((n) => n.startsWith('mcp__jira__')).length, 5);
  assert.ok(!unused.includes('mcp__github__get_pull_request') && !unused.includes('shell') && !unused.includes('apply_patch'));
  assert.ok(unused.includes('update_plan'));
  assert.equal(s.tools.servers.find((x) => x.server === 'jira').calls, 0);
  assert.equal(s.skills.listed, 6);
  assert.deepEqual(s.skills.rows.filter((k) => k.loaded).map((k) => k.name), ['release-notes']);
  assert.ok(finding('unused-skills'));
  assert.ok(finding('duplicates').items.some((i) => /shell result/.test(i.label)), 'same file read twice');
  assert.ok(finding('heavy-tool-results'));
  assert.match(finding('cache').title, /1 prefix break and 1 unexplained miss/);
  assert.ok(s.totals.cost > 0);
});

test('request detail: chunks, usage, redacted headers and the cache diff', async () => {
  const { body: detail } = await api('sessions/sess-0001');
  const id = detail.session.requests[4].id;
  const { body: r } = await api(`requests/${id}`);
  assert.equal(r.response.usage.input, detail.session.requests[4].usage.input);
  assert.equal(r.request.headers.find(([k]) => k.toLowerCase() === 'authorization')[1], 'Bearer [redacted, 10 chars]');
  assert.equal(r.session.n, 5);
  assert.equal(r.cache.relation, 'diverged');
  assert.match(r.cacheDiff.prev.label, /mcp__github__/);
  assert.match(r.cacheDiff.cur.label, /mcp__jira__/);
  assert.equal(r.response.output[0].type, 'message');
  const total = r.request.segments.reduce((t, s) => t + s.cal, 0);
  assert.ok(Math.abs(total - r.response.usage.input) <= r.request.segments.length);
  const raw = await api(`requests/${id}/raw/request`);
  assert.equal(raw.body.model, 'gpt-test');
});

test('replay: dropping chunks sends a smaller request and stores it apart from the session', async () => {
  const { body: detail } = await api('sessions/sess-0001');
  const id = detail.session.requests[7].id;
  const { body: r } = await api(`requests/${id}`);
  assert.equal(r.hasCredentials, true);
  const jira = r.request.segments.filter((s) => s.meta.server === 'jira').map((s) => s.ptr);
  const call3 = r.request.segments.find((s) => s.kind === 'tool_call' && s.meta.callId === 'call_3').ptr;
  const instr = r.request.segments.find((s) => s.kind === 'base_instructions');

  const preview = await post('replay/preview', { sourceId: id, exclude: [...jira, call3], edits: { [instr.ptr]: 'You are Codex. Be brief.' } });
  assert.equal(preview.status, 200);
  assert.ok(preview.body.after.total < preview.body.before.total - 2000);
  assert.equal(preview.body.after.byCategory.instructions < 20, true);

  const before = gateway.log.length;
  const run = await post('replay', { sourceId: id, exclude: [...jira, call3], edits: { [instr.ptr]: 'You are Codex. Be brief.' }, note: 'no jira' });
  assert.equal(run.status, 200);
  assert.equal(run.body.error, null);
  const sent = JSON.parse(gateway.log[before].body);
  assert.equal(gateway.log[before].headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(sent.instructions, 'You are Codex. Be brief.');
  assert.ok(!sent.tools.some((t) => t.name.startsWith('mcp__jira__')));
  assert.equal(sent.tools.length, 9);
  // Removing a call removes its result too, so the request stays valid.
  assert.ok(!sent.input.some((i) => i.call_id === 'call_3'));
  assert.ok(sent.input.some((i) => i.call_id === 'call_4'));

  const { body: replay } = await api(`requests/${run.body.id}`);
  assert.equal(replay.summary.replayOf, id);
  assert.ok(replay.response.usage.input < r.response.usage.input);
  const { body: again } = await api('sessions/sess-0001');
  assert.equal(again.session.requests.length, 8, 'replays do not pollute the session');
  const { body: src } = await api(`requests/${id}`);
  assert.equal(src.replays.length, 1);
});

test('cache: zero caching and unreported caching are diagnosed differently', async () => {
  const grow = (model, sessionId) => {
    const h = [...contextItems(), user('Explain the build pipeline.')];
    const out = [];
    for (let i = 0; i < 4; i++) {
      if (i) h.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Step ${i}.` }] }, user(`Continue with step ${i + 1}.`));
      out.push({ body: baseBody({ model, sessionId, input: structuredClone(h) }) });
    }
    return out;
  };
  await runSession(base, grow('gpt-nocache', 'sess-nocache'), { token: TOKEN });
  await runSession(base, grow('gpt-nodetails', 'sess-nodetails'), { token: TOKEN });

  const zero = (await api('sessions/sess-nocache')).body.session;
  assert.equal(zero.totals.cached, 0);
  assert.equal(zero.totals.cacheReported, true);
  const f = zero.findings.find((x) => x.id === 'cache');
  assert.equal(f.level, 'high');
  assert.match(f.title, /Nothing was served from cache in 4 requests/);
  assert.match(f.detail, /3 of 4 requests repeated the previous prompt unchanged/);
  assert.deepEqual(zero.requests.map((r) => r.cache.verdict), ['first', 'miss', 'miss', 'miss']);

  const silent = (await api('sessions/sess-nodetails')).body.session;
  assert.equal(silent.totals.cacheReported, false);
  assert.equal(silent.totals.hitRate, null);
  assert.match(silent.findings.find((x) => x.id === 'cache').title, /does not report cached tokens/);
  assert.deepEqual(silent.requests.map((r) => r.cache.verdict), ['unreported', 'unreported', 'unreported', 'unreported']);
  const rows = (await api('sessions')).body.sessions;
  assert.equal(rows.find((r) => r.key === 'sess-nodetails').cacheReported, false);
});

test('applyEdits: emptied messages and namespaces are dropped, originals untouched', () => {
  const body = { tools: [{ type: 'namespace', name: 'ns', tools: [{ name: 'a' }, { name: 'b' }] }, { name: 'c' }], input: [...contextItems(), user('hello')] };
  const out = applyEdits(body, { exclude: ['/tools/0/tools/0', '/tools/0/tools/1', '/input/1/content/0', '/input/0/content/1'] });
  assert.deepEqual(out.tools, [{ name: 'c' }]);
  assert.equal(out.input.length, body.input.length - 1);
  assert.equal(out.input[0].content.length, body.input[0].content.length - 1);
  assert.equal(body.tools.length, 2);
});

test('report and settings', async () => {
  const report = await api('sessions/sess-0001/report');
  assert.equal(report.status, 200);
  assert.match(report.body, /# Codex session token report/);
  assert.match(report.body, /mcp__jira__search_issues/);
  assert.ok(!report.body.includes('Why does the export endpoint'), 'no prompt text in the report');
  assert.match(report.body, /placeholder prices/);
  assert.match(report.body, /Generated by ai-inspector \d+\.\d+\.\d+\./);
  assert.match(report.body, /Reported input vs\. captured estimate \| ×1\.\d\d/);

  const saved = await api('settings', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-ai-inspector': '1' }, body: JSON.stringify({ prices: [{ match: 'gpt-test*', input: 2, cachedInput: 0.2, output: 8 }] }) });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.prices.length, 2);
  const { body: detail } = await api('sessions/sess-0001');
  const t = detail.session.totals;
  const expected = ((t.input - t.cached) * 2 + t.cached * 0.2 + t.output * 8) / 1e6;
  assert.ok(Math.abs(t.cost - expected) < 1e-9);
  assert.equal(detail.session.placeholderPrices, false);
});

test('store: a restart reloads the index, and off restores the Codex config', async () => {
  const again = new Store(process.env.AI_INSPECTOR_HOME);
  assert.equal(again.sessionRows().find((s) => s.key === 'sess-0001').requests, 8);
  assert.equal(again.session('sess-0001').requests[4].cache.verdict, 'break');
  const file = path.join(process.env.CODEX_HOME, 'config.toml');
  turnOff();
  assert.equal(fs.readFileSync(file, 'utf8'), fs.readFileSync(file + '.ai-inspector.bak', 'utf8'));
});
