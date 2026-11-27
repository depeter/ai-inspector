// Prompt caching only pays for the part of a request that is byte-identical to
// the start of an earlier one. This compares each request with the ones before
// it in the same session, finds where the shared prefix ends, and checks that
// against the cached-token count the gateway actually reported.

export function sharedPrefix(prev, cur) {
  const n = Math.min(prev.length, cur.length);
  let i = 0;
  while (i < n && prev[i].hash === cur[i].hash) i++;
  return i;
}

function sumTokens(segments, from, to) {
  let t = 0;
  for (let i = from; i < to; i++) t += segments[i].tokens;
  return t;
}

function brief(seg) {
  return seg ? { i: seg.i, label: seg.label, category: seg.category, kind: seg.kind } : null;
}

function divergenceReason(prevSeg, curSeg, prev, cur) {
  const compactedNow = cur.segments.some((s) => s.kind === 'compaction_summary') && !prev.segments.some((s) => s.kind === 'compaction_summary');
  if (compactedNow) return 'The conversation was compacted, which rewrites the history.';
  if (!curSeg) return 'This request is shorter than the previous one: history was dropped or rewritten.';
  if (prevSeg && prevSeg.kind === curSeg.kind && prevSeg.label === curSeg.label) {
    return `“${curSeg.label}” changed since the previous request.`;
  }
  if (prevSeg && prevSeg.category === 'tools' && curSeg.category === 'tools') {
    const names = (a) => a.segments.filter((s) => s.category === 'tools').map((s) => s.label);
    const before = names(prev);
    const now = names(cur);
    const added = now.filter((n) => !before.includes(n));
    const removed = before.filter((n) => !now.includes(n));
    const list = (xs) => `${xs.slice(0, 4).join(', ')}${xs.length > 4 ? ` and ${xs.length - 4} more` : ''}`;
    if (!added.length && !removed.length) {
      return `The tool list changed: the same ${now.length} tools were sent in a different order (“${prevSeg.label}” was at this position, now “${curSeg.label}” is). This usually means MCP servers connected in a different order.`;
    }
    const parts = [];
    if (added.length) parts.push(`added ${list(added)}`);
    if (removed.length) parts.push(`removed ${list(removed)}`);
    return `The tool list changed: ${parts.join('; ')}.`;
  }
  if (prevSeg && prevSeg.category === 'tools') return 'The tool list changed: a tool definition was removed or the list got shorter.';
  if (curSeg.category === 'tools') return `A tool definition (“${curSeg.label}”) was inserted here.`;
  if (prevSeg) return `“${prevSeg.label}” was replaced by “${curSeg.label}” at this position.`;
  return 'New content was appended.';
}

const MIN_CACHEABLE = 1024;

/**
 * @param cur compact analysis of this request
 * @param earlier compact analyses of earlier requests in the session, oldest first
 * @param fallbackScale used when this request has no reported usage
 */
export function cacheRecord(cur, earlier, fallbackScale = 1) {
  const rec = compare(cur, earlier, fallbackScale);
  if (cur.usage && cur.usage.cachedReported === false) {
    // The usage block has no cached-token field at all: a hit cannot be told from a miss.
    rec.verdict = 'unreported';
    rec.cached = null;
    rec.hitRate = null;
    rec.missed = 0;
    rec.note = `The gateway's usage report has no cached-token field, so a cache hit cannot be told from a miss here.${rec.relation === 'diverged' && rec.reason ? ` Separately, the prompt prefix changed: ${rec.reason}` : ''}`;
  }
  return rec;
}

