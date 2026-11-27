// Capture storage: one gzipped JSON file per request/response pair plus an
// append-only index of summaries. Plain files keep the tool dependency-free and
// let people inspect or delete captures by hand.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { ensureDir, readJson, writeJson, writeFileAtomic } from './paths.mjs';
import { analyzeCapture, compactAnalysis, summaryOf, ANALYSIS_VERSION } from './analyze/index.mjs';
import { buildSession, sessionRow } from './analyze/session.mjs';
import { DEFAULT_SETTINGS } from './analyze/cost.mjs';

class Lru {
  constructor(limit) {
    this.limit = limit;
    this.map = new Map();
  }
  get(key) {
    const v = this.map.get(key);
    if (v !== undefined) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }
  set(key, value) {
    this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.limit) this.map.delete(this.map.keys().next().value);
  }
  delete(key) {
    this.map.delete(key);
  }
  clear() {
    this.map.clear();
  }
}

export class Store extends EventEmitter {
  constructor(dir) {
    super();
    this.dir = ensureDir(dir);
    this.captureDir = ensureDir(path.join(dir, 'captures'));
    this.indexFile = path.join(dir, 'index.jsonl');
    this.settingsFile = path.join(dir, 'settings.json');
    this.summaries = new Map(); // id -> summary, insertion order = time order
    this.full = new Lru(16);
    this.compact = new Lru(4000);
    this.sessionCache = new Lru(12);
    this.seq = 0;
    this.settingsStamp = 0;
    this.settings = this.#loadSettings();
    this.#loadIndex();
  }

