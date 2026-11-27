// A fake OpenAI-compatible gateway for tests and for trying the UI without a
// real model. It answers POST /v1/responses with a Responses-API event stream
// and invents plausible usage numbers, including prompt-cache behaviour: the
// longest prefix it has seen before for a prompt_cache_key counts as cached.
//
// Run standalone:  node test/mock-gateway.mjs [port]

import http from 'node:http';
import { fileURLToPath } from 'node:url';

function estimateTokens(text) {
  return Math.ceil(text.length / 4);
}

/** The prompt as an ordered list of strings, roughly as a model would read it. */
function promptPieces(body) {
  const pieces = [];
  if (body.instructions) pieces.push(body.instructions);
  for (const t of body.tools || []) pieces.push(JSON.stringify(t));
  for (const item of Array.isArray(body.input) ? body.input : [body.input]) pieces.push(JSON.stringify(item));
  return pieces;
}

export function createMockGateway({ requireToken = 'test-token', script = null } = {}) {
  const seen = new Map(); // prompt_cache_key -> pieces of the previous request
  const log = [];
  let counter = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      log.push({ method: req.method, url: req.url, headers: req.headers, body: raw });

      if (requireToken && req.headers.authorization !== `Bearer ${requireToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'Invalid personal token.', type: 'auth_error' } }));
      }
      if (req.method === 'GET' && /\/models$/.test(req.url.split('?')[0])) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-test', object: 'model' }] }));
      }
      if (req.method !== 'POST' || !/\/responses$/.test(req.url.split('?')[0])) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'Not found' } }));
      }

      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'Body is not JSON' } }));
      }
      if (body.model === 'fail-500') {
        res.writeHead(500, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'Upstream model unavailable', type: 'server_error' } }));
      }

      const pieces = promptPieces(body);
      const input = pieces.reduce((t, p) => t + estimateTokens(p), 0);
      const key = body.prompt_cache_key || 'none';
      const prev = seen.get(key) || [];
      let shared = 0;
      let cached = 0;
      while (shared < prev.length && shared < pieces.length && prev[shared] === pieces[shared]) {
        cached += estimateTokens(pieces[shared]);
        shared++;
      }
      if (cached < 1024) cached = 0;
      cached = Math.floor(cached / 128) * 128;
      seen.set(key, pieces);

      const n = ++counter;
      const step = script ? script(body, n) : null;
      const id = `resp_mock_${n}`;
      const output = step?.output || [
        { type: 'message', id: `msg_${n}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: `Mock answer ${n}.`, annotations: [] }] },
      ];
      const outText = JSON.stringify(output);
      const usage = {
        input_tokens: input,
        ...(body.model === 'gpt-nodetails' ? {} : { input_tokens_details: { cached_tokens: body.model === 'gpt-nocache' ? 0 : step?.cached ?? cached } }),
        output_tokens: estimateTokens(outText),
        output_tokens_details: { reasoning_tokens: step?.reasoning ?? 0 },
        total_tokens: input + estimateTokens(outText),
      };
      const response = { id, object: 'response', model: body.model, status: 'completed', output, usage };

      if (body.stream === false) {
        res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': `req_${n}` });
        return res.end(JSON.stringify(response));
      }

      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-request-id': `req_${n}`, 'x-ratelimit-remaining-tokens': '987654' });
      const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send('response.created', { response: { id, model: body.model, status: 'in_progress' } });
      const emit = () => {
        output.forEach((item, index) => {
          send('response.output_item.added', { output_index: index, item: { ...item, status: 'in_progress' } });
          if (item.type === 'message') send('response.output_text.delta', { output_index: index, delta: item.content[0].text });
          send('response.output_item.done', { output_index: index, item });
        });
        send('response.completed', { response });
        res.end();
      };
      // A tick between the first event and the rest, so streaming is observable.
      setTimeout(emit, step?.delayMs ?? 15);
    });
  });

  return {
    server,
    log,
    listen: (port = 0) => new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server.address().port))),
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const gw = createMockGateway({ requireToken: null });
  const port = await gw.listen(Number(process.argv[2]) || 9911);
  console.log(`Mock gateway listening on http://127.0.0.1:${port}/v1 (no token required)`);
}
