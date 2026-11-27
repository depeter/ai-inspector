#!/usr/bin/env node
// ai-inspector command line. See `inspector help`.

import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { spawn } from 'node:child_process';
import { dataDir, codexHome, DEFAULT_PORT } from '../src/paths.mjs';
import { turnOn, turnOff, configStatus, readState } from '../src/codex-config.mjs';

const HELP = `ai-inspector: see what your Codex client actually sends to the model gateway.

Usage: inspector <command> [options]

  start            Run the proxy and the web UI (Ctrl+C to stop)
      --on           Also route Codex through the inspector now, and restore
                     the Codex config when the inspector stops
      --open         Open the web UI in your browser
      --port <n>     Port to listen on (default ${DEFAULT_PORT})
      --insecure-tls Skip TLS certificate checks towards the gateway
  on               Point Codex's provider base_url at the inspector
  off              Restore Codex's original base_url
  status           Show whether Codex is routed through the inspector
  report           Write a Markdown findings report for a session
      --session <id> Session id or prefix (default: the most recent session)
      --out <file>   Write to a file instead of the terminal
  doctor           Check that the gateway is reachable from this machine
  clear            Delete all captures
  help             Show this text

Data is stored in ${dataDir()} (override with AI_INSPECTOR_HOME).
Codex config is read from ${codexHome()} (override with CODEX_HOME).`;

function parseArgs(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [name, inline] = a.slice(2).split('=');
      const takesValue = ['port', 'session', 'out'].includes(name);
      flags[name] = inline ?? (takesValue ? argv[++i] : true);
    } else rest.push(a);
  }
  return { flags, rest };
}

function portFrom(flags) {
  const p = Number(flags.port || process.env.AI_INSPECTOR_PORT || readState().port || DEFAULT_PORT);
  if (!Number.isInteger(p) || p < 1 || p > 65535) {
    console.error(`Invalid port: ${flags.port}`);
    process.exit(2);
  }
  return p;
}

