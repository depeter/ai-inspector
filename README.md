# ai-inspector

See what your Codex client actually sends to the model gateway, at the HTTP level, and where the tokens go.

ai-inspector is a local reverse proxy with a web UI. Codex is pointed at `http://127.0.0.1:8787` instead of the gateway; the inspector forwards every request unchanged, records it, and breaks each prompt down by source: base instructions, tool definitions (built-in and MCP), skills and plugins, AGENTS.md rules, personalization and memories, harness context, conversation, and tool results.

It answers questions like:

- How many tokens does every request carry before the user has typed anything?
- Which MCP tools and skills are sent on every request but never used?
- Is prompt caching working, and when it breaks, which chunk changed?
- Which tool results bloat the context, and for how many requests?
- What would this request cost without that skill, tool, or rule? (edit and replay)

## Requirements

- Node.js 20 or newer (22.15+ recommended on Windows: it reads the Windows certificate store, which matters if the gateway uses a company CA).
- A Codex setup that reaches the gateway through a `[model_providers.<id>]` table with a `base_url` in `%USERPROFILE%\.codex\config.toml`.

## Quick start (Windows)

```powershell
git clone <this repo> ai-inspector
cd ai-inspector
npm install            # optional but recommended: installs the tokenizer

.\inspector.cmd start --on --open
```

`start --on` routes Codex through the inspector for as long as it runs and restores the Codex config when you press Ctrl+C. Restart Codex (CLI, IDE extension, desktop app) after switching so it re-reads its config, then use Codex as usual. Sessions appear in the UI as requests arrive.

`inspector.ps1` does the same from PowerShell if you prefer it; on Linux and macOS use `node bin/inspector.mjs`.

To leave the inspector running and switch Codex separately:

```powershell
.\inspector.cmd start        # terminal 1
.\inspector.cmd on           # terminal 2: route Codex through the inspector
.\inspector.cmd off          # restore the direct connection
.\inspector.cmd status
```

To look at the UI without Codex or a gateway, `npm run demo` plays a scripted session against a built-in mock gateway on throwaway folders.

## What `on` changes

One line per provider in the Codex config. The original stays right above it as a comment, and a copy of the file is kept as `config.toml.ai-inspector.bak`:

```toml
[model_providers.corp]
# ai-inspector:original base_url = "https://gateway.example.com/compatible/v1/"
base_url = "http://127.0.0.1:8787/p/corp/"
```

`off` puts the original line back. If the inspector is not running while Codex is routed through it, Codex requests fail with a connection error; run `inspector off` or `inspector start`.

If your company pushes a managed Codex config that overrides `config.toml`, the edit will not take effect; check with `inspector status` and the capture indicator in the UI.

## Commands

| Command | What it does |
| --- | --- |
| `start [--on] [--open] [--port n] [--insecure-tls]` | Run the proxy and UI |
| `on` / `off` | Route Codex through the inspector / restore |
| `status` | Show routing and whether the inspector is running |
| `report [--session id] [--out file]` | Markdown findings report (numbers and names, no prompt text) |
| `doctor` | Check the gateway is reachable (TLS, DNS, proxy) |
| `clear` | Delete all captures |

## Reading the UI

**Session view.** One row per request, drawn left to right in the order the prompt is assembled and coloured by source. The dark bar under a row shows how much of it the gateway served from cache. Below it: findings (fixed overhead, tools never called, skills never loaded, cache breaks, heavy tool results, duplicated content), tool cost by MCP server, and the largest chunks by cumulative tokens.

**Request view.**

- *What was sent*: every chunk with its size; long chunks split by heading, the skills catalog split per skill.
- *Cache*: whether the prefix was reused, and if not, the exact chunk and text that changed.
- *Response*: usage, output items, timing.
- *HTTP*: URL, headers (secrets masked), parameters, raw bodies.
- *Edit and replay*: untick chunks, edit text, change model or reasoning effort, then send the edited request and compare tokens and output with the original.

A replay is a real, billed request to your gateway. It does not touch your Codex session; tool calls in the reply are shown, not run.

## How the numbers are made

- **Totals, cached tokens, output and cost** come from the `usage` the gateway reports. They are exact as far as the gateway is.
- **Per-chunk sizes** are estimates. Each chunk is counted with OpenAI's `o200k_base` tokenizer (or a character heuristic if `npm install` was skipped), then all chunks in a request are scaled by one factor so they add up to the reported input tokens. The factor is shown on each request. Tool schemas are the least precise, because the model sees them in a different rendering than the JSON on the wire.
- **Encrypted reasoning and images** are sized roughly from their byte length and marked with `~`.
- **Cache analysis** compares chunks in request order with earlier requests in the same session to find the longest shared prefix, then checks that against the cached tokens the gateway reported.
- **Cost** uses the price table in Settings (per million tokens). The shipped row is a placeholder; enter your gateway's rates.

## Data and security

- The server listens on `127.0.0.1` only and refuses requests with a non-loopback `Host` header.
- `Authorization`, cookies and API-key headers are masked before anything is written to disk. The live token is held in memory only, so it can authenticate replays, and is gone when the inspector stops.
- Captures contain full prompts, source code and tool output. They are stored as gzipped JSON under `%USERPROFILE%\.ai-inspector\captures` (override with `AI_INSPECTOR_HOME`). Secrets that appear inside prompt text or tool output are not detected or masked. Delete captures from Settings or with `inspector clear`.

## Corporate networks

- **Company root CA**: on Node 22.15+ the Windows certificate store is trusted automatically. Otherwise set `NODE_EXTRA_CA_CERTS` to the CA file. `--insecure-tls` skips verification as a last resort.
- **Outbound proxy**: `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` are honoured.
- Run `inspector doctor` to see which of these is in the way.

## Team-specific prompt blocks

Chunks are attributed by the tag Codex wraps them in (`<skills_instructions>`, `<environment_context>`, ...) and by known headings such as `# AGENTS.md instructions for ...`. If you inject your own blocks, add rules under Settings so they are counted under the right source:

```json
[{ "match": "^<team_rules>", "category": "rules", "label": "Team rules" }]
```

Categories: `instructions`, `tools`, `skills`, `rules`, `personal`, `harness`, `conversation`, `tool_io`.

## Limits

- Only the Responses API is analysed in depth (it is the only wire protocol current Codex supports). Chat Completions bodies are attributed on a best-effort basis.
- WebSocket transport is passed through but not decoded. If you see such entries under *Other calls*, set `supports_websockets = false` for the provider.
- The inspector sees the provider `base_url` traffic only. Telemetry or other endpoints Codex calls directly are not captured.

## Development

```
npm test        # proxy, redaction, config switching, analysis, replay (uses a mock gateway)
npm run demo    # UI with a scripted session
```

Layout: `bin/inspector.mjs` (CLI), `src/server.mjs` (proxy, API, static UI), `src/store.mjs` (captures), `src/analyze/` (chunking, usage, cache, findings, report), `src/codex-config.mjs` (on/off), `ui/` (web UI, no build step), `test/` (mock gateway, fixtures, tests).
