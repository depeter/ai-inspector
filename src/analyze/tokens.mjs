// Token counting. Uses OpenAI's o200k_base tokenizer when the optional
// gpt-tokenizer package is installed, and a character heuristic otherwise.
// Either way these are estimates of each chunk's share: the request total is
// calibrated against the usage the gateway reports (see analyze/index.mjs).

import { createHash } from 'node:crypto';

let encoder = null;
try {
  const mod = await import('gpt-tokenizer/encoding/o200k_base');
  encoder = (text) => mod.countTokens(text, { allowedSpecial: 'all' });
  encoder('warm up');
} catch {
  encoder = null;
}

export function tokenizerInfo() {
  return encoder
    ? { mode: 'tokenizer', encoding: 'o200k_base', exact: false }
    : { mode: 'heuristic', encoding: 'chars/4', exact: false };
}

export function heuristicCount(text) {
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii++;
    else other++;
  }
  return Math.ceil(ascii / 3.9 + other / 1.6);
}

export function hashText(text) {
  return createHash('sha1').update(text).digest('hex').slice(0, 16);
}

const cache = new Map();
const CACHE_LIMIT = 100_000;

/** Count tokens in a string, memoised by content hash (history repeats on every request). */
export function countTokens(text, hash) {
  if (!text) return 0;
  const key = hash || hashText(text);
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let n;
  try {
    n = encoder ? encoder(text) : heuristicCount(text);
  } catch {
    n = heuristicCount(text);
  }
  if (cache.size >= CACHE_LIMIT) cache.clear();
  cache.set(key, n);
  return n;
}
