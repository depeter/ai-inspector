// Edit and replay: switch chunks off, rewrite text, change the model, then send
// the edited request to the gateway and compare tokens and output.

import { h, api, state, replace, num, pct, money, duration, notice, figures } from './core.js';

function comparison(d) {
  if (!d.replays.length) return null;
  const base = d.response.usage;
  const delta = (a, b) => {
    if (a == null || b == null) return '';
    const x = a - b;
    return x === 0 ? ' (same)' : ` (${x > 0 ? '+' : '−'}${num(Math.abs(x))})`;
  };
  const row = (label, s, isBase, href) => h('tr', null,
    h('td', null, href ? h('a', { href }, label) : label),
    h('td', { class: 'num' }, s.usage ? `${num(s.usage.input)}${isBase ? '' : delta(s.usage.input, base?.input)}` : '–'),
    h('td', { class: 'num' }, s.usage ? num(s.usage.cached) : '–'),
    h('td', { class: 'num' }, s.usage ? `${num(s.usage.output)}${isBase ? '' : delta(s.usage.output, base?.output)}` : '–'),
    h('td', { class: 'num' }, duration(s.durationMs)),
    h('td', null, s.error ? `Failed: ${s.error}` : s.toolCalls?.length ? `Calls ${s.toolCalls.join(', ')}` : s.outputPreview || ''));
  return h('section', null,
    h('h2', null, 'Replays of this request'),
    h('p', { class: 'lede' }, 'Differences are against the original. Open a replay to see exactly what was sent and what came back.'),
    h('div', { class: 'panel' }, h('table', { class: 'data padded' },
      h('thead', null, h('tr', null, h('th', null, 'Run'), h('th', { class: 'num' }, 'Input'), h('th', { class: 'num' }, 'Cached'), h('th', { class: 'num' }, 'Output'), h('th', { class: 'num' }, 'Time'), h('th', null, 'Result'))),
      h('tbody', null,
        row('Original', d.summary, true),
        d.replays.map((r, i) => row(r.note || `Replay ${i + 1}`, r, false, `#/r/${r.id}`))))));
}