function compare(cur, earlier, fallbackScale) {
  const scale = cur.scale || fallbackScale || 1;
  const usage = cur.usage;
  const rec = {
    prevId: null,
    relation: 'first',
    sharedSegments: 0,
    sharedTokens: 0,
    lostTokens: 0,
    divergeAt: null,
    reason: null,
    cached: usage ? usage.cached : null,
    input: usage ? usage.input : null,
    hitRate: usage && usage.input > 0 ? usage.cached / usage.input : null,
    missed: 0,
    idleMs: null,
    verdict: 'unknown',
    note: '',
  };

  // Compare with the recent request that shares the longest prefix. Looking back
  // a few requests keeps side calls (titles, sub-agents) from confusing the chain.
  let best = null;
  let bestTokens = -1;
  const candidates = earlier.slice(-8).filter((p) => !cur.model || !p.model || p.model === cur.model);
  for (let k = candidates.length - 1; k >= 0; k--) {
    const p = candidates[k];
    const n = sharedPrefix(p.segments, cur.segments);
    const t = sumTokens(cur.segments, 0, n);
    if (t > bestTokens) {
      best = { p, n };
      bestTokens = t;
    }
  }

  if (!best || best.n === 0) {
    rec.verdict = usage ? 'first' : 'unknown';
    rec.note = !usage
      ? 'No usage was reported for this request.'
      : usage.cached > 0
        ? `First request of its kind in this session, yet ${usage.cached.toLocaleString('en-US')} tokens were already cached, most likely the fixed prefix from an earlier session.`
        : 'First request of its kind in this session, so nothing could be served from cache.';
    if (best && best.n === 0 && earlier.length) {
      rec.relation = 'diverged';
      rec.prevId = best.p.id;
      rec.divergeAt = { index: 0, prev: brief(best.p.segments[0]), cur: brief(cur.segments[0]) };
      rec.reason = divergenceReason(best.p.segments[0], cur.segments[0], best.p, cur);
      rec.lostTokens = Math.round(best.p.estTotal * scale);
      if (usage) {
        rec.verdict = 'break';
        rec.note = `Nothing in common with the previous request from the very first chunk. ${rec.reason}`;
      }
    }
    return rec;
  }

  const { p, n } = best;
  rec.prevId = p.id;
  rec.sharedSegments = n;
  rec.sharedTokens = Math.round(bestTokens * scale);
  rec.idleMs = Math.max(0, cur.ts - (p.ts + (p.durationMs || 0)));
  const prevTotal = Math.round(p.estTotal * scale);

  if (n < p.segments.length) {
    rec.relation = 'diverged';
    rec.lostTokens = Math.round(sumTokens(p.segments, n, p.segments.length) * scale);
    rec.divergeAt = { index: n, prev: brief(p.segments[n]), cur: brief(cur.segments[n]) };
    rec.reason = divergenceReason(p.segments[n], cur.segments[n], p, cur);
  } else rec.relation = 'extends';

  if (!usage) {
    rec.note = 'No usage was reported for this request.';
    return rec;
  }

  rec.missed = Math.max(0, rec.sharedTokens - usage.cached);
  const significantBreak = rec.relation === 'diverged' && rec.lostTokens > Math.max(MIN_CACHEABLE, prevTotal * 0.05);
  const idleMin = Math.round(rec.idleMs / 60000);
  const fmt = (x) => x.toLocaleString('en-US');

  if (significantBreak) {
    rec.verdict = 'break';
    rec.note = `Prefix broke at chunk ${n + 1}. ${rec.reason} About ${fmt(rec.lostTokens)} previously sent tokens after that point could not be reused.`;
  } else if (rec.sharedTokens < MIN_CACHEABLE) {
    rec.verdict = 'ok';
    rec.note = 'The shared prefix is below the 1,024-token minimum for caching.';
  } else {
    const ratio = usage.cached / rec.sharedTokens;
    if (ratio >= 0.8) {
      rec.verdict = 'ok';
      rec.note = `Prefix reused as expected: ${fmt(usage.cached)} of about ${fmt(rec.sharedTokens)} reusable tokens came from cache.`;
    } else {
      rec.verdict = ratio >= 0.3 ? 'partial' : 'miss';
      const why = idleMin >= 5
        ? `The session sat idle for ${idleMin} min before this request, long enough for the cache entry to expire.`
        : 'The prefix was unchanged, so the gateway either routed to a backend without the cache entry or does not pass caching through.';
      rec.note = `Only ${fmt(usage.cached)} of about ${fmt(rec.sharedTokens)} reusable tokens came from cache. ${why}`;
    }
  }
  return rec;
}
