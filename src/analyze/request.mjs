// Turn a request body into an ordered list of segments: one per chunk of prompt
// the model will read, in the order it is sent, each attributed to a source.
//
// Segment shape:
//   { i, ptr, category, kind, label, role, text, chars, tokens, hash, meta, children?, approx? }
// `ptr` is a JSON pointer into the request body, used by edit-and-replay.

import { classifyText, splitChildren } from './rules.mjs';
import { countTokens, hashText } from './tokens.mjs';

/** Top-level request fields that are either attributed elsewhere or never reach the model as prompt. */
const ACCOUNTED = new Set([
  'model', 'instructions', 'input', 'messages', 'tools', 'tool_choice', 'parallel_tool_calls', 'reasoning', 'reasoning_effort',
  'store', 'stream', 'stream_options', 'include', 'prompt_cache_key', 'prompt_cache_retention', 'text', 'response_format',
  'service_tier', 'max_output_tokens', 'max_tokens', 'max_completion_tokens', 'metadata', 'client_metadata', 'user',
  'safety_identifier', 'temperature', 'top_p', 'truncation', 'previous_response_id', 'background',
]);

const IMAGE_TOKENS = 1000; // unknown without decoding the image; flagged approx

function escapePtr(key) {
  return String(key).replace(/~/g, '~0').replace(/\//g, '~1');
}

function makeSegment(list, seg) {
  const text = seg.text ?? '';
  const hash = seg.hash || hashText(`${seg.kind}\u0000${text}`);
  const tokens = seg.tokens ?? countTokens(text, hash);
  const out = {
    i: list.length,
    ptr: seg.ptr,
    category: seg.category,
    kind: seg.kind,
    label: seg.label,
    role: seg.role || null,
    text,
    chars: text.length,
    tokens,
    hash,
    meta: seg.meta || {},
  };
  if (seg.approx) out.approx = true;
  const kids = seg.children === undefined ? splitChildren(seg.kind, text) : seg.children;
  if (kids && kids.length) {
    out.children = kids.map((k) => ({
      label: k.label,
      text: k.text,
      chars: k.text.length,
      tokens: countTokens(k.text),
      meta: k.meta || {},
    }));
  }
  list.push(out);
  return out;
}

function toolName(tool) {
  return tool?.name || tool?.function?.name || tool?.type || 'tool';
}

function mcpServer(name) {
  const m = /^mcp__(.+?)__/.exec(name);
  return m ? m[1] : null;
}

function addTools(list, tools, basePtr, namespace) {
  if (!Array.isArray(tools)) return;
  tools.forEach((tool, idx) => {
    const ptr = `${basePtr}/${idx}`;
    if (tool && tool.type === 'namespace' && Array.isArray(tool.tools)) {
      addTools(list, tool.tools, `${ptr}/tools`, tool.name || namespace);
      return;
    }
    const name = toolName(tool);
    const server = mcpServer(name) || (namespace && mcpServer(namespace + '__')) || null;
    makeSegment(list, {
      ptr,
      category: 'tools',
      kind: server ? 'tool_mcp' : 'tool_builtin',
      label: name,
      text: JSON.stringify(tool),
      meta: { tool: name, server, namespace: namespace || null, toolType: tool?.type || 'function', json: true },
      children: null,
    });
  });
}

function partsText(content) {
  if (typeof content === 'string') return { text: content, images: 0 };
  if (!Array.isArray(content)) return { text: content == null ? '' : JSON.stringify(content), images: 0 };
  let images = 0;
  const texts = [];
  for (const part of content) {
    if (typeof part === 'string') texts.push(part);
    else if (part && typeof part.text === 'string') texts.push(part.text);
    else if (part && /image/.test(part.type || '')) images++;
    else if (part) texts.push(JSON.stringify(part));
  }
  return { text: texts.join('\n'), images };
}

/** Names of nested tools invoked from inside a code-mode call, e.g. `tools.mcp__x__y(...)`. */
export function nestedToolNames(text) {
  const names = new Set();
  for (const m of String(text).matchAll(/\btools\.([A-Za-z_$][\w$]*)\s*\(/g)) names.add(m[1]);
  for (const m of String(text).matchAll(/\btools\[\s*["']([^"']+)["']\s*\]\s*\(/g)) names.add(m[1]);
  return [...names];
}

function addMessage(list, item, ptr, rules) {
  const role = item.role || 'user';
  const content = item.content;
  const parts = typeof content === 'string' ? [{ type: 'input_text', text: content }] : Array.isArray(content) ? content : [];
  const single = typeof content === 'string';
  parts.forEach((part, idx) => {
    const partPtr = single ? `${ptr}/content` : `${ptr}/content/${idx}`;
    if (part && typeof part.text === 'string') {
      const cls = classifyText(role, part.text, rules);
      makeSegment(list, { ptr: partPtr, role, text: part.text, ...cls, meta: { ...(cls.meta || {}), item: ptr } });
    } else if (part && /image/.test(part.type || '')) {
      makeSegment(list, {
        ptr: partPtr, role, category: 'conversation', kind: 'image', label: 'Image',
        text: '[image]', tokens: IMAGE_TOKENS, approx: true,
        hash: hashText(JSON.stringify(part)), meta: { item: ptr }, children: null,
      });
    } else if (part) {
      const text = JSON.stringify(part);
      makeSegment(list, {
        ptr: partPtr, role, category: 'conversation', kind: 'other', label: part.type || 'content part',
        text, meta: { item: ptr, json: true }, children: null,
      });
    }
  });
}

function addResponsesInput(list, input, rules) {
  if (typeof input === 'string') {
    makeSegment(list, { ptr: '/input', role: 'user', text: input, ...classifyText('user', input, rules) });
    return;
  }
  if (!Array.isArray(input)) return;
  const callNames = new Map();
  for (const item of input) {
    if (item && item.call_id && /_call$/.test(item.type || '')) callNames.set(item.call_id, item.name || item.type);
  }
  input.forEach((item, idx) => {
    const ptr = `/input/${idx}`;
    if (!item || typeof item !== 'object') return;
    const type = item.type || (item.role ? 'message' : 'unknown');

    if (type === 'message') return addMessage(list, item, ptr, rules);

    if (type === 'additional_tools' || (Array.isArray(item.tools) && !item.content)) {
      return addTools(list, item.tools, `${ptr}/tools`, null);
    }

    if (type === 'reasoning') {
      const summary = Array.isArray(item.summary) ? item.summary.map((s) => s?.text || '').filter(Boolean).join('\n') : '';
      const visible = Array.isArray(item.content) ? item.content.map((s) => s?.text || '').filter(Boolean).join('\n') : '';
      const enc = typeof item.encrypted_content === 'string' ? item.encrypted_content : '';
      const text = [summary, visible].filter(Boolean).join('\n');
      // Encrypted reasoning is billed as the original reasoning tokens. Its base64
      // length is the only signal available: ~0.75 bytes per char, ~4 bytes per token.
      const tokens = countTokens(text) + Math.ceil((enc.length * 0.75) / 4);
      return makeSegment(list, {
        ptr, category: 'conversation', kind: 'reasoning', label: 'Reasoning',
        text: text || (enc ? `[encrypted reasoning, ${enc.length} chars]` : '[reasoning]'),
        tokens, approx: Boolean(enc), hash: hashText(item.id || enc || text),
        meta: { encryptedChars: enc.length }, children: null,
      });
    }

    if (/compaction/.test(type)) {
      const enc = typeof item.encrypted_content === 'string' ? item.encrypted_content : '';
      const text = partsText(item.content || item.summary || '').text;
      return makeSegment(list, {
        ptr, category: 'conversation', kind: 'compaction_summary', label: 'Compaction summary',
        text: text || `[encrypted compaction, ${enc.length} chars]`,
        tokens: countTokens(text) + Math.ceil((enc.length * 0.75) / 4), approx: Boolean(enc),
        hash: hashText(item.id || enc || text), meta: { encryptedChars: enc.length }, children: null,
      });
    }

    if (/_output$/.test(type)) {
      const { text, images } = partsText(item.output ?? item.content ?? '');
      const name = callNames.get(item.call_id) || type.replace(/_output$/, '');
      return makeSegment(list, {
        ptr, category: 'tool_io', kind: 'tool_output', label: `${name} result`,
        text, tokens: countTokens(text) + images * IMAGE_TOKENS, approx: images > 0,
        hash: hashText(`out\u0000${item.call_id || ''}\u0000${text}`),
        meta: { tool: name, callId: item.call_id || null, images }, children: null,
      });
    }

    if (/_call$/.test(type)) {
      const name = item.name || type.replace(/_call$/, '');
      const raw = item.arguments ?? item.input ?? item.action ?? item.query ?? '';
      const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
      const nested = nestedToolNames(text);
      return makeSegment(list, {
        ptr, category: 'tool_io', kind: 'tool_call',
        label: nested.length ? `${name} call → ${nested.slice(0, 3).join(', ')}` : `${name} call`,
        text, hash: hashText(`call\u0000${item.call_id || ''}\u0000${text}`),
        meta: { tool: name, callId: item.call_id || null, nested }, children: null,
      });
    }

    const text = JSON.stringify(item);
    makeSegment(list, {
      ptr, category: 'conversation', kind: 'other', label: type, text, meta: { json: true }, children: null,
    });
  });
}

function addChatMessages(list, messages, rules) {
  const callNames = new Map();
  for (const m of messages) for (const c of m?.tool_calls || []) callNames.set(c.id, c.function?.name || 'tool');
  messages.forEach((m, idx) => {
    const ptr = `/messages/${idx}`;
    if (!m) return;
    if (m.role === 'tool') {
      const { text } = partsText(m.content);
      const name = callNames.get(m.tool_call_id) || 'tool';
      makeSegment(list, {
        ptr, category: 'tool_io', kind: 'tool_output', label: `${name} result`, text,
        hash: hashText(`out\u0000${m.tool_call_id || ''}\u0000${text}`),
        meta: { tool: name, callId: m.tool_call_id || null }, children: null,
      });
      return;
    }
    if (m.content != null && m.content !== '') addMessage(list, m, ptr, rules);
    (m.tool_calls || []).forEach((c, j) => {
      const name = c.function?.name || 'tool';
      const text = c.function?.arguments || '';
      makeSegment(list, {
        ptr: `${ptr}/tool_calls/${j}`, category: 'tool_io', kind: 'tool_call', label: `${name} call`, text,
        hash: hashText(`call\u0000${c.id || ''}\u0000${text}`),
        meta: { tool: name, callId: c.id || null, nested: [] }, children: null,
      });
    });
  });
}

/**
 * @param {any} body parsed request JSON (or null)
 * @param {{rules?: any[]}} opts
 */
export function analyzeRequest(body, opts = {}) {
  const rules = opts.rules || null;
  const segments = [];
  if (!body || typeof body !== 'object') return { api: 'other', model: null, params: {}, segments };

  const isChat = Array.isArray(body.messages);
  const isResponses = !isChat && (body.input !== undefined || body.instructions !== undefined);
  const api = isResponses ? 'responses' : isChat ? 'chat' : 'other';

  // `instructions` is normally a string, but the API also accepts a list of
  // items, and a gateway-specific client may send an object.
  const instr = body.instructions;
  const baseSeg = (ptr, text) => text && makeSegment(segments, {
    ptr, role: 'system', category: 'instructions', kind: 'base_instructions', label: 'Base instructions', text,
  });
  if (typeof instr === 'string') baseSeg('/instructions', instr);
  else if (Array.isArray(instr)) {
    instr.forEach((item, idx) => baseSeg(`/instructions/${idx}`, typeof item === 'string' ? item : partsText(item?.content ?? item?.text ?? item).text));
  } else if (instr && typeof instr === 'object') {
    baseSeg('/instructions', typeof instr.text === 'string' ? instr.text : JSON.stringify(instr));
  }
  addTools(segments, body.tools, '/tools', null);
  if (isResponses) addResponsesInput(segments, body.input, rules);
  if (isChat) addChatMessages(segments, body.messages, rules);

  const schema = body.text?.format?.schema || body.response_format?.json_schema?.schema;
  if (schema) {
    makeSegment(segments, {
      ptr: body.text?.format?.schema ? '/text/format/schema' : '/response_format/json_schema/schema',
      category: 'harness', kind: 'output_schema', label: 'Output schema',
      text: JSON.stringify(schema), meta: { json: true }, children: null,
    });
  }

  // Anything sizeable that was not attributed above is still shown, so no part
  // of the request can go uncounted without a trace.
  for (const [key, value] of Object.entries(body)) {
    if (ACCOUNTED.has(key) || value == null) continue;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (text.length < 400) continue;
    makeSegment(segments, {
      ptr: `/${escapePtr(key)}`, category: 'harness', kind: 'unattributed', label: `Request field “${key}”`,
      text, meta: { json: typeof value !== 'string', field: key }, children: null,
    });
  }

  const params = {
    stream: body.stream ?? null,
    effort: body.reasoning?.effort ?? body.reasoning_effort ?? null,
    summary: body.reasoning?.summary ?? null,
    verbosity: body.text?.verbosity ?? null,
    store: body.store ?? null,
    toolChoice: typeof body.tool_choice === 'string' ? body.tool_choice : body.tool_choice ? 'custom' : null,
    parallelToolCalls: body.parallel_tool_calls ?? null,
    promptCacheKey: body.prompt_cache_key ?? null,
    serviceTier: body.service_tier ?? null,
    maxOutputTokens: body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens ?? null,
    include: Array.isArray(body.include) ? body.include : null,
    previousResponseId: body.previous_response_id ?? null,
  };
  return { api, model: body.model ?? null, params, segments };
}

// ---------------------------------------------------------------------------
// Edit-and-replay support: apply removals and text edits addressed by pointer.

function parsePtr(ptr) {
  return ptr.split('/').slice(1).map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
}

function getParent(root, ptr) {
  const keys = parsePtr(ptr);
  let node = root;
  for (let i = 0; i < keys.length - 1; i++) {
    if (node == null) return null;
    node = node[keys[i]];
  }
  return node == null ? null : { parent: node, key: keys[keys.length - 1] };
}

/**
 * Return a copy of `body` with segments removed or rewritten.
 * @param {any} body
 * @param {{exclude?: string[], edits?: Record<string,string>, overrides?: Record<string, any>}} changes
 */
export function applyEdits(body, changes = {}) {
  const out = structuredClone(body);
  const REMOVED = Symbol('removed');

  for (const [ptr, text] of Object.entries(changes.edits || {})) {
    const loc = getParent(out, ptr);
    if (!loc) continue;
    const current = loc.parent[loc.key];
    if (typeof current === 'string') loc.parent[loc.key] = text;
    else if (current && typeof current === 'object' && typeof current.text === 'string') current.text = text;
    else if (current && typeof current === 'object') {
      // Tool definitions and other JSON chunks are edited as JSON text; tool
      // results are edited as plain text.
      if ('output' in current && !/^\s*[\[{]/.test(text)) current.output = text;
      else {
        try {
          loc.parent[loc.key] = JSON.parse(text);
        } catch {
          if ('output' in current) current.output = text;
          else if ('arguments' in current) current.arguments = text;
          else if ('input' in current) current.input = text;
        }
      }
    }
  }

  for (const ptr of changes.exclude || []) {
    const loc = getParent(out, ptr);
    if (!loc) continue;
    if (Array.isArray(loc.parent)) loc.parent[Number(loc.key)] = REMOVED;
    else delete loc.parent[loc.key];
  }

  // A message, namespace or tool group emptied by removals is removed as well.
  const prune = (node, depth) => {
    if (Array.isArray(node)) {
      const kept = [];
      for (const child of node) {
        if (child === REMOVED) continue;
        const pruned = prune(child, depth + 1);
        if (pruned !== REMOVED) kept.push(pruned);
      }
      return kept;
    }
    if (node && typeof node === 'object') {
      let emptied = false;
      for (const key of Object.keys(node)) {
        const before = node[key];
        const hadRemoval = Array.isArray(before) && before.includes(REMOVED);
        node[key] = prune(before, depth + 1);
        if (hadRemoval && node[key].length === 0 && (key === 'content' || key === 'tools')) emptied = true;
        if (Array.isArray(before) && before.length > 0 && node[key].length === 0 && key === 'tools') emptied = true;
      }
      if (emptied && depth > 0) return REMOVED;
    }
    return node;
  };
  const result = prune(out, 0);

  const o = changes.overrides || {};
  if (o.model) result.model = o.model;
  if (o.effort) result.reasoning = { ...(result.reasoning || {}), effort: o.effort };
  return result;
}

export { escapePtr };
