import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const UI_DIR = path.join(ROOT, 'ui');
export const DEFAULT_PORT = 8787;

/** Where captures, settings and proxy state live. Override with AI_INSPECTOR_HOME. */
export function dataDir() {
  return process.env.AI_INSPECTOR_HOME || path.join(os.homedir(), '.ai-inspector');
}

/** Codex's config folder: %USERPROFILE%\.codex on Windows, ~/.codex elsewhere, or CODEX_HOME. */
export function codexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Write through a temp file so a crash never leaves a half-written file behind. */
export function writeFileAtomic(file, content) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

export function writeJson(file, value) {
  writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n');
}