export function replayPanel(d, rp, { rerender, navigate }) {
  const segs = d.request.segments;
  const root = h('div');
  const deltaEl = h('span', { class: 'delta' }, '');
  const statusEl = h('span', { class: 'quiet' }, '');
  const sendBtn = h('button', { class: 'btn primary' }, 'Send replay');
  let previewTimer = null;
  let previewSeq = 0;

  const payload = () => ({
    sourceId: d.summary.id,
    exclude: [...rp.exclude],
    edits: Object.fromEntries(rp.edits),
    overrides: { model: rp.model.trim() || undefined, effort: rp.effort || undefined },
    note: rp.note,
  });
  const changed = () => rp.exclude.size || rp.edits.size || rp.model.trim() || rp.effort;

  async function preview() {
    const seq = ++previewSeq;
    if (!changed()) {
      replace(deltaEl, 'No changes yet');
      return;
    }
    try {
      const p = await api('replay/preview', { method: 'POST', body: payload() });
      if (seq !== previewSeq) return;
      const diff = p.after.total - p.before.total;
      replace(deltaEl, `${num(p.before.total)} to ${num(p.after.total)} input tokens`,
        h('span', { class: 'quiet', style: { fontWeight: 400, marginLeft: '8px' } }, diff === 0 ? 'no change' : `${diff > 0 ? '+' : '−'}${num(Math.abs(diff))} (${pct(Math.abs(diff) / (p.before.total || 1))})`));
    } catch (err) {
      if (seq === previewSeq) replace(deltaEl, `Cannot preview: ${err.message}`);
    }
  }
  const schedulePreview = () => {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(preview, 250);
  };

  sendBtn.onclick = async () => {
    sendBtn.disabled = true;
    replace(statusEl, 'Waiting for the gateway…');
    try {
      const res = await api('replay', { method: 'POST', body: payload() });
      navigate(`#/r/${res.id}?tab=response`);
    } catch (err) {
      replace(statusEl, '');
      sendBtn.disabled = false;
      root.prepend(notice('error', `Replay was not sent: ${err.message}`));
    }
  };

  const callPartner = (s) => (s.meta.callId ? segs.filter((x) => x.meta.callId === s.meta.callId && x.ptr !== s.ptr) : []);
  const toggle = (s, on) => {
    for (const x of [s, ...callPartner(s)]) {
      if (on) rp.exclude.delete(x.ptr);
      else rp.exclude.add(x.ptr);
    }
    rerender();
  };

  const unusedNames = new Set(d.unusedTools || []);
  const unusedPtrs = segs.filter((s) => s.category === 'tools' && unusedNames.has(s.meta.tool)).map((s) => s.ptr);
  const groups = state.categories.map((c) => ({ c, list: segs.filter((s) => s.category === c.id) })).filter((g) => g.list.length);
  const list = groups.map((g) => {
    const on = g.list.filter((s) => !rp.exclude.has(s.ptr));
    const tokens = on.reduce((t, s) => t + s.cal, 0);
    const all = g.list.reduce((t, s) => t + s.cal, 0);
    const groupBox = h('input', { type: 'checkbox', checked: on.length === g.list.length, 'aria-label': `Include all ${g.c.label}`, onchange: (e) => {
      for (const s of g.list) {
        if (e.target.checked) rp.exclude.delete(s.ptr);
        else rp.exclude.add(s.ptr);
      }
      rerender();
    } });
    groupBox.indeterminate = on.length > 0 && on.length < g.list.length;
    return h('div', { class: 'rp-group' },
      h('label', { class: 'rp-group-head' }, groupBox, h('span', { class: 'sw', dataset: { cat: g.c.id } }), g.c.label,
        h('span', { class: 'tok' }, tokens === all ? `${num(all)} tokens` : `${num(tokens)} of ${num(all)} tokens`)),
      g.list.map((s) => {
        const included = !rp.exclude.has(s.ptr);
        const editable = s.kind !== 'reasoning' && s.kind !== 'image' && !s.meta.encryptedChars;
        const editing = rp.editing === s.ptr;
        const row = h('div', { class: included ? 'rp-row' : 'rp-row off' },
          h('input', { type: 'checkbox', checked: included, id: `rp-${s.i}`, onchange: (e) => toggle(s, e.target.checked) }),
          h('label', { class: 'label', for: `rp-${s.i}`, title: s.label }, s.label, rp.edits.has(s.ptr) ? h('span', { class: 'rp-edited' }, 'edited') : null),
          h('span', { class: 'tok' }, num(s.cal)),
          editable && included ? h('button', { class: 'btn plain', onclick: () => {
            rp.editing = editing ? null : s.ptr;
            rerender();
          } }, editing ? 'Close' : 'Edit') : h('span'));
        if (!editing) return row;
        const area = h('textarea', { rows: 12, value: rp.edits.get(s.ptr) ?? s.text, 'aria-label': `Text of ${s.label}`, oninput: (e) => {
          if (e.target.value === s.text) rp.edits.delete(s.ptr);
          else rp.edits.set(s.ptr, e.target.value);
          schedulePreview();
        } });
        return [row, h('div', { class: 'rp-edit' }, area,
          h('div', { class: 'quiet', style: { marginTop: '4px' } }, s.meta.json ? 'This chunk is JSON; keep it valid.' : `${num(s.chars)} characters in the original.`,
            rp.edits.has(s.ptr) ? h('button', { class: 'btn plain', onclick: () => {
              rp.edits.delete(s.ptr);
              rerender();
            } }, 'Discard edit') : null))];
      }));
  });

  replace(root,
    d.hasCredentials ? null : notice('warn', 'The inspector has no credentials in memory. Your token is never written to disk, so after a restart it needs to see one live Codex request before it can replay. Send any prompt from Codex, then come back.'),
    notice('info', 'A replay sends a real request to your gateway with your token and is billed like any other request. It never touches your Codex session or files: tool calls in the reply are shown, not run.'),
    h('div', { class: 'replay-bar', style: { marginTop: '12px' } },
      deltaEl,
      h('span', { class: 'grow' }),
      h('label', null, 'Model', h('input', { type: 'text', size: 16, placeholder: d.request.model || '', value: rp.model, oninput: (e) => {
        rp.model = e.target.value;
        schedulePreview();
      } })),
      h('label', null, 'Reasoning', h('select', { onchange: (e) => {
        rp.effort = e.target.value;
        schedulePreview();
      } }, ['', 'minimal', 'low', 'medium', 'high', 'xhigh'].map((v) => h('option', { value: v, selected: rp.effort === v }, v || `as sent${d.request.params.effort ? ` (${d.request.params.effort})` : ''}`)))),
      h('label', null, 'Label', h('input', { type: 'text', size: 18, placeholder: 'e.g. without Jira tools', value: rp.note, oninput: (e) => (rp.note = e.target.value) })),
      sendBtn, statusEl),
    unusedPtrs.length ? h('div', { style: { marginTop: '12px' } },
      h('button', { class: 'btn', onclick: () => {
        const allOff = unusedPtrs.every((p) => rp.exclude.has(p));
        for (const p of unusedPtrs) {
          if (allOff) rp.exclude.delete(p);
          else rp.exclude.add(p);
        }
        rerender();
      } }, unusedPtrs.every((p) => rp.exclude.has(p)) ? `Put back the ${unusedPtrs.length} tools never called in this session` : `Leave out the ${unusedPtrs.length} tools never called in this session`)) : null,
    h('section', null,
      h('h2', null, 'Choose what to send'),
      h('p', { class: 'lede' }, 'Untick a chunk to leave it out, or edit its text. Removing a tool call also removes its result, so the request stays valid. Sizes are the calibrated estimates from the original request.'),
      h('div', { class: 'panel' }, list)),
    comparison(d));
  preview();
  return root;
}

export { money, figures };
