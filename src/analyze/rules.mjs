// How a chunk of prompt text is attributed to a source. Codex wraps most of what
// it injects in a leading tag (<skills_instructions>, <environment_context>, ...),
// so classification is mostly a lookup on that tag. Teams can add their own rules
// in settings.json ("rules") and they are tried first.

export const CATEGORIES = [
  { id: 'instructions', label: 'Base instructions', fixed: true, hint: 'The Codex system prompt for the selected model.' },
  { id: 'tools', label: 'Tool definitions', fixed: true, hint: 'Schemas for built-in and MCP tools, sent on every request.' },
  { id: 'skills', label: 'Skills and plugins', fixed: true, hint: 'The skills catalog, plugin lists and any skill bodies loaded into context.' },
  { id: 'rules', label: 'Rules (AGENTS.md)', fixed: true, hint: 'Project and user instruction files.' },
  { id: 'personal', label: 'Personalization and memories', fixed: true, hint: 'Custom instructions, personality and memories.' },
  { id: 'harness', label: 'Harness context', fixed: true, hint: 'Environment, permissions and mode notes Codex injects.' },
  { id: 'conversation', label: 'Conversation', fixed: false, hint: 'User and assistant messages, reasoning and compaction summaries.' },
  { id: 'tool_io', label: 'Tool calls and results', fixed: false, hint: 'Calls the model made and the output that came back.' },
];

export const FIXED_CATEGORIES = new Set(CATEGORIES.filter((c) => c.fixed).map((c) => c.id));

const TAG = /^\s*<([A-Za-z][\w-]*(?: [a-z_]+)?)(?:\s[^>]*)?>/;

/** [pattern on the tag name, category, kind, label] — first match wins. */
const TAG_RULES = [
  [/^skills?_instructions$|^skills$|^available_skills$/, 'skills', 'skills_catalog', 'Skills catalog'],
  [/^skill$/, 'skills', 'skill_body', 'Loaded skill'],
  [/^recommended_plugins$/, 'skills', 'plugins', 'Recommended plugins'],
  [/plugin/, 'skills', 'plugins', 'Plugins'],
  [/^apps?(_instructions)?$|^connectors?/, 'skills', 'plugins', 'Apps and connectors'],
  [/^user_instructions$|^project_doc|agents_md|^instructions$|^rules?$/, 'rules', 'agents_md', 'AGENTS.md'],
  [/^personal|^custom_instructions|^user_preferences|^user_profile|^about_user/, 'personal', 'personalization', 'Personalization'],
  [/^memor/, 'personal', 'memories', 'Memories'],
  [/^environment_context$/, 'harness', 'environment', 'Environment context'],
  [/^permissions/, 'harness', 'permissions', 'Permissions'],
  [/^collaboration_mode$/, 'harness', 'mode', 'Collaboration mode'],
  [/^multi_agent/, 'harness', 'multi_agent', 'Multi-agent notes'],
];

const COMPACTION_PREFIX = /^Another language model started to solve this problem/;
const AGENTS_HEADING = /^#\s*AGENTS\.md instructions(?: for (.+))?$/m;

