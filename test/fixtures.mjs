// Builds request bodies shaped like the ones Codex CLI 0.167 sends (Responses
// API: instructions, tools, tagged developer/user context, then history), and
// drives a scripted multi-turn session through a base URL.

const para = (topic, n) =>
  Array.from({ length: n }, (_, i) => `${topic} guideline ${i + 1}: prefer small, reviewable changes and explain the reasoning behind each decision before acting on it.`).join('\n');

export const BASE_INSTRUCTIONS = [
  'You are Codex, an agent based on GPT. You and the user share one workspace, and your job is to collaborate with them until their goal is handled.',
  '# Personality\n' + para('Tone', 12),
  '# Working with the user\n' + para('Collaboration', 25),
  '## Editing constraints\n' + para('Editing', 30),
  '## Validating your work\n' + para('Validation', 18),
  '# Final answer formatting\n' + para('Formatting', 22),
].join('\n\n');

const fn = (name, description, props = { query: { type: 'string', description: 'What to look for.' } }) => ({
  type: 'function', name, description, strict: false,
  parameters: { type: 'object', properties: props, required: Object.keys(props), additionalProperties: false },
});

const longDesc = (what) => `${what} ` + 'Use this when the task needs it and never guess identifiers; ask for them or look them up first. '.repeat(8);

export const BUILTIN_TOOLS = [
  fn('shell', longDesc('Runs a shell command and returns its output.'), { command: { type: 'array', items: { type: 'string' } }, workdir: { type: 'string' } }),
  { type: 'custom', name: 'apply_patch', description: longDesc('Edits files with a patch in the apply_patch envelope format.'), format: { type: 'grammar', syntax: 'lark', definition: 'start: begin_patch hunk+ end_patch' } },
  fn('update_plan', longDesc('Updates the task plan.'), { plan: { type: 'array', items: { type: 'object' } } }),
];

export const GITHUB_TOOLS = ['get_pull_request', 'list_pull_requests', 'create_issue', 'search_code', 'get_file_contents', 'add_comment']
  .map((t) => fn(`mcp__github__${t}`, longDesc(`GitHub: ${t.replace(/_/g, ' ')}.`)));
export const JIRA_TOOLS = ['search_issues', 'get_issue', 'create_issue', 'transition_issue', 'add_worklog']
  .map((t) => fn(`mcp__jira__${t}`, longDesc(`Jira: ${t.replace(/_/g, ' ')}.`)));

const SKILLS = [
  ['pdf-export', 'r0/pdf-export/SKILL.md'], ['release-notes', 'r0/release-notes/SKILL.md'], ['db-migration', 'r1/db-migration/SKILL.md'],
  ['incident-review', 'r1/incident-review/SKILL.md'], ['design-tokens', 'r1/design-tokens/SKILL.md'], ['load-test', 'r1/load-test/SKILL.md'],
];
export const SKILLS_BLOCK = [
  '<skills_instructions>', '## Skills',
  'A skill is a set of local instructions to follow that is stored in a `SKILL.md` file. Below is the list of skills that can be used.',
  '### Skill roots', '- `r0` = `C:\\Users\\dev\\.codex\\skills`', '- `r1` = `C:\\repo\\.codex\\skills`', '### Available skills',
  ...SKILLS.map(([name, file]) => `- ${name}: ${`Use when the user asks about ${name.replace('-', ' ')}; covers conventions, required checks, and the house style for this team. `.repeat(4)}(file: ${file})`),
  '</skills_instructions>',
].join('\n');

export const AGENTS_MD = [
  '# AGENTS.md instructions for C:\\repo', '', '<INSTRUCTIONS>',
  '# Repository rules\n' + para('Repository', 10),
  '## Testing\n' + para('Testing', 14),
  '## Code style\n' + para('Style', 16),
  '## Security\n' + para('Security', 8),
  '</INSTRUCTIONS>',
].join('\n');

const text = (role, t) => ({ type: 'message', role, content: [{ type: 'input_text', text: t }] });

export function contextItems({ date = '2026-11-27' } = {}) {
  return [
    {
      type: 'message', role: 'developer', content: [
        { type: 'input_text', text: '<permissions instructions>\nFilesystem sandboxing defines which files can be read or written. `sandbox_mode` is `workspace-write`.\n</permissions instructions>' },
        { type: 'input_text', text: SKILLS_BLOCK },
        { type: 'input_text', text: '<collaboration_mode># Collaboration Mode: Default\n\nYou are now in Default mode.' + ' Ask before destructive actions.'.repeat(20) + '</collaboration_mode>' },
        { type: 'input_text', text: '<personality_spec>\nBe concise and direct. The user prefers British spelling, short answers, and no emojis.' + ' Mirror the user\'s level of formality.'.repeat(15) + '\n</personality_spec>' },
        { type: 'input_text', text: '<memories>\n- The team deploys on Thursdays.\n- CI runs on Windows runners; use PowerShell-compatible commands.' + '\n- Prefer pnpm over npm in this repository.'.repeat(12) + '\n</memories>' },
      ],
    },
    text('user', AGENTS_MD),
    text('user', `<environment_context>\n  <cwd>C:\\repo</cwd>\n  <shell>powershell</shell>\n  <current_date>${date}</current_date>\n</environment_context>`),
  ];
}

