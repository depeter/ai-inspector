// Try the UI without Codex or a real gateway:  npm run demo
// Starts a mock gateway and an inspector on throwaway folders (your real Codex
// config and captures are not touched), plays a scripted session through the
// proxy, and leaves the UI running.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-inspector-demo-'));
process.env.AI_INSPECTOR_HOME = path.join(tmp, 'data');
process.env.CODEX_HOME = path.join(tmp, 'codex');
fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });

const { createMockGateway } = await import('./mock-gateway.mjs');
const { sessionScript, mockScript, runSession, baseBody, contextItems, user, call, result, assistant } = await import('./fixtures.mjs');
const { Store } = await import('../src/store.mjs');
const { createInspector } = await import('../src/server.mjs');
const { turnOn } = await import('../src/codex-config.mjs');

const steps = sessionScript({ sessionId: '019ac4e2-7b1f-7d30-9c55-demo00000001', model: 'gpt-demo' });
const gateway = createMockGateway({ requireToken: 'demo-token', script: mockScript(steps) });
const gatewayPort = await gateway.listen();
fs.writeFileSync(path.join(process.env.CODEX_HOME, 'config.toml'),
  `model_provider = "corp"\n\n[model_providers.corp]\nname = "Demo gateway"\nbase_url = "http://127.0.0.1:${gatewayPort}/compatible/v1/"\nenv_key = "CORP_TOKEN"\nwire_api = "responses"\n`);

const port = Number(process.argv[2]) || 8799;
const store = new Store(process.env.AI_INSPECTOR_HOME);
const inspector = createInspector({ store, port });
await inspector.listen();
turnOn({ port });
const base = `http://127.0.0.1:${port}/p/corp`;

await runSession(base, steps, { token: 'demo-token' });

// A second, short session from the IDE extension with a healthy cache.
const h2 = [...contextItems(), user('Add a unit test for the date parser.')];
const short = [];
const add = (items) => {
  h2.push(...items);
  short.push({ body: baseBody({ model: 'gpt-demo', sessionId: '019ac4e2-8c20-7e41-a1b2-demo00000002', input: structuredClone(h2) }) });
};
add([]);
add([call('shell', { command: ['cat', 'src/date.ts'] }, 'c1'), result('c1', 'export function parse(s) {\n' + '  // ...\n'.repeat(80) + '}')]);
add([call('mcp__jira__get_issue', { query: 'PLAT-112' }, 'c2'), result('c2', '{"key":"PLAT-112","summary":"Date parser rejects ISO week dates"}')]);
add([assistant('Added three cases covering ISO week dates.')]);
await runSession(base, short, { token: 'demo-token', headers: { originator: 'codex_vscode', 'user-agent': 'codex_vscode/0.167.2' } });

console.log(`Demo inspector running at http://127.0.0.1:${port}  (Ctrl+C to stop; data in ${tmp})`);
process.on('SIGINT', async () => {
  await inspector.close();
  await gateway.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
});
