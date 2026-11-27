// Session-level view: how the prompt grows turn by turn, what the fixed
// overhead is, and the findings worth acting on (unused tools, unused skills,
// cache breaks, heavy tool results, duplicated content).

import { CATEGORIES, FIXED_CATEGORIES } from './rules.mjs';
import { cacheRecord } from './cache.mjs';
import { priceFor, costOf, inputCost, cacheSaving } from './cost.mjs';

function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

const ident = (name) => String(name).replace(/[^A-Za-z0-9_$]/g, '_');
const fmt = (n) => Math.round(n).toLocaleString('en-US');

/**
 * @param {string} key session key
 * @param {Array} items [{summary, compact}] oldest first
 * @param {object} settings
 */
export function buildSession(key, items, settings) {
  const prices = settings.prices || [];
  const scales = items.map((it) => it.compact.scale).filter(Boolean);
  const fallbackScale = median(scales) || 1;

  const requests = [];
  const earlier = [];
  const seenUser = new Set();
  const totals = { requests: 0, input: 0, cached: 0, output: 0, reasoning: 0, cost: 0, estInput: 0, errors: 0 };
  let priced = false;
  let placeholderPrices = false;

  // ---- per request ---------------------------------------------------------
  for (const { summary, compact } of items) {
    const scale = compact.scale || fallbackScale;
    const cal = (t) => Math.round(t * scale);
    const categories = Object.fromEntries(CATEGORIES.map((c) => [c.id, 0]));
    const bands = [];
    for (const s of compact.segments) {
      categories[s.category] += s.tokens;
      const last = bands[bands.length - 1];
      if (last && last.category === s.category) last.tokens += s.tokens;
      else bands.push({ category: s.category, tokens: s.tokens });
    }
    for (const b of bands) b.tokens = cal(b.tokens);
    for (const c of Object.keys(categories)) categories[c] = cal(categories[c]);

    const cache = cacheRecord(compact, earlier, fallbackScale);
    const prev = earlier.find((e) => e.id === cache.prevId);
    const price = priceFor(summary.model, prices);
    const cost = costOf(summary.usage, price);
    if (cost != null) {
      totals.cost += cost;
      priced = true;
      if (price.placeholder) placeholderPrices = true;
    }
    const fixedTokens = CATEGORIES.filter((c) => c.fixed).reduce((t, c) => t + categories[c.id], 0);
    const isNewTurn = compact.lastUserHash && !seenUser.has(compact.lastUserHash);
    if (compact.lastUserHash) seenUser.add(compact.lastUserHash);
    const compaction = Boolean(prev) && cache.relation === 'diverged' &&
      compact.segments.some((s) => s.kind === 'compaction_summary') && compact.estTotal < prev.estTotal * 0.8;

    requests.push({
      id: summary.id,
      n: requests.length + 1,
      ts: summary.ts,
      model: summary.model,
      effort: summary.effort,
      status: summary.status,
      error: summary.error,
      durationMs: summary.durationMs,
      ttfbMs: summary.ttfbMs,
      usage: summary.usage,
      cost,
      scale: compact.scale,
      input: summary.usage ? summary.usage.input : cal(compact.estTotal),
      inputIsEstimate: !summary.usage,
      fixedTokens,
      bands,
      categories,
      cache,
      turn: isNewTurn ? compact.lastUser : null,
      outputPreview: summary.outputPreview,
      toolCalls: summary.toolCalls,
      subagent: summary.subagent,
      compaction,
    });

    totals.requests++;
    if (summary.error) totals.errors++;
    if (summary.usage) {
      totals.input += summary.usage.input;
      totals.cached += summary.usage.cached;
      totals.output += summary.usage.output;
      totals.reasoning += summary.usage.reasoning;
    }
    totals.estInput += cal(compact.estTotal);
    earlier.push(compact);
  }
  // Did the gateway ever say how much was cached? If not, a hit rate would be fiction.
  totals.cacheReported = items.some((it) => it.summary.usage && it.summary.usage.cachedReported !== false);
  totals.hitRate = totals.cacheReported && totals.input > 0 ? totals.cached / totals.input : null;
  totals.cost = priced ? totals.cost : null;

  const last = items[items.length - 1];
  const lastScale = last ? last.compact.scale || fallbackScale : 1;
  const lastSegs = last ? last.compact.segments : [];
  const lastPrice = last ? priceFor(last.summary.model, prices) : null;

  // ---- fixed overhead --------------------------------------------------------
  const fixedMedian = median(requests.map((r) => r.fixedTokens)) || 0;
  const inputMedian = median(requests.map((r) => r.input)) || 0;
  const fixedByCategory = {};
  for (const c of CATEGORIES) if (c.fixed) fixedByCategory[c.id] = requests.length ? requests[requests.length - 1].categories[c.id] : 0;
  const fixed = {
    tokens: Math.round(fixedMedian),
    share: inputMedian > 0 ? fixedMedian / inputMedian : null,
    byCategory: fixedByCategory,
    cumulative: requests.reduce((t, r) => t + r.fixedTokens, 0),
  };

  // ---- which chunks cost the most over the whole session ---------------------
  const agg = new Map();
  items.forEach(({ summary, compact }, idx) => {
    const scale = compact.scale || fallbackScale;
    for (const s of compact.segments) {
      const k = FIXED_CATEGORIES.has(s.category) ? `${s.kind}|${s.label}` : s.hash;
      let a = agg.get(k);
      if (!a) agg.set(k, (a = { label: s.label, category: s.category, kind: s.kind, tokens: 0, requests: 0, cumulative: 0, first: idx + 1, id: summary.id, i: s.i }));
      a.tokens = Math.round(s.tokens * scale);
      a.requests++;
      a.cumulative += Math.round(s.tokens * scale);
      a.id = summary.id;
      a.i = s.i;
    }
  });
  const all = [...agg.values()];
  const topSegments = [...all].sort((a, b) => b.cumulative - a.cumulative).slice(0, 20);
  const toolOutputs = all
    .filter((a) => a.kind === 'tool_output')
    .sort((a, b) => b.cumulative - a.cumulative)
    .slice(0, 12);

  // ---- tools: defined versus actually called ---------------------------------
  const calls = new Map(); // callId -> {name, nested[]}
  let probe = '';
  const noteCall = (name, callId, nested, text) => {
    const id = callId || `anon-${calls.size}`;
    if (calls.has(id)) return;
    calls.set(id, { name, nested: nested || [] });
    if (probe.length < 4_000_000) probe += '\n' + (text || '');
  };
  for (const { compact } of items) {
    for (const s of compact.segments) {
      if (s.kind === 'tool_call') noteCall(s.tool, s.callId, s.nested, s.probe);
    }
    for (const c of compact.outputCalls || []) {
      const nested = [...String(c.text).matchAll(/\btools\.([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]);
      noteCall(c.name, c.callId, nested, c.text);
    }
  }
  const callCount = new Map();
  for (const c of calls.values()) {
    callCount.set(c.name, (callCount.get(c.name) || 0) + 1);
    for (const n of c.nested) callCount.set(n, (callCount.get(n) || 0) + 1);
  }
  const defined = lastSegs.filter((s) => s.category === 'tools');
  const toolRows = defined.map((s) => {
    const name = s.tool || s.label;
    let n = callCount.get(name) || callCount.get(ident(name)) || 0;
    // Code-mode and tool-search calls name the tool inside their source text.
    if (!n && name.length >= 4 && (probe.includes(name) || probe.includes(ident(name)))) n = 1;
    return { name, server: s.server || null, tokens: Math.round(s.tokens * lastScale), calls: n, i: s.i };
  });
  const unusedTools = toolRows.filter((t) => t.calls === 0).sort((a, b) => b.tokens - a.tokens);
  const serverMap = new Map();
  for (const t of toolRows) {
    const k = t.server || '(built-in)';
    const s = serverMap.get(k) || { server: k, tools: 0, tokens: 0, calls: 0, unused: 0 };
    s.tools++;
    s.tokens += t.tokens;
    s.calls += t.calls;
    if (!t.calls) s.unused++;
    serverMap.set(k, s);
  }
  const tools = {
    defined: toolRows.length,
    tokens: toolRows.reduce((t, r) => t + r.tokens, 0),
    totalCalls: calls.size,
    rows: [...toolRows].sort((a, b) => b.tokens - a.tokens),
    unused: unusedTools,
    unusedTokens: unusedTools.reduce((t, r) => t + r.tokens, 0),
    servers: [...serverMap.values()].sort((a, b) => b.tokens - a.tokens),
  };

  // ---- skills: listed versus loaded -------------------------------------------
  const catalog = [...lastSegs].reverse().find((s) => s.kind === 'skills_catalog' && s.skills);
  const loadedNames = new Set();
  let ioProbe = '';
  for (const { compact } of items) {
    for (const s of compact.segments) {
      if (s.kind === 'skill_body' && s.skill) loadedNames.add(s.skill);
      if (s.probe && ioProbe.length < 4_000_000) ioProbe += '\n' + s.probe;
    }
  }
  const skillRows = (catalog?.skills || []).map((sk) => {
    const tail = sk.file ? sk.file.replace(/^[^/\\]+[/\\]/, '') : null; // drop the root alias (r0/, r1/, ...)
    const loaded = loadedNames.has(sk.name) || loadedNames.has(sk.name.split(':').pop()) ||
      Boolean(tail && tail.includes('/') && ioProbe.includes(tail)) ||
      ioProbe.includes(`${sk.name.split(':').pop()}/SKILL.md`);
    return { name: sk.name, file: sk.file || null, tokens: Math.round(sk.tokens * lastScale), loaded };
  });
  const unusedSkills = skillRows.filter((s) => !s.loaded).sort((a, b) => b.tokens - a.tokens);
  const skills = {
    listed: skillRows.length,
    tokens: catalog ? Math.round(catalog.tokens * lastScale) : 0,
    rows: [...skillRows].sort((a, b) => b.tokens - a.tokens),
    unused: unusedSkills,
    unusedTokens: unusedSkills.reduce((t, r) => t + r.tokens, 0),
  };

  // ---- duplicated content inside the latest request ---------------------------
  const byHash = new Map();
  for (const s of lastSegs) {
    if (s.tokens * lastScale < 200) continue;
    const contentKey = s.kind === 'tool_output' ? `${s.tool}|${s.tokens}|${(s.probe || '').slice(0, 2000)}` : s.hash;
    const g = byHash.get(contentKey) || { label: s.label, category: s.category, tokens: Math.round(s.tokens * lastScale), count: 0, i: s.i };
    g.count++;
    byHash.set(contentKey, g);
  }
  const duplicates = [...byHash.values()].filter((g) => g.count > 1).sort((a, b) => b.tokens * b.count - a.tokens * a.count).slice(0, 10);

  // ---- cache events -----------------------------------------------------------
  const cacheEvents = requests
    .filter((r) => ['break', 'miss', 'partial'].includes(r.cache.verdict))
    .map((r) => ({
      n: r.n,
      id: r.id,
      verdict: r.cache.verdict,
      note: r.cache.note,
      tokens: r.cache.verdict === 'break' ? r.cache.lostTokens : r.cache.missed,
      saving: cacheSaving(r.cache.verdict === 'break' ? r.cache.lostTokens : r.cache.missed, priceFor(r.model, prices)),
    }));
  const missedTotal = cacheEvents.reduce((t, e) => t + e.tokens, 0);

  // ---- findings ----------------------------------------------------------------
  const findings = [];
  const n = requests.length;
  const perReq = (tokens) => {
    const c = inputCost(tokens, lastPrice);
    return c == null ? null : c;
  };
  if (n && fixed.tokens > 0) {
    findings.push({
      id: 'fixed-overhead',
      level: fixed.share != null && fixed.share > 0.5 ? 'high' : 'info',
      title: `Fixed overhead is about ${fmt(fixed.tokens)} tokens on every request`,
      detail: `${fixed.share != null ? Math.round(fixed.share * 100) + '% of the median request in this session. ' : ''}Across ${n} request${n === 1 ? '' : 's'} that prefix was sent ${fmt(fixed.cumulative)} tokens' worth. It is the same every time, so it is cheap when the cache hits and expensive when it does not.`,
      tokens: fixed.tokens,
      items: CATEGORIES.filter((c) => c.fixed && fixedByCategory[c.id] > 0)
        .map((c) => ({ label: c.label, tokens: fixedByCategory[c.id], category: c.id }))
        .sort((a, b) => b.tokens - a.tokens),
    });
  }
  if (tools.unused.length) {
    findings.push({
      id: 'unused-tools',
      level: tools.unusedTokens > 2000 ? 'high' : tools.unusedTokens > 500 ? 'medium' : 'info',
      title: `${tools.unused.length} of ${tools.defined} tool definitions were never called in this session`,
      detail: `They add about ${fmt(tools.unusedTokens)} tokens to every request. Tools from an MCP server that a project does not need can be disabled for that project.`,
      tokens: tools.unusedTokens,
      costPerRequest: perReq(tools.unusedTokens),
      items: tools.unused.slice(0, 15).map((t) => ({ label: t.name, tokens: t.tokens, note: t.server ? `MCP: ${t.server}` : 'built-in', category: 'tools' })),
      more: Math.max(0, tools.unused.length - 15),
    });
  }
  if (skills.unused.length) {
    findings.push({
      id: 'unused-skills',
      level: skills.unusedTokens > 1500 ? 'medium' : 'info',
      title: `${skills.unused.length} of ${skills.listed} listed skills were never loaded in this session`,
      detail: `Their catalog entries cost about ${fmt(skills.unusedTokens)} tokens on every request. Long descriptions are the usual cause; a one-line description is enough for the model to pick a skill.`,
      tokens: skills.unusedTokens,
      costPerRequest: perReq(skills.unusedTokens),
      items: skills.unused.slice(0, 15).map((s) => ({ label: s.name, tokens: s.tokens, note: s.file || '', category: 'skills' })),
      more: Math.max(0, skills.unused.length - 15),
    });
  }
  const stable = requests.filter((r) => r.cache.relation === 'extends' && r.cache.sharedTokens >= 1024);
  const savingTotal = cacheEvents.reduce((t, e) => t + (e.saving || 0), 0);
  if (totals.input > 0 && !totals.cacheReported) {
    findings.push({
      id: 'cache',
      level: 'medium',
      title: 'The gateway does not report cached tokens',
      detail: `Usage came back without a cached-token field on all ${n} request${n === 1 ? '' : 's'}, so cache hits cannot be measured from here. Caching may still be happening upstream. ${stable.length} of ${n} requests extended the previous prompt unchanged, so the prompts themselves are cacheable. Ask the gateway owners whether prompt caching is passed through and whether usage details are forwarded, or compare against your billing report.`,
      tokens: 0,
      items: [],
    });
  } else if (totals.input > 0 && totals.cached === 0 && stable.length >= 2) {
    const reusable = stable.reduce((t, r) => t + r.cache.sharedTokens, 0);
    findings.push({
      id: 'cache',
      level: 'high',
      title: `Nothing was served from cache in ${n} requests`,
      detail: `The gateway reported 0 cached tokens every time, although ${stable.length} of ${n} requests repeated the previous prompt unchanged and only added to it. That rules out your rules, skills and tools as the cause: about ${fmt(reusable)} input tokens were reusable and were billed in full${savingTotal > 0 ? `, roughly ${savingTotal < 1 ? savingTotal.toFixed(3) : savingTotal.toFixed(2)} ${settings.currency || 'USD'} more than cache hits would have cost at the prices in Settings` : ''}. The cause is on the gateway side: it is not caching, it spreads requests over backends that do not share a cache, it changes the start of the prompt before forwarding, or it reports zero regardless. To check, replay one request twice in a row without changes: if the second run is also 0 cached and no faster, caching is not reaching you.`,
      tokens: reusable,
      items: cacheEvents.filter((e) => e.verdict === 'break').slice(0, 8).map((e) => ({ label: `Request ${e.n}`, tokens: e.tokens, note: e.note, requestId: e.id })),
    });
  } else if (totals.input > 0) {
    const breaks = cacheEvents.filter((e) => e.verdict === 'break').length;
    const misses = cacheEvents.length - breaks;
    findings.push({
      id: 'cache',
      level: cacheEvents.length ? (missedTotal > totals.input * 0.15 ? 'high' : 'medium') : 'good',
      title: cacheEvents.length
        ? `Cache hit rate ${Math.round(totals.hitRate * 100)}%: ${breaks} prefix break${breaks === 1 ? '' : 's'} and ${misses} unexplained miss${misses === 1 ? '' : 'es'}`
        : `Cache hit rate ${Math.round(totals.hitRate * 100)}% with no prefix breaks`,
      detail: cacheEvents.length
        ? `About ${fmt(missedTotal)} input tokens were billed at the full rate that an unbroken prefix would have served from cache.`
        : 'Every request reused the prefix of the one before it.',
      tokens: missedTotal,
      items: cacheEvents.slice(0, 12).map((e) => ({ label: `Request ${e.n}`, tokens: e.tokens, note: e.note, requestId: e.id })),
      more: Math.max(0, cacheEvents.length - 12),
    });
  }
  const heavy = toolOutputs.filter((t) => t.tokens >= 1500);
  if (heavy.length) {
    findings.push({
      id: 'heavy-tool-results',
      level: heavy[0].cumulative > totals.estInput * 0.2 ? 'high' : 'medium',
      title: `${heavy.length} large tool result${heavy.length === 1 ? '' : 's'} stayed in context`,
      detail: 'A tool result is re-sent on every later request until compaction. The cumulative figure is its size times the number of requests that carried it.',
      tokens: heavy.reduce((t, h) => t + h.cumulative, 0),
      items: heavy.slice(0, 10).map((h) => ({
        label: h.label, tokens: h.tokens, note: `carried by ${h.requests} request${h.requests === 1 ? '' : 's'}, ${fmt(h.cumulative)} tokens cumulative`,
        category: 'tool_io', requestId: h.id, segment: h.i,
      })),
    });
  }
  if (duplicates.length) {
    findings.push({
      id: 'duplicates',
      level: 'medium',
      title: `${duplicates.length} chunk${duplicates.length === 1 ? ' appears' : 's appear'} more than once in the latest request`,
      detail: 'Identical content sent twice, for example the same file read again or an instruction file included from two places.',
      tokens: duplicates.reduce((t, d) => t + d.tokens * (d.count - 1), 0),
      items: duplicates.map((d) => ({ label: d.label, tokens: d.tokens, note: `${d.count} copies`, category: d.category, requestId: last.summary.id, segment: d.i })),
    });
  }
  const compactions = requests.filter((r) => r.compaction);
  if (compactions.length) {
    findings.push({
      id: 'compaction',
      level: 'info',
      title: `Context was compacted ${compactions.length} time${compactions.length === 1 ? '' : 's'}`,
      detail: 'Compaction shrinks the history but also resets the cached prefix for everything after the fixed overhead.',
      tokens: 0,
      items: compactions.map((r) => ({ label: `Request ${r.n}`, tokens: r.input, note: 'input after compaction', requestId: r.id })),
    });
  }

  // How far reported input is from what the captured request adds up to.
  const calibration = { median: scales.length ? median(scales) : null, min: scales.length ? Math.min(...scales) : null, max: scales.length ? Math.max(...scales) : null };
  if (calibration.median != null && (calibration.median > 1.4 || calibration.median < 0.7)) {
    const over = calibration.median > 1.4;
    findings.push({
      id: 'calibration',
      level: 'medium',
      title: over
        ? `The gateway reports ${Math.round((calibration.median - 1) * 100)}% more input than the captured requests add up to`
        : `The captured requests add up to more than the gateway reports (factor ${calibration.median.toFixed(2)})`,
      detail: over
        ? 'Requests are captured exactly as Codex sends them, so tokens beyond that come from somewhere else: content the gateway or provider adds before the model sees the prompt (a policy or system message, for example), or a part of the request this tool does not count well. Content added at the start of the prompt also changes what can be cached. Per-chunk figures are scaled up to match, so treat them as shares, not absolute sizes.'
        : 'The tokenizer estimate is higher than the reported input. The gateway may be reporting usage for a different model or tokenizer, or under-reporting. Per-chunk figures are scaled down to match, so treat them as shares, not absolute sizes.',
      tokens: 0,
      items: [],
    });
  }

  const first = items[0]?.summary;
  return {
    key,
    title: first?.title || items.find((it) => it.summary.title)?.summary.title || null,
    client: first?.client || null,
    originator: first?.originator || null,
    route: first?.route || null,
    models: [...new Set(items.map((it) => it.summary.model).filter(Boolean))],
    firstTs: first?.ts || null,
    lastTs: last?.summary.ts || null,
    totals,
    placeholderPrices,
    fixed,
    requests,
    findings,
    topSegments,
    tools,
    skills,
    toolOutputs,
    duplicates,
    cacheEvents,
    calibration,
  };
}

/** Cheap list-row aggregate computed from index summaries only. */
export function sessionRow(key, summaries, settings) {
  const t = { requests: 0, input: 0, cached: 0, output: 0, cost: 0, errors: 0 };
  let priced = false;
  for (const s of summaries) {
    t.requests++;
    if (s.error) t.errors++;
    if (!s.usage) continue;
    t.input += s.usage.input;
    t.cached += s.usage.cached;
    t.output += s.usage.output;
    const c = costOf(s.usage, priceFor(s.model, settings.prices));
    if (c != null) {
      t.cost += c;
      priced = true;
    }
  }
  const first = summaries[0];
  const last = summaries[summaries.length - 1];
  return {
    key,
    title: summaries.find((s) => s.title)?.title || null,
    client: first.client,
    route: first.route,
    models: [...new Set(summaries.map((s) => s.model).filter(Boolean))],
    firstTs: first.ts,
    lastTs: last.ts,
    requests: t.requests,
    errors: t.errors,
    input: t.input,
    cached: t.cached,
    output: t.output,
    hitRate: summaries.some((s) => s.usage && s.usage.cachedReported !== false) && t.input > 0 ? t.cached / t.input : null,
    cacheReported: summaries.some((s) => s.usage && s.usage.cachedReported !== false),
    cost: priced ? t.cost : null,
    peakInput: Math.max(0, ...summaries.map((s) => s.usage?.input || 0)),
  };
}