async function isRunning(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

function printConfig(files) {
  if (!files.length) {
    console.log(`No Codex config found in ${codexHome()}.`);
    return false;
  }
  let any = false;
  for (const f of files) {
    console.log(`\n${f.file}`);
    if (!f.providers.length) {
      console.log('  No provider base_url found. The inspector needs a [model_providers.<id>] table with a base_url to redirect.');
      continue;
    }
    for (const p of f.providers) {
      any = true;
      if (p.patched) console.log(`  ${p.provider}: routed through the inspector  (${p.url}  ->  ${p.original})`);
      else console.log(`  ${p.provider}: direct  (${p.url})`);
    }
  }
  return any;
}

async function cmdOn(flags) {
  const port = portFrom(flags);
  const result = turnOn({ port });
  const any = printConfig(result.files.map((f) => ({ file: f.file, providers: f.providers })));
  if (!any) process.exit(1);
  console.log('\nCodex now sends requests through the inspector. Restart any running Codex session (CLI, IDE extension, desktop app) to pick this up.');
  if (!(await isRunning(port))) {
    console.log(`\nThe inspector is not running on port ${port} yet. Start it with "inspector start", or Codex requests will fail.`);
  }
}

function cmdOff() {
  const result = turnOff();
  const n = result.files.reduce((t, f) => t + f.restored.length, 0);
  printConfig(configStatus());
  console.log(n ? '\nCodex talks to the gateway directly again. Restart running Codex sessions to pick this up.' : '\nNothing to restore: Codex was not routed through the inspector.');
}

async function cmdStatus(flags) {
  const port = portFrom(flags);
  const running = await isRunning(port);
  console.log(`Inspector: ${running ? `running at http://127.0.0.1:${port}` : `not running on port ${port}`}`);
  const files = configStatus();
  printConfig(files);
  const patched = files.some((f) => f.providers.some((p) => p.patched));
  if (patched && !running) console.log('\nWarning: Codex is routed through the inspector but the inspector is not running. Run "inspector start" or "inspector off".');
}

async function cmdStart(flags) {
  const port = portFrom(flags);
  if (await isRunning(port)) {
    console.error(`An inspector is already running at http://127.0.0.1:${port}`);
    process.exit(1);
  }
  const { Store } = await import('../src/store.mjs');
  const { createInspector } = await import('../src/server.mjs');
  const { tokenizerInfo } = await import('../src/analyze/tokens.mjs');
  const store = new Store(dataDir());
  const stamp = () => new Date().toTimeString().slice(0, 8);
  const inspector = createInspector({ store, port, insecureTls: Boolean(flags['insecure-tls']), log: (m) => console.log(`${stamp()}  ${m}`) });
  try {
    await inspector.listen();
  } catch (err) {
    console.error(err.code === 'EADDRINUSE' ? `Port ${port} is in use. Pick another with --port.` : `Could not start: ${err.message}`);
    process.exit(1);
  }

  if (flags.on) turnOn({ port });
  const url = `http://127.0.0.1:${port}`;
  console.log(`ai-inspector is running. Open ${url}`);
  console.log(`Captures: ${store.dir} (${store.summaries.size} stored)`);
  const tok = tokenizerInfo();
  console.log(tok.mode === 'tokenizer' ? 'Token estimates: o200k_base tokenizer' : 'Token estimates: character heuristic. Run "npm install" in this folder for tokenizer-based estimates.');
  const files = configStatus();
  const patched = files.some((f) => f.providers.some((p) => p.patched));
  console.log(patched
    ? 'Codex is routed through the inspector. Restart running Codex sessions if you have not since switching.'
    : 'Codex is not routed through the inspector yet. Run "inspector on" in another terminal (or start with --on).');
  console.log('Press Ctrl+C to stop.\n');

  if (flags.open) {
    const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    try {
      spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
    } catch {
      /* no browser launcher */
    }
  }

  // A proxy that dies mid-session breaks Codex, so log unexpected errors and keep serving.
  process.on('uncaughtException', (err) => console.error(`${stamp()}  unexpected error: ${err.stack || err}`));
  process.on('unhandledRejection', (err) => console.error(`${stamp()}  unexpected error: ${err?.stack || err}`));

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    if (flags.on) {
      try {
        turnOff();
        console.log('\nRestored the Codex config.');
      } catch (err) {
        console.error(`\nCould not restore the Codex config: ${err.message}. Run "inspector off".`);
      }
    } else if (configStatus().some((f) => f.providers.some((p) => p.patched))) {
      console.log('\nCodex is still routed through the inspector. Run "inspector off" before using Codex without it.');
    }
    await inspector.close();
    process.exit(0);
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(sig, stop);
}

async function cmdReport(flags) {
  const { Store } = await import('../src/store.mjs');
  const { sessionReport } = await import('../src/analyze/report.mjs');
  const { tokenizerInfo } = await import('../src/analyze/tokens.mjs');
  const store = new Store(dataDir());
  const rows = store.sessionRows();
  if (!rows.length) {
    console.error('No sessions captured yet.');
    process.exit(1);
  }
  const want = typeof flags.session === 'string' ? flags.session : null;
  const row = want ? rows.find((r) => r.key === want) || rows.find((r) => r.key.startsWith(want)) : rows[0];
  if (!row) {
    console.error(`No session matches "${want}". Recent sessions:\n${rows.slice(0, 10).map((r) => `  ${r.key}  ${new Date(r.lastTs).toISOString().slice(0, 16)}  ${r.requests} requests`).join('\n')}`);
    process.exit(1);
  }
  const md = sessionReport(store.session(row.key), { settings: store.settings, tokenizer: tokenizerInfo() });
  if (typeof flags.out === 'string') {
    fs.writeFileSync(flags.out, md);
    console.log(`Wrote ${path.resolve(flags.out)}`);
  } else process.stdout.write(md);
}

async function cmdDoctor(flags) {
  const { upstreamRequest, explainNetworkError, proxyFor } = await import('../src/upstream.mjs');
  const { tokenizerInfo } = await import('../src/analyze/tokens.mjs');
  console.log(`Node ${process.versions.node} on ${process.platform}`);
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 20) console.log('  Node 20 or newer is required.');
  console.log(`Token estimates: ${tokenizerInfo().mode}`);
  let systemCas = 'not available in this Node version (set NODE_EXTRA_CA_CERTS if the gateway uses a company CA)';
  try {
    if (typeof tls.getCACertificates === 'function') systemCas = `${tls.getCACertificates('system').length} certificates from the operating system store are trusted`;
  } catch {
    /* keep default text */
  }
  console.log(`System CA store: ${systemCas}`);
  const state = readState();
  const targets = new Map();
  for (const [id, r] of Object.entries(state.routes || {})) targets.set(id, r.upstream);
  for (const f of configStatus()) for (const p of f.providers) if (!p.patched && /^https?:/.test(p.url)) targets.set(p.provider, p.url);
  if (!targets.size) {
    console.log('\nNo gateway URL known yet. Run "inspector on" first, or add a provider to the Codex config.');
    return;
  }
  for (const [id, upstream] of targets) {
    const url = upstream.replace(/\/+$/, '') + '/models';
    const proxy = proxyFor(new URL(url));
    process.stdout.write(`\n${id}: GET ${url}${proxy ? ` via proxy ${proxy.host}` : ''}\n  `);
    try {
      const { res } = await upstreamRequest({ url, method: 'GET', headers: { accept: 'application/json' }, insecure: Boolean(flags['insecure-tls']) });
      res.resume();
      const note = res.statusCode === 401 || res.statusCode === 403 ? ' (reachable; it wants credentials, which is expected here)' : res.statusCode < 500 ? ' (reachable)' : ' (the gateway answered with a server error)';
      console.log(`HTTP ${res.statusCode}${note}`);
    } catch (err) {
      console.log(explainNetworkError(err, url));
    }
  }
  process.exit(0);
}

async function cmdClear() {
  const { Store } = await import('../src/store.mjs');
  const n = new Store(dataDir()).clear();
  console.log(`Deleted ${n} capture${n === 1 ? '' : 's'}.`);
}

const { flags, rest } = parseArgs(process.argv.slice(2));
const command = rest[0] || 'help';
const commands = { start: cmdStart, on: cmdOn, off: cmdOff, status: cmdStatus, report: cmdReport, doctor: cmdDoctor, clear: cmdClear };
if (flags.help || command === 'help' || !commands[command]) {
  console.log(HELP);
  process.exit(commands[command] || command === 'help' ? 0 : 2);
}
await commands[command](flags);
