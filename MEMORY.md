# MEMORY.md — project self-documentation (restore context fast)

> Always in the system prompt, so only what every task needs: map, flow, key limits, invariants.
> Read on demand (`doc_outline` → `doc_section`): **`README.md`** (user guide, Russian) · **`INTERNALS.md`**
> (all constants, sandbox and pandoc details, full verify list) · **`ISSUE.md`** (open bugs/ideas) ·
> **`JOURNAL.md`** (history, newest first) · **`doc/`** (one detailed file per step: what, why, how verified).
> Before working on the code: check `ISSUE.md` § Open for this task or a related problem.
> After edits: `memory_update` — a line in `JOURNAL.md`, findings in `ISSUE.md`, this file only if the map,
> flow, key limits or invariants changed. Code goes back to the project via `sandbox_export`.

## 1. What this is

`ask` (Template/BaseModel) — the **LocAI** agent on **Node.js 22+** (ES modules, JSDoc + `tsc`, no build step):
OpenAI-compatible client (Strata / Ollama / vLLM / llama.cpp / OpenAI / OpenRouter), base agent with a tool loop,
read-only project tools, Docker sandbox (PHP + Node), pandoc, agent tests. One core `lib/` for the console
(`cli/locai.js`) and an Electron GUI (LocAI/StrataChat). Runtime dep: `socks-proxy-agent`; dev: `typescript`,
`@types/node`. Docker + Compose v2 only for sandboxes/pandoc. `Makefile` wraps `node cli/locai.js`.
Until 2026-12-04 the agent was PHP (history: `doc/step19…step28`).

## 2. File map → where to change X

| Path | Role / where to edit |
|---|---|
| `config.js` | settings schema (`SETTINGS`: type, default, help) + `loadConfig()`; values in `storage/config.json` |
| `cli/locai.js` | CLI: flags, subcommands, REPL, tool/sandbox/pandoc wiring, stats, exit/signal cleanup |
| `lib/agents/registry.js`, `cli/agents-command.js` | custom agents: `agents/*/agent.json` list / pick / load (`AgentContext`: io, createSession, onDelta, signal, root) / run; `agentOptions()` buttons; CLI `agents [NAME|N]` and REPL `/agents` |
| `gui/main/agents.js` | window runs of agents (Автоматизация): `AgentHost` per agent chat — turn(text) → agent `message()`; `io.ask/yes` ends the answer with buttons, agent waits for the next message |
| `agents/<name>/` | custom agents (`agents/README.md`); `mindmap/` — `scan.js` (facts without model), `prompts.js`, `index.js` → `OVERVIEW.md` in the chosen project |
| `cli/{tools,sandbox,pandoc,test}-command.js`, `cli/output.js` | subcommands; console output helpers |
| `lib/app/session.js` | `createSession()` — agent + memory + tools + pandoc + sandbox, shared by CLI and GUI (order = prompt text) |
| `gui/main/{main,chat,db}.js` | Electron window + IPC (ESM) / chat on the agent, agent steps → `steps` + `stats` (`chat:step`) / SQLite projects + folders + chats (`storage/db/agent-ask.db`, v4) |
| `gui/main/settings.js` | properties of project / folder / chat: prompt, prompts (parts), tools_off, model, reasoning, docker_profile, root — overrides only, copy at creation |
| `lib/agent/prompts.js` | list of replaceable system-prompt parts (key → built-in text) |
| `lib/app/profiles.js`, `gui/renderer/profiles.js` | profiles: `storage/profiles/<slug>/*.json` = merge patches over `storage/*.json` (+ `storage/prompts.json`); Персонализация → Профили page; `profile` in properties |
| `lib/tools/image-tools.js` | `read_image(id)` — re-show a chat image; `show_image(path)` — PNG/JPEG from sandbox or project into the answer (`![…](image:N)`); window only |
| `lib/agent/vision.js`, `gui/main/images.js` | image recognition request + marks `[Картинка #N …]` / checking and re-encoding user images (nativeImage → PNG) |
| `lib/tools/brief.js` | window line for a tool call: `describeCall` (`label`, `brief` template), `resultSummary` |
| `gui/preload/preload.cjs`, `gui/renderer/` | IPC bridge (CJS) / window UI from StrataChat (keep its look); `sidebar.js` — projects, folders, chats, menu, drag and drop; `settings.js` — properties page; `context.js` — context panel (`chat:context` maps) |
| `lib/llm/client.js` | HTTP to `/v1/chat/completions`: `chat()`/`stream()` (SSE), tool_calls stitching, SOCKS5, `{signal}` |
| `lib/llm/model-registry.js` | `storage/llm.json` + selected model (`config.json` `"model"`) + env → client config |
| `lib/agent/base-agent.js` | system prompt, history (`_push`/`_rollback`), tool loop `ask()`, context accounting, folding |
| `lib/agent/chat-agent.js` | sample agent: base prompt |
| `lib/agent/project-memory.js` | this file → system-prompt block (header/footer, truncation) |
| `lib/agent/{compactor,folder,archive}.js` | context saving: stub seen tool results; fold old turns / early steps of the turn into a summary; archive `#N` |
| `lib/tools/registry.js` / `runner.js` | `storage/tool.json` (validate, `HANDLERS`) / run a call: params, paths, no shell, limits |
| `lib/tools/{doc,memory,pandoc,sandbox}-tools.js` | handlers: `doc_outline/section`, `memory_update`, `pandoc_convert`, `sandbox_*` |
| `lib/sandbox/manager.js` / `exporter.js` | Docker sandboxes (compose, labels, exec) / sandbox → project (add/replace only) |
| `lib/support/{process,markdown,text}.js` | argv exec with timeout / `.md` sections / code-point string helpers |
| `lib/testing/test-runner.js` | agent tests on the model (`storage/tests.json`) |
| `storage/*.json`, `storage/pandoc.css` | settings, models, tools, sandbox profile, agent tests; pdf/html styles |
| `docker/php/Dockerfile` | sandbox + pandoc image (PHP, composer, sqlite, Node 22/npm, rg, pandoc) |
| `spec/*.test.js`, `spec/golden/` | code tests (`make check`), golden files pinning model-facing texts (`make golden`) |