  // ---- settings -------------------------------------------------------------
  #loadSettings() {
    const saved = readJson(this.settingsFile, {});
    return { ...DEFAULT_SETTINGS, ...saved };
  }

  saveSettings(next) {
    const clean = { ...this.settings };
    if (Array.isArray(next.prices)) {
      clean.prices = next.prices
        .filter((p) => p && typeof p.match === 'string' && p.match.trim())
        .map((p) => ({
          match: p.match.trim(),
          input: Number(p.input) || 0,
          cachedInput: p.cachedInput === '' || p.cachedInput == null ? Number(p.input) || 0 : Number(p.cachedInput) || 0,
          output: Number(p.output) || 0,
        }));
      if (!clean.prices.some((p) => p.match === '*')) clean.prices.push({ ...DEFAULT_SETTINGS.prices[0] });
    }
    if (typeof next.currency === 'string' && next.currency.trim()) clean.currency = next.currency.trim().slice(0, 8);
    if (Array.isArray(next.rules)) clean.rules = next.rules.filter((r) => r && r.match && r.category && r.label);
    if (typeof next.insecureTls === 'boolean') clean.insecureTls = next.insecureTls;
    const rulesChanged = JSON.stringify(clean.rules) !== JSON.stringify(this.settings.rules);
    this.settings = clean;
    this.settingsStamp++;
    writeJson(this.settingsFile, clean);
    this.sessionCache.clear();
    if (rulesChanged) {
      this.full.clear();
      this.compact.clear();
      this.#reanalyzeAll();
    }
    return clean;
  }

  // ---- index ----------------------------------------------------------------
  #loadIndex() {
    let stale = 0;
    if (fs.existsSync(this.indexFile)) {
      for (const line of fs.readFileSync(this.indexFile, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const s = JSON.parse(line);
          if (s.v !== ANALYSIS_VERSION) stale++;
          this.summaries.set(s.id, s);
        } catch {
          /* skip a torn line */
        }
      }
    }
    if (stale) this.#reanalyzeAll();
  }

  #reanalyzeAll() {
    for (const [id, old] of [...this.summaries]) {
      const record = this.getRecord(id);
      if (!record) {
        this.summaries.delete(id);
        continue;
      }
      const analysis = analyzeCapture(record, this.settings);
      this.summaries.set(id, { ...summaryOf(analysis, record), file: old.file });
    }
    this.#rewriteIndex();
  }

  #rewriteIndex() {
    writeFileAtomic(this.indexFile, [...this.summaries.values()].map((s) => JSON.stringify(s)).join('\n') + (this.summaries.size ? '\n' : ''));
  }

  newId() {
    this.seq = (this.seq + 1) % 1296;
    return `${Date.now().toString(36)}${this.seq.toString(36).padStart(2, '0')}${randomBytes(2).toString('hex')}`;
  }

  // ---- captures -------------------------------------------------------------
  save(record) {
    const day = new Date(record.startedAt).toISOString().slice(0, 10);
    const rel = path.join(day, `${record.id}.json.gz`);
    const file = path.join(this.captureDir, rel);
    ensureDir(path.dirname(file));
    fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(record)));
    const analysis = analyzeCapture(record, this.settings);
    const summary = { ...summaryOf(analysis, record), file: rel };
    this.summaries.set(record.id, summary);
    fs.appendFileSync(this.indexFile, JSON.stringify(summary) + '\n');
    this.full.set(record.id, { record, analysis });
    this.compact.set(record.id, compactAnalysis(analysis, record));
    this.sessionCache.delete(summary.sessionKey);
    this.emit('capture', summary);
    return summary;
  }

  getRecord(id) {
    const s = this.summaries.get(id);
    if (!s) return null;
    try {
      return JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(this.captureDir, s.file))).toString('utf8'));
    } catch {
      return null;
    }
  }

  /** Full analysis with segment text, for the request view. */
  getFull(id) {
    const hit = this.full.get(id);
    if (hit) return hit;
    const record = this.getRecord(id);
    if (!record) return null;
    const analysis = analyzeCapture(record, this.settings);
    const entry = { record, analysis };
    this.full.set(id, entry);
    if (!this.compact.get(id)) this.compact.set(id, compactAnalysis(analysis, record));
    return entry;
  }

  getCompact(id) {
    const hit = this.compact.get(id);
    if (hit) return hit;
    const record = this.getRecord(id);
    if (!record) return null;
    const c = compactAnalysis(analyzeCapture(record, this.settings), record);
    this.compact.set(id, c);
    return c;
  }

  list() {
    return [...this.summaries.values()];
  }

  // ---- sessions -------------------------------------------------------------
  #grouped() {
    const groups = new Map();
    for (const s of this.summaries.values()) {
      if (s.kind !== 'model' || !s.sessionKey || s.replayOf) continue;
      if (!groups.has(s.sessionKey)) groups.set(s.sessionKey, []);
      groups.get(s.sessionKey).push(s);
    }
    return groups;
  }

  sessionRows() {
    const rows = [];
    for (const [key, list] of this.#grouped()) rows.push(sessionRow(key, list, this.settings));
    return rows.sort((a, b) => b.lastTs - a.lastTs);
  }

  session(key) {
    const list = this.list().filter((s) => s.sessionKey === key && s.kind === 'model');
    if (!list.length) return null;
    const stamp = `${list.length}:${list[list.length - 1].id}:${this.settingsStamp}`;
    const hit = this.sessionCache.get(key);
    if (hit && hit.stamp === stamp) return hit.session;
    const items = [];
    for (const summary of list) {
      const compact = this.getCompact(summary.id);
      if (compact) items.push({ summary, compact });
    }
    const session = buildSession(key, items, this.settings);
    this.sessionCache.set(key, { stamp, session });
    return session;
  }

  replaysOf(id) {
    return this.list().filter((s) => s.replayOf === id);
  }

  others() {
    return this.list().filter((s) => s.kind !== 'model').slice(-200).reverse();
  }

  // ---- deletion -------------------------------------------------------------
  #remove(ids) {
    for (const id of ids) {
      const s = this.summaries.get(id);
      if (!s) continue;
      try {
        fs.unlinkSync(path.join(this.captureDir, s.file));
      } catch {
        /* already gone */
      }
      this.summaries.delete(id);
      this.full.delete(id);
      this.compact.delete(id);
    }
    this.sessionCache.clear();
    this.#rewriteIndex();
    this.emit('change');
  }

  deleteSession(key) {
    const direct = this.list().filter((s) => s.sessionKey === key).map((s) => s.id);
    const replays = this.list().filter((s) => s.replayOf && direct.includes(s.replayOf)).map((s) => s.id);
    this.#remove([...direct, ...replays]);
    return direct.length + replays.length;
  }

  clear() {
    const n = this.summaries.size;
    this.#remove([...this.summaries.keys()]);
    return n;
  }
}
