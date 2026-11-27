// Outbound requests to the real gateway. Kept on node:http(s) rather than fetch so
// headers and bytes pass through untouched and streaming is under our control.
// Handles the two things that usually break on a corporate Windows machine:
// a private root CA (Windows certificate store) and an outbound HTTP proxy.

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

let caBundle;
function trustedCas() {
  if (caBundle !== undefined) return caBundle;
  caBundle = null;
  try {
    if (typeof tls.getCACertificates === 'function') {
      const system = tls.getCACertificates('system');
      if (system.length) {
        caBundle = [...new Set([...tls.getCACertificates('default'), ...system])];
      }
    }
  } catch {
    caBundle = null; // fall back to Node's defaults (and NODE_EXTRA_CA_CERTS)
  }
  return caBundle;
}

function tlsOptions(insecure) {
  const opts = {};
  const ca = trustedCas();
  if (ca) opts.ca = ca;
  if (insecure) opts.rejectUnauthorized = false;
  return opts;
}

const agents = new Map();
function agentFor(protocol, insecure) {
  const key = protocol + (insecure ? '!' : '');
  if (!agents.has(key)) {
    agents.set(
      key,
      protocol === 'https:'
        ? new https.Agent({ keepAlive: true, ...tlsOptions(insecure) })
        : new http.Agent({ keepAlive: true }),
    );
  }
  return agents.get(key);
}

function noProxy(hostname) {
  const list = (process.env.NO_PROXY || process.env.no_proxy || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (['localhost', '127.0.0.1', '::1'].includes(hostname)) return true;
  return list.some((entry) => {
    if (entry === '*') return true;
    const e = entry.replace(/^\*?\./, '').replace(/:\d+$/, '');
    return hostname === e || hostname.endsWith('.' + e);
  });
}

export function proxyFor(url) {
  if (noProxy(url.hostname)) return null;
  const env = process.env;
  const value = url.protocol === 'https:'
    ? env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy
    : env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy;
  if (!value) return null;
  try {
    return new URL(/^[a-z]+:\/\//i.test(value) ? value : `http://${value}`);
  } catch {
    return null;
  }
}

/** Open a CONNECT tunnel through an HTTP proxy and resolve with the raw socket. */
function connectTunnel(proxy, host, port) {
  return new Promise((resolve, reject) => {
    const headers = { Host: `${host}:${port}` };
    if (proxy.username) {
      const cred = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(cred).toString('base64');
    }
    const req = http.request({
      host: proxy.hostname,
      port: proxy.port || 80,
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers,
    });
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`outbound proxy ${proxy.host} refused CONNECT (${res.statusCode})`));
      } else resolve(socket);
    });
    req.on('error', (err) => reject(new Error(`outbound proxy ${proxy.host}: ${err.message}`)));
    req.end();
  });
}

/**
 * Send a request upstream.
 * @returns {Promise<{req: http.ClientRequest, res: http.IncomingMessage}>} once response headers arrive.
 */
export async function upstreamRequest({ url, method, headers, body, insecure = false, onRequest }) {
  const target = new URL(url);
  const isHttps = target.protocol === 'https:';
  const lib = isHttps ? https : http;
  const port = Number(target.port) || (isHttps ? 443 : 80);
  const options = {
    protocol: target.protocol,
    hostname: target.hostname,
    port,
    path: target.pathname + target.search,
    method,
    headers,
  };

  const proxy = proxyFor(target);
  if (proxy && isHttps) {
    const socket = await connectTunnel(proxy, target.hostname, port);
    options.createConnection = () =>
      tls.connect({ socket, servername: net.isIP(target.hostname) ? undefined : target.hostname, ...tlsOptions(insecure) });
  } else if (proxy) {
    options.hostname = proxy.hostname;
    options.port = proxy.port || 80;
    options.path = target.toString();
    options.agent = agentFor('http:', false);
  } else {
    options.agent = agentFor(target.protocol, insecure);
    if (isHttps && insecure) options.rejectUnauthorized = false;
  }

  return new Promise((resolve, reject) => {
    const req = lib.request(options);
    onRequest?.(req);
    req.on('response', (res) => resolve({ req, res }));
    req.on('upgrade', (res, socket, head) => resolve({ req, res, socket, head }));
    req.on('error', reject);
    if (body && body.length) req.write(body);
    req.end();
  });
}

/** Turn a low-level network error into a sentence a developer can act on. */
export function explainNetworkError(err, url) {
  const host = (() => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  })();
  const code = err?.code || '';
  if (/CERT|UNABLE_TO_VERIFY|SELF_SIGNED|ISSUER/i.test(code)) {
    return `TLS certificate for ${host} is not trusted by Node (${code}). Set NODE_EXTRA_CA_CERTS to your company root CA file, or run with --insecure-tls to skip verification.`;
  }
  if (code === 'ENOTFOUND') return `Cannot resolve ${host}. Check VPN or DNS.`;
  if (code === 'ECONNREFUSED') return `${host} refused the connection.`;
  if (code === 'ETIMEDOUT' || code === 'ECONNRESET') {
    return `Connection to ${host} failed (${code}). If this network needs an outbound proxy, set HTTPS_PROXY.`;
  }
  return `Request to ${host} failed: ${err?.message || err}`;
}
