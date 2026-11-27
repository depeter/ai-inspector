// Read what came back: usage numbers, the model's output items, and errors,
// from either a streamed (SSE) or a plain JSON response.

export function parseSse(text) {
  const events = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    let event = null;
    const data = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (!data.length) continue;
    const raw = data.join('\n');
    if (raw === '[DONE]') continue;
    let json = null;
    try {
      json = JSON.parse(raw);
    } catch {
      /* keep raw */
    }
    events.push({ event: event || json?.type || null, data: json, raw: json ? undefined : raw });
  }
  return events;
}

export function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const input = u.input_tokens ?? u.prompt_tokens;
  const output = u.output_tokens ?? u.completion_tokens;
  if (input == null && output == null) return null;
  // Gateways differ in where they put this; absent is not the same as zero.
  const cached = u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.cached_input_tokens ??
    u.cache_read_input_tokens ?? u.cached_tokens ?? u.prompt_cache_hit_tokens ?? null;
  const reasoning = u.output_tokens_details?.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_output_tokens ?? 0;
  return {
    input: input ?? 0,
    cached: cached ?? 0,
    cachedReported: cached != null,
    output: output ?? 0,
    reasoning: reasoning ?? 0,
    total: u.total_tokens ?? (input ?? 0) + (output ?? 0),
  };
}

function summarizeOutputItem(item) {
  if (!item || typeof item !== 'object') return null;
  const type = item.type || 'unknown';
  if (type === 'message') {
    const text = (item.content || []).map((c) => c?.text ?? c?.refusal ?? '').join('');
    return { type: 'message', text };
  }
  if (type === 'reasoning') {
    const text = (item.summary || []).map((s) => s?.text || '').filter(Boolean).join('\n');
    return { type: 'reasoning', text, encryptedChars: (item.encrypted_content || '').length };
  }
  if (/_call$/.test(type)) {
    const raw = item.arguments ?? item.input ?? item.action ?? item.query ?? '';
    return {
      type: 'tool_call',
      name: item.name || type.replace(/_call$/, ''),
      callId: item.call_id || null,
      text: typeof raw === 'string' ? raw : JSON.stringify(raw),
    };
  }
  return { type, text: JSON.stringify(item) };
}

function fromChatChunks(events) {
  let text = '';
  let usage = null;
  let model = null;
  let id = null;
  const calls = new Map();
  for (const { data } of events) {
    if (!data) continue;
    model = data.model || model;
    id = data.id || id;
    if (data.usage) usage = normalizeUsage(data.usage);
    for (const choice of data.choices || []) {
      const d = choice.delta || {};
      if (typeof d.content === 'string') text += d.content;
      for (const c of d.tool_calls || []) {
        const cur = calls.get(c.index) || { type: 'tool_call', name: '', callId: null, text: '' };
        if (c.id) cur.callId = c.id;
        if (c.function?.name) cur.name += c.function.name;
        if (c.function?.arguments) cur.text += c.function.arguments;
        calls.set(c.index, cur);
      }
    }
  }
  const output = [];
  if (text) output.push({ type: 'message', text });
  output.push(...calls.values());
  return { usage, model, responseId: id, output };
}

/**
 * @param {{status:number, contentType:string, text:string}} res
 */
export function analyzeResponse(res) {
  const out = {
    streamed: false,
    usage: null,
    model: null,
    responseId: null,
    state: null,
    error: null,
    output: [],
    eventCount: 0,
    eventTypes: {},
    serviceTier: null,
  };
  const text = res.text || '';
  const looksSse = /text\/event-stream/i.test(res.contentType || '') || /^(event|data):/m.test(text.slice(0, 200));

  if (looksSse) {
    out.streamed = true;
    const events = parseSse(text);
    out.eventCount = events.length;
    for (const e of events) out.eventTypes[e.event || 'message'] = (out.eventTypes[e.event || 'message'] || 0) + 1;

    const isChat = events.some((e) => e.data?.object === 'chat.completion.chunk' || Array.isArray(e.data?.choices));
    if (isChat) return Object.assign(out, fromChatChunks(events), { state: 'completed' });

    const doneItems = [];
    let final = null;
    for (const e of events) {
      const d = e.data;
      if (!d) continue;
      const type = d.type || e.event;
      if (type === 'response.output_item.done' && d.item) doneItems.push(d.item);
      if (/^response\.(completed|incomplete|failed|done)$/.test(type) && d.response) final = d.response;
      if (type === 'response.created' && d.response) {
        out.responseId = d.response.id || out.responseId;
        out.model = d.response.model || out.model;
      }
      if (type === 'error' || d.error) out.error = d.error?.message || d.message || JSON.stringify(d.error || d);
    }
    if (final) {
      out.usage = normalizeUsage(final.usage);
      out.model = final.model || out.model;
      out.responseId = final.id || out.responseId;
      out.state = final.status || 'completed';
      out.serviceTier = final.service_tier || null;
      if (final.error) out.error = final.error.message || JSON.stringify(final.error);
      if (final.incomplete_details?.reason) out.error = out.error || `incomplete: ${final.incomplete_details.reason}`;
    } else out.state = events.length ? 'interrupted' : 'empty';
    const items = final && Array.isArray(final.output) && final.output.length ? final.output : doneItems;
    out.output = items.map(summarizeOutputItem).filter(Boolean);
    return out;
  }

  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  if (!json) {
    if (res.status >= 400) out.error = text.slice(0, 500) || `HTTP ${res.status}`;
    return out;
  }
  if (json.error) {
    out.error = typeof json.error === 'string' ? json.error : json.error.message || JSON.stringify(json.error);
  }
  out.usage = normalizeUsage(json.usage);
  out.model = json.model || null;
  out.responseId = json.id || null;
  out.state = json.status || (json.error ? 'failed' : 'completed');
  if (Array.isArray(json.output)) out.output = json.output.map(summarizeOutputItem).filter(Boolean);
  else if (Array.isArray(json.choices)) {
    for (const c of json.choices) {
      const m = c.message || {};
      if (m.content) out.output.push({ type: 'message', text: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) });
      for (const tc of m.tool_calls || []) {
        out.output.push({ type: 'tool_call', name: tc.function?.name || 'tool', callId: tc.id || null, text: tc.function?.arguments || '' });
      }
    }
  }
  return out;
}
