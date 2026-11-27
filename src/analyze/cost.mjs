// Prices are per one million tokens and live in settings.json so each team can
// enter what its gateway actually charges. The shipped default is a placeholder.

export const DEFAULT_SETTINGS = {
  currency: 'USD',
  prices: [{ match: '*', input: 1.25, cachedInput: 0.125, output: 10, placeholder: true }],
  rules: [],
  insecureTls: false,
};

function globToRegExp(glob) {
  const escaped = String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

/** First matching row wins; put specific models above the "*" fallback. */
export function priceFor(model, prices) {
  for (const p of prices || []) {
    if (p.match === '*' ) continue;
    if (globToRegExp(p.match).test(model || '')) return p;
  }
  return (prices || []).find((p) => p.match === '*') || null;
}

export function costOf(usage, price) {
  if (!usage || !price) return null;
  const uncached = Math.max(0, usage.input - usage.cached);
  return (uncached * price.input + usage.cached * (price.cachedInput ?? price.input) + usage.output * price.output) / 1e6;
}

/** What `tokens` of input costs at the uncached rate, and how much caching would save on it. */
export function inputCost(tokens, price) {
  if (!price) return null;
  return (tokens * price.input) / 1e6;
}

export function cacheSaving(tokens, price) {
  if (!price) return null;
  return (tokens * (price.input - (price.cachedInput ?? price.input))) / 1e6;
}
