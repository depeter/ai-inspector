// One capture in, one analysis out. `analyzeCapture` is pure, so analyses can
// be recomputed from the stored capture whenever the classifier improves.

import { analyzeRequest } from './request.mjs';
import { analyzeResponse } from './response.mjs';
import { hashText } from './tokens.mjs';
import { CATEGORIES } from './rules.mjs';

export const ANALYSIS_VERSION = 5;

function header(pairs, name) {
  const n = name.toLowerCase();
  const hit = (pairs || []).find(([k]) => k.toLowerCase() === n);
  return hit ? hit[1] : null;
}

function snippet(text, n) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

export function detectClient(headers) {
  const originator = header(headers, 'originator') || '';
  const ua = header(headers, 'user-agent') || '';
  const probe = `${originator} ${ua}`.toLowerCase();
  let client = 'Unknown client';
  if (/vscode|vs code|cursor|windsurf|jetbrains|intellij|ide/.test(probe)) client = 'IDE extension';
  else if (/desktop|codex[ _-]?app|electron|chatgpt/.test(probe)) client = 'Desktop app';
  else if (/codex[ _-]?exec/.test(probe)) client = 'CLI (exec)';
  else if (/codex[ _-]?(cli|tui)|codex/.test(probe)) client = 'CLI';
  else if (/ai-inspector/.test(probe)) client = 'Replay';
  return { client, originator: originator || null, userAgent: ua || null };
}

function tryJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * @param {object} record stored capture (see store.mjs)
 * @param {{rules?: any[]}} settings
 */
export function analyzeCapture(record, settings = {}) {
  const reqHeaders = record.request?.headers || [];
  const body = tryJson(record.request?.body);
  const request = analyzeRequest(body, { rules: settings.rules });
  const response = analyzeResponse({
    status: record.response?.status || 0,
    contentType: header(record.response?.headers, 'content-type') || '',
    text: record.response?.body || '',
  });

  const byCategory = Object.fromEntries(CATEGORIES.map((c) => [c.id, 0]));
  let total = 0;
  for (const s of request.segments) {
    byCategory[s.category] = (byCategory[s.category] || 0) + s.tokens;
    total += s.tokens;
  }
  const usage = response.usage;
  const scale = usage && usage.input > 0 && total > 0 ? usage.input / total : null;

  const users = request.segments.filter((s) => s.kind === 'user_message');
  const first = users[0];
  const last = users[users.length - 1];
  const who = detectClient(reqHeaders);

  let sessionKey =
    request.params.promptCacheKey ||
    header(reqHeaders, 'session_id') ||
    header(reqHeaders, 'session-id') ||
    header(reqHeaders, 'conversation_id') ||
    header(reqHeaders, 'x-session-id') ||
    null;
  if (!sessionKey && request.api !== 'other') {
    // No explicit id: requests that start with the same first user message belong together.
    const day = new Date(record.startedAt || Date.now()).toISOString().slice(0, 10);
    sessionKey = `anon-${hashText(`${day}|${request.model}|${first ? first.hash : ''}`)}`;
  }
  if (record.replayOf) sessionKey = `replay:${record.replayOf}`;

  const isModelCall = request.api !== 'other' && record.request?.method === 'POST';
  const error =
    record.error ||
    response.error ||
    (record.response?.status >= 400 ? `HTTP ${record.response.status}` : null) ||
    (record.aborted ? 'Client cancelled the request' : null);

  return {
    v: ANALYSIS_VERSION,
    id: record.id,
    kind: record.websocket ? 'websocket' : isModelCall ? 'model' : 'other',
    sessionKey,
    ...who,
    subagent: header(reqHeaders, 'x-openai-subagent'),
    title: first ? snippet(first.text, 140) : null,
    lastUser: last ? snippet(last.text, 140) : null,
    lastUserHash: last ? last.hash : null,
    request,
    response,
    est: { total, byCategory, scale },
    error,
  };
}

/** The small, text-free form kept in memory for session-level maths. */
export function compactAnalysis(a, record) {
  return {
    id: a.id,
    ts: record.startedAt,
    durationMs: record.durationMs || 0,
    model: a.response.model || a.request.model,
    usage: a.response.usage,
    scale: a.est.scale,
    estTotal: a.est.total,
    lastUser: a.lastUser,
    lastUserHash: a.lastUserHash,
    outputCalls: a.response.output
      .filter((o) => o.type === 'tool_call')
      .map((o) => ({ name: o.name, callId: o.callId, text: o.text.slice(0, 20_000) })),
    segments: a.request.segments.map((s) => {
      const out = { i: s.i, category: s.category, kind: s.kind, label: s.label, tokens: s.tokens, hash: s.hash };
      if (s.meta.tool) out.tool = s.meta.tool;
      if (s.meta.server) out.server = s.meta.server;
      if (s.meta.callId) out.callId = s.meta.callId;
      if (s.meta.nested?.length) out.nested = s.meta.nested;
      if (s.meta.skill) out.skill = s.meta.skill;
      if (s.kind === 'tool_call' || s.kind === 'tool_output') out.probe = s.text.slice(0, 20_000);
      if (s.kind === 'skills_catalog' && s.children) {
        out.skills = s.children.filter((c) => c.meta.skill).map((c) => ({ name: c.meta.skill, file: c.meta.file, tokens: c.tokens }));
      }
      return out;
    }),
  };
}

/** Fields persisted in the index so lists render without opening capture files. */
export function summaryOf(a, record) {
  return {
    v: ANALYSIS_VERSION,
    id: record.id,
    ts: record.startedAt,
    kind: a.kind,
    replayOf: record.replayOf || null,
    note: record.note || null,
    route: record.route,
    method: record.request.method,
    path: record.request.path,
    status: record.response?.status || 0,
    error: a.error,
    aborted: Boolean(record.aborted),
    durationMs: record.durationMs || 0,
    ttfbMs: record.ttfbMs ?? null,
    reqBytes: record.request.bytes || 0,
    resBytes: record.response?.bytes || 0,
    sessionKey: a.sessionKey,
    client: a.client,
    originator: a.originator,
    subagent: a.subagent || null,
    model: a.response.model || a.request.model,
    api: a.request.api,
    effort: a.request.params.effort,
    usage: a.response.usage,
    est: { total: a.est.total, scale: a.est.scale, byCategory: a.est.byCategory, segments: a.request.segments.length },
    title: a.title,
    lastUser: a.lastUser,
    outputPreview: snippet(a.response.output.find((o) => o.type === 'message')?.text || '', 160),
    toolCalls: a.response.output.filter((o) => o.type === 'tool_call').map((o) => o.name),
  };
}