export function baseBody({ model = 'gpt-test', sessionId = 'sess-0001', tools, input }) {
  return {
    model,
    instructions: BASE_INSTRUCTIONS,
    input,
    tools: tools || [...BUILTIN_TOOLS, ...GITHUB_TOOLS, ...JIRA_TOOLS],
    tool_choice: 'auto',
    parallel_tool_calls: true,
    reasoning: { effort: 'medium', summary: 'auto' },
    store: false,
    stream: true,
    include: ['reasoning.encrypted_content'],
    prompt_cache_key: sessionId,
  };
}

export const user = (t) => text('user', t);
export const call = (name, args, id) => ({ type: 'function_call', name, arguments: JSON.stringify(args), call_id: id });
export const result = (id, output) => ({ type: 'function_call_output', call_id: id, output });
export const assistant = (t) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: t }] });
export const reasoning = (id) => ({ type: 'reasoning', id, summary: [{ type: 'summary_text', text: 'Looking at the handler first.' }], encrypted_content: 'gAAAA' + 'x'.repeat(1600) });

const FILE = 'export function handler(req, res) {\n' + '  // validate, load, transform, respond\n'.repeat(260) + '}\n';
const GREP = Array.from({ length: 180 }, (_, i) => `src/module${i % 12}/file${i}.ts:${10 + i}: export const value${i} = compute(${i});`).join('\n');

/**
 * The scripted session: 8 requests, with a tool-list reorder before request 5
 * (a prefix break) and the same file read twice (duplicate content).
 * Returns [{body, note}] for request n given the history so far.
 */
export function sessionScript({ sessionId = 'sess-0001', model = 'gpt-test' } = {}) {
  const ctx = contextItems();
  const tools = [...BUILTIN_TOOLS, ...GITHUB_TOOLS, ...JIRA_TOOLS];
  const reordered = [...BUILTIN_TOOLS, ...JIRA_TOOLS, ...GITHUB_TOOLS];
  const h = [...ctx, user('Why does the export endpoint time out for large reports? Find the cause and fix it.')];
  const steps = [];
  const push = (items, opts = {}) => {
    h.push(...items);
    steps.push({ body: baseBody({ model, sessionId, tools: opts.tools || tools, input: structuredClone(h) }), ...opts });
  };
  push([]);
  push([reasoning('rs_1'), call('shell', { command: ['rg', 'export', 'src'] }, 'call_1'), result('call_1', GREP)]);
  push([call('mcp__github__get_pull_request', { query: '482' }, 'call_2'), result('call_2', JSON.stringify({ number: 482, title: 'Streaming export', body: 'Switch to streaming. '.repeat(120) }))]);
  push([call('shell', { command: ['cat', 'src/export/handler.ts'] }, 'call_3'), result('call_3', FILE)]);
  push([assistant('The handler loads the whole report into memory before responding.'), user('Good. Apply the streaming fix and keep the public API unchanged.')], { tools: reordered, expect: 'break' });
  push([call('shell', { command: ['cat', 'src/export/handler.ts'] }, 'call_4'), result('call_4', FILE)], { tools: reordered });
  push([{ type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/export/handler.ts\n@@\n-  load()\n+  stream()\n*** End Patch', call_id: 'call_5' }, { type: 'custom_tool_call_output', call_id: 'call_5', output: 'Success. Updated the following files:\nM src/export/handler.ts' }], { tools: reordered, cached: 0, expect: 'miss' });
  push([assistant('Patched. The handler now streams rows.'), user('<skill>\n<name>release-notes</name>\n<path>C:\\Users\\dev\\.codex\\skills\\release-notes\\SKILL.md</path>\n' + 'Write notes in the house style. '.repeat(60) + '\n</skill>'), user('Write the release note for this change.')], { tools: reordered });
  return steps;
}

/** Response the mock gateway should give for request n of the scripted session. */
export function mockScript(steps) {
  return (_body, n) => {
    const step = steps[n - 1];
    return step && step.cached !== undefined ? { cached: step.cached } : null;
  };
}

export async function runSession(baseUrl, steps, { token = 'test-token', headers = {} } = {}) {
  const results = [];
  for (const step of steps) {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/responses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', authorization: `Bearer ${token}`, accept: 'text/event-stream',
        originator: 'codex_cli_rs', 'user-agent': 'codex_cli_rs/0.167.2 (Windows 11; x86_64)', session_id: step.body.prompt_cache_key, ...headers,
      },
      body: JSON.stringify(step.body),
    });
    results.push({ status: res.status, text: await res.text(), headers: res.headers });
  }
  return results;
}
