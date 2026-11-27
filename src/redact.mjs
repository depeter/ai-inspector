// Secrets are masked before a capture is written to disk. The real values are
// only ever held in memory (for replay) and are gone when the process exits.

const SECRET_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'openai-api-key',
  'x-auth-token',
  'x-access-token',
  'ocp-apim-subscription-key',
]);

// Anchored at the end so "x-auth-token" is masked but "x-ratelimit-remaining-tokens" is not.
const SECRET_NAME = /(^|[-_])(token|secret|password|api[-_]?key|credentials?|signature)$/i;
const SECRET_QUERY = /^(key|api[-_]?key|token|access[-_]?token|sig|signature|code|password)$/i;

export function isSecretHeader(name) {
  const n = String(name).toLowerCase();
  return SECRET_HEADERS.has(n) || SECRET_NAME.test(n);
}

function mask(value) {
  const v = String(value);
  const scheme = /^(Bearer|Basic|Token)\s+/i.exec(v);
  const secret = scheme ? v.slice(scheme[0].length) : v;
  return `${scheme ? scheme[1] + ' ' : ''}[redacted, ${secret.length} chars]`;
}

/** @param {Array<[string,string]>} pairs */
export function redactHeaders(pairs) {
  return pairs.map(([k, v]) => [k, isSecretHeader(k) ? mask(v) : v]);
}

export function redactUrl(url) {
  try {
    const u = new URL(url);
    for (const key of [...u.searchParams.keys()]) {
      if (SECRET_QUERY.test(key)) u.searchParams.set(key, '[redacted]');
    }
    if (u.password) u.password = '[redacted]';
    return u.toString();
  } catch {
    return url;
  }
}