function snippet(text, n = 60) {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function prettyTag(tag) {
  const s = tag.replace(/[_-]+/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function compileUserRules(rules) {
  const out = [];
  for (const r of rules || []) {
    try {
      out.push({ ...r, re: new RegExp(r.match, r.flags || 'm') });
    } catch {
      /* ignore a broken pattern rather than fail every analysis */
    }
  }
  return out;
}

let compiledFor = null;
let compiled = [];

/**
 * Attribute one text chunk.
 * @param {string} role developer | system | user | assistant
 * @param {string} text
 * @param {Array<{match:string, flags?:string, role?:string, category:string, label:string}>} userRules
 */
export function classifyText(role, text, userRules) {
  if (userRules !== compiledFor) {
    compiledFor = userRules;
    compiled = compileUserRules(userRules);
  }
  for (const r of compiled) {
    if (r.role && r.role !== role) continue;
    if (r.re.test(text)) return { category: r.category, kind: 'custom_rule', label: r.label };
  }

  if (role === 'assistant') {
    return { category: 'conversation', kind: 'assistant_message', label: 'Assistant message' };
  }

  const agents = AGENTS_HEADING.exec(text.slice(0, 400));
  if (agents) {
    const where = agents[1] ? agents[1].trim() : '';
    return { category: 'rules', kind: 'agents_md', label: where ? `AGENTS.md (${where})` : 'AGENTS.md', meta: { path: where } };
  }

  const tag = TAG.exec(text);
  if (tag) {
    const name = tag[1].toLowerCase().replace(/ /g, '_');
    for (const [re, category, kind, label] of TAG_RULES) {
      if (!re.test(name)) continue;
      if (kind === 'skill_body') {
        const skill = /<name>\s*([^<]+?)\s*<\/name>/.exec(text);
        return { category, kind, label: skill ? `Loaded skill: ${skill[1]}` : label, meta: { skill: skill?.[1] } };
      }
      return { category, kind, label, meta: { tag: tag[1] } };
    }
    // Unknown tag: Codex-injected notes when it comes from the harness, otherwise user text.
    // (A user message that merely starts with markup such as <div> stays user text.)
    if (role !== 'user' || /^[a-z]+_[a-z0-9_]+$/.test(tag[1])) {
      return { category: 'harness', kind: 'harness_note', label: prettyTag(tag[1]), meta: { tag: tag[1] } };
    }
  }

  if (COMPACTION_PREFIX.test(text.trimStart())) {
    return { category: 'conversation', kind: 'compaction_summary', label: 'Compaction summary' };
  }

  if (role === 'developer' || role === 'system') {
    if (/^\s*You are (Codex|ChatGPT|a coding agent|an? )/i.test(text) && text.length > 2000) {
      return { category: 'instructions', kind: 'base_instructions', label: 'Base instructions' };
    }
    // Some injected blocks carry no tag and simply open with a heading.
    const heading = /^\s*#{1,3}\s+([^\n]{1,80})/.exec(text);
    if (heading) {
      const title = heading[1].trim();
      if (/^memor(y|ies)\b/i.test(title)) return { category: 'personal', kind: 'memories', label: 'Memory instructions' };
      if (/^skills?\b/i.test(title)) return { category: 'skills', kind: 'skills_catalog', label: 'Skills catalog' };
      if (/^(plugins?|apps?|connectors?)\b/i.test(title)) return { category: 'skills', kind: 'plugins', label: title };
      if (/^(personali[sz]ation|personality|custom instructions|about the user)\b/i.test(title)) return { category: 'personal', kind: 'personalization', label: title };
      return { category: 'harness', kind: 'developer_note', label: `Developer note: ${snippet(title, 50)}` };
    }
    return { category: 'harness', kind: 'developer_note', label: `Developer note: ${snippet(text, 40)}` };
  }

  return { category: 'conversation', kind: 'user_message', label: 'User message' };
}

/** Break a long chunk into named parts so the UI can show what inside it costs the most. */
export function splitChildren(kind, text) {
  if (kind === 'skills_catalog') return splitSkills(text);
  if (kind === 'plugins') return splitList(text);
  if (text.length < 1500) return null;
  return splitHeadings(text);
}

function splitSkills(text) {
  const lines = text.split('\n');
  const children = [];
  const rest = [];
  for (const line of lines) {
    const m = /^- ([^:\n]{1,120}?): (.*?)(?:\s*\(file: ([^)]+)\))?\s*$/.exec(line);
    if (m) children.push({ label: m[1].trim(), text: line, meta: { skill: m[1].trim(), file: m[3] } });
    else rest.push(line);
  }
  if (!children.length) return null;
  const preamble = rest.join('\n').trim();
  if (preamble) children.unshift({ label: 'Catalog preamble and skill roots', text: preamble, meta: { preamble: true } });
  return children;
}

function splitList(text) {
  const items = text.split('\n').filter((l) => /^- /.test(l));
  if (items.length < 2) return null;
  return items.map((line) => ({ label: snippet(line.slice(2), 60), text: line }));
}

function splitHeadings(text) {
  const lines = text.split('\n');
  const sections = [];
  let current = { label: '(before first heading)', lines: [] };
  let fenced = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const h = !fenced && /^(#{1,3})\s+(\S.*)$/.exec(line);
    if (h) {
      if (current.lines.join('').trim()) sections.push(current);
      current = { label: h[2].trim().slice(0, 80), lines: [line] };
    } else current.lines.push(line);
  }
  if (current.lines.join('').trim()) sections.push(current);
  if (sections.length < 2) return null;
  return sections.map((s) => ({ label: s.label, text: s.lines.join('\n') }));
}