## 3. Flow

```
cli/locai.js → loadConfig() → subcommand (config|llm|tools|sandbox|pandoc|test) or REPL;
gui/main/main.js → ChatService (one session per chat, history restored from SQLite):
  ModelRegistry → Client; createSession(): ProjectMemory.load(root)
  ChatAgent: setContext → setContextNotice → setCompaction → setFolding → useMemory → useTools(ToolRunner)
  ToolRunner(tool.json) + handlers: DocTools, MemoryTools, PandocTools (if image built), SandboxTools (unless --no-sandbox)
  ask(): loop { used > chat_fold_at → _shrink(): compact (not last keep_steps) → fold old turns → fold early steps;
                messages() = system(prompt + memory + tool hints) + [summary] + history
                → stream()/chat() → tool_calls ? ToolRunner.run() → history : answer }
  exit (any: /exit, error, Ctrl+C, SIGTERM; GUI will-quit): Session.shutdown() → SandboxTools.shutdown()
```

Errors: `ToolFailure` → text for the model; `LlmError`/`SandboxError` → STDERR, exit 1; other errors → stack.

## 4. Key limits (rest → INTERNALS.md)

- Context: `context_tokens` × `context_fill` (llm.json wins); below `chat_fold_at` (0.7 of the limit) nothing is
  removed; above it → down to 0.4: seen results > `compact_tool_chars` (2000) stubbed, then old turns, then early
  steps of the current turn folded (question + last `chat_keep_steps` 4 steps kept).
- `max_tool_steps` 0 = no step limit (only the context limit stops tools) · `context_notice`: the last tool
  result before each request gets `[контекст: занято N% …]` of the limit · tool output 8000 chars by default ·
  `read_file` ≤ 32 KiB. Reasoning level per model: `reasoning_effort` in `llm.json`, `--reasoning`, `/think`.
- `MEMORY.md` ≤ `memory_max_bytes` 32768 — keep it far below; details go to `INTERNALS.md`/`ISSUE.md`.
- Sandbox (PHP + composer + sqlite + Node 22/npm + rg): 2 containers, 1g, network `none` by default (`bridge` allowed), export ≤ 300 files / 10 MiB.
- Sandbox image also has pandoc + weasyprint and poppler-utils (`pdftocairo`/`pdftoppm`/`pdfinfo`): PDF → JPG/PNG
  goes through `sandbox_exec` + `show_image`, not `pandoc_convert` (its FORMATS/INPUT_EXT stay pdf|html ← md).

## 5. Invariants (do not break when editing)

1. System prompt (base prompt + memory block + tool hints) and the tool set are constant across requests and
   come first — otherwise KV-context reuse (REUSED) on Strata breaks. Memory edits apply next session.
2. `reasoning` is never put into history.
3. Tools: no shell (`spawn` argv), only `allowed_commands`, paths strictly inside the root, size/output
   limits, timeout. Any path from the model is normalized; `..`, `\`, NUL, absolute → rejected.
4. The model cannot delete project files (deletions = a list in the answer). Project code changes only via
   `sandbox_export`; direct writes only for `pandoc_convert` results and `memory_update` on `memory_edit_files`.
5. Tool errors are text for the model + hint "Other tools: …". After the steps/context limit tools are not
   offered; a `<tool_call>` anyway → `finishReason: tool_limit`.
6. History: every append via `BaseAgent._push()`; a failed question is rolled back completely; compaction never
   touches the system prompt, the last assistant message or `note` args; folding takes whole turns or whole steps
   (assistant tool_calls + results), so tool_call/result pairs are never split; the turn summary is a separate
   message after the system prompt, the steps summary is appended to the turn's question (roles alternate).
7. Session sandboxes are stopped on any exit; runtime state (`storage/sandboxes/`, `storage/test-results/`) is
   in `.gitignore`.

## 6. Verify edits

`make check` always (tsc + `spec/`; a changed model-facing text fails `spec/golden/` — intended → `make golden`,
review the diff). In a sandbox (network `bridge`): `npm ci && npm run check` with `timeout` 600. Live:
`node cli/locai.js test chat_basic`. Full list → `INTERNALS.md`.
