// Switch Codex between talking to the gateway directly and talking to it through
// the inspector. The edit is a text-level patch of config.toml: one base_url line
// per provider is swapped, and the original line is kept right above it as a
// marker comment so `off` can restore it even if every other file is lost.

import fs from 'node:fs';
import path from 'node:path';
import { codexHome, dataDir, readJson, writeJson, writeFileAtomic } from './paths.mjs';

const MARKER = '# ai-inspector:original ';
const TABLE = /^\s*\[\s*model_providers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*\]\s*(#.*)?$/;
const ANY_TABLE = /^\s*\[\[?[^\]]+\]\]?\s*(#.*)?$/;
const BASE_URL = /^(\s*)base_url(\s*=\s*)(["'])(.*?)\3(\s*(#.*)?)$/;
const OPENAI_BASE_URL = /^(\s*)openai_base_url(\s*=\s*)(["'])(.*?)\3(\s*(#.*)?)$/;
const DOTTED = /^(\s*)model_providers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\.base_url(\s*=\s*)(["'])(.*?)\6(\s*(#.*)?)$/;

export function statePath() {
  return path.join(dataDir(), 'state.json');
}

export function readState() {
  return readJson(statePath(), { port: null, routes: {} });
}

export function routeIdFor(provider) {
  return String(provider).replace(/[^A-Za-z0-9_-]/g, '_') || 'provider';
}

export function proxyUrlFor(port, routeId) {
  return `http://127.0.0.1:${port}/p/${routeId}/`;
}

function isInspectorUrl(url) {
  return /^http:\/\/(127\.0\.0\.1|localhost):\d+\/p\/[A-Za-z0-9_-]+\/?$/.test(url);
}

/** Config files Codex may read provider tables from: config.toml plus profile overlays. */
export function configFiles(home = codexHome()) {
  const files = [];
  const main = path.join(home, 'config.toml');
  if (fs.existsSync(main)) files.push(main);
  try {
    for (const name of fs.readdirSync(home)) {
      if (name.endsWith('.config.toml')) files.push(path.join(home, name));
    }
  } catch {
    /* no codex home */
  }
  return files;
}

/**
 * Find every provider base_url in a config text.
 * @returns {Array<{provider:string, line:number, url:string, patched:boolean, original?:string}>}
 */
export function findProviders(text) {
  const lines = text.split(/\r?\n/);
  const found = [];
  let table = null;
  let inProviderTable = false;
  let topLevel = true;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = TABLE.exec(line);
    if (t) {
      table = t[1] ?? t[2] ?? t[3];
      inProviderTable = true;
      topLevel = false;
      continue;
    }
    if (ANY_TABLE.test(line)) {
      inProviderTable = false;
      topLevel = false;
      continue;
    }
    let provider = null;
    let url = null;
    const b = inProviderTable ? BASE_URL.exec(line) : null;
    const d = DOTTED.exec(line);
    const o = topLevel ? OPENAI_BASE_URL.exec(line) : null;
    if (b) {
      provider = table;
      url = b[4];
    } else if (d) {
      provider = d[2] ?? d[3] ?? d[4];
      url = d[7];
    } else if (o) {
      provider = 'openai';
      url = o[4];
    }
    if (provider === null) continue;
    const prev = i > 0 ? lines[i - 1].trim() : '';
    const patched = prev.startsWith(MARKER.trim());
    const entry = { provider, line: i, url, patched };
    if (patched) {
      const orig = /=\s*(["'])(.*?)\1/.exec(prev.slice(MARKER.trim().length));
      entry.original = orig ? orig[2] : undefined;
    }
    found.push(entry);
  }
  return found;
}

function replaceUrl(line, url) {
  return line.replace(/(=\s*)(["'])(.*?)\2/, (_m, eq, q) => `${eq}${q}${url}${q}`);
}

/** Point every provider base_url at the inspector. Returns the new text and the routes created. */
export function patchText(text, port) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const providers = findProviders(text);
  const routes = {};
  const changes = [];
  // Walk bottom-up so inserting marker lines does not shift pending indexes.
  for (const p of [...providers].reverse()) {
    const routeId = routeIdFor(p.provider);
    if (p.patched) {
      if (p.original) routes[routeId] = { provider: p.provider, upstream: p.original };
      const wanted = proxyUrlFor(port, routeId);
      if (p.url !== wanted) {
        lines[p.line] = replaceUrl(lines[p.line], wanted);
        changes.push({ provider: p.provider, from: p.url, to: wanted, upstream: p.original });
      }
      continue;
    }
    if (isInspectorUrl(p.url) || !/^https?:\/\//i.test(p.url)) continue;
    const original = lines[p.line];
    const to = proxyUrlFor(port, routeId);
    lines[p.line] = replaceUrl(original, to);
    lines.splice(p.line, 0, MARKER + original.trim());
    routes[routeId] = { provider: p.provider, upstream: p.url };
    changes.push({ provider: p.provider, from: p.url, to, upstream: p.url });
  }
  return { text: lines.join(eol), routes, changes: changes.reverse() };
}

/** Undo patchText using the marker comments. */
export function restoreText(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const out = [];
  const restored = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith(MARKER.trim()) && i + 1 < lines.length) {
      const indent = /^\s*/.exec(lines[i + 1])[0];
      const original = trimmed.slice(MARKER.trim().length).trim();
      out.push(indent + original);
      restored.push(original);
      i++; // drop the patched line
      continue;
    }
    out.push(lines[i]);
  }
  return { text: out.join(eol), restored };
}

export function turnOn({ port, home = codexHome() } = {}) {
  const files = configFiles(home);
  const state = readState();
  const routes = { ...(state.routes || {}) };
  const report = [];
  for (const file of files) {
    const before = fs.readFileSync(file, 'utf8');
    const { text, routes: found, changes } = patchText(before, port);
    Object.assign(routes, found);
    if (text !== before) {
      const backup = `${file}.ai-inspector.bak`;
      if (!before.includes(MARKER.trim())) fs.writeFileSync(backup, before);
      writeFileAtomic(file, text);
    }
    report.push({ file, changes, providers: findProviders(text) });
  }
  writeJson(statePath(), { ...state, port, routes, codexHome: home, enabledAt: new Date().toISOString() });
  return { files: report, routes };
}

export function turnOff({ home = codexHome() } = {}) {
  const report = [];
  for (const file of configFiles(home)) {
    const before = fs.readFileSync(file, 'utf8');
    const { text, restored } = restoreText(before);
    if (text !== before) writeFileAtomic(file, text);
    report.push({ file, restored });
  }
  const state = readState();
  writeJson(statePath(), { ...state, enabledAt: null });
  return { files: report };
}

export function configStatus(home = codexHome()) {
  return configFiles(home).map((file) => ({
    file,
    providers: findProviders(fs.readFileSync(file, 'utf8')),
  }));
}
