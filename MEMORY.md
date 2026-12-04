# MEMORY.md — project self-documentation (restore context fast)

> Always in the system prompt, so only what every task needs: map, flow, key limits, invariants.
> Read on demand (`doc_outline` → `doc_section`): **`README.md`** (user guide, Russian) · **`INTERNALS.md`**
> (all constants, sandbox and pandoc details, full verify list) · **`ISSUE.md`** (open bugs/ideas) ·
> **`JOURNAL.md`** (history, newest first) · **`doc/`** (one detailed file per step: what, why, how verified).
> Before working on the code: check `ISSUE.md` § Open for this task or a related problem.
> After edits: `memory_update` — a line in `JOURNAL.md`, findings in `ISSUE.md`, this file only if the map,
> flow, key limits or invariants changed. Code goes back to the project via `sandbox_export`.

## 1. What this is

`ask` (Template/BaseModel) — skeleton for **LocAI** PHP agents: OpenAI-compatible client (Strata / Ollama /
vLLM / llama.cpp / OpenAI / OpenRouter), base agent with a tool loop, read-only project tools, Docker sandbox.
Deps: **PHP 8.1+** + **`curl`**, no composer (own autoloader); `pcntl`/`posix` recommended. Docker + Compose v2
only for sandboxes/pandoc. Single entry point `bin/chat.php` (also CLI subcommands); `Makefile` wraps it.
**Porting to Node.js 22 in progress** (`lib/`, `cli/locai.js`, `spec/`; plan — `ISSUE.md` § Перенос на Node.js,
rules — `INTERNALS.md` § Node port). No new features in PHP meanwhile.

## 2. File map → where to change X

| Path | Role / where to edit |
|---|---|
| `config.php` | all defaults (timeouts, context, folding, memory, tools, pandoc); `bootstrap.php` — autoloader + config |
| `bin/chat.php` | CLI: flags, subcommands, REPL, tool/sandbox/pandoc wiring, stats |
| `src/Llm/Client.php` | HTTP to `/v1/chat/completions`: `chat()`/`stream()` (SSE), tool_calls stitching, proxy |
| `src/Llm/ModelRegistry.php` | `storage/llm.json` + selected model (`config.json`) + env → client config |
| `src/Agent/BaseAgent.php` | system prompt, history (`push`/`rollback`), tool loop `ask()`, context accounting, `fold()` |
| `src/Agent/ChatAgent.php` | sample agent: base prompt, CLI help text |
| `src/Agent/ProjectMemory.php` | this file → system-prompt block (`HEADER`/`FOOTER`, truncation) |
| `src/Agent/{ContextCompactor,ChatFolder,ChatArchive}.php` | context saving: stub seen tool results; fold old turns into a summary; archive `#N` |
| `src/Tools/ToolRegistry.php` / `ToolRunner.php` | `storage/tool.json` (validate, `HANDLERS`) / run a call: params, paths, no shell, limits |
| `src/Tools/{Doc,Memory,Pandoc,Sandbox}Tools.php` | handlers: `doc_outline/section`, `memory_update`, `pandoc_convert`, `sandbox_*` |
| `src/Sandbox/SandboxManager.php` / `ProjectExporter.php` | Docker sandboxes (compose, labels, exec) / sandbox → project (add/replace only) |
| `src/Support/{Process,Markdown}.php` | argv exec with timeout / `.md` sections |
| `src/Cli/*Command.php`, `src/Testing/TestRunner.php` | `llm`, `tools`, `sandbox`, `pandoc`, `test` subcommands |
| `storage/*.json`, `storage/pandoc.css` | models, selected model, tools, sandbox profile, agent tests; pdf/html styles |
| `docker/php/Dockerfile` | sandbox + pandoc image |
| `test/*.php` | offline tests (`make offline`), no model/Docker |

## 3. Flow

```
bin/chat.php → bootstrap → subcommand (sandbox|tools|llm|test|pandoc) or REPL:
  ModelRegistry → Llm\Client; ProjectMemory::load(root)
  ChatAgent: setContext → setCompaction → setFolding → useMemory → useTools(ToolRunner)
  ToolRunner(tool.json) + handlers: DocTools, MemoryTools, PandocTools (if image built), SandboxTools (unless --no-sandbox)
  ask(): loop { compact(history); used > chat_fold_at → fold();
                messages() = system(prompt + memory + tool hints) + [summary] + history
                → stream()/chat() → tool_calls ? ToolRunner::run() → history : answer }
  shutdown: SandboxTools::shutdown() (register_shutdown_function + signals)
```

Errors: `ToolFailure` → text for the model; `LlmException`/`SandboxException`/`RuntimeException` → STDERR, exit 1.

## 4. Key limits (rest → INTERNALS.md)

- Context: `context_tokens` × `context_fill` (llm.json wins); tool results > `compact_tool_chars` (2000) are
  stubbed after the model has seen them; old turns fold at 0.6 → 0.3 of the limit, last 2 turns kept.
- `max_tool_steps` 64 per question · tool output 8000 chars by default · `read_file` ≤ 32 KiB.
- `MEMORY.md` ≤ `memory_max_bytes` 32768 — keep it far below; details go to `INTERNALS.md`/`ISSUE.md`.
- Sandbox (PHP + composer + sqlite + Node 22/npm + rg): 2 containers, 1g, network `none` by default (`bridge` allowed), export ≤ 300 files / 10 MiB.

## 5. Invariants (do not break when editing)

1. System prompt (base prompt + memory block + tool hints) and the tool set are constant across requests and
   come first — otherwise KV-context reuse (REUSED) on Strata breaks. Memory edits apply next session.
2. `reasoning` is never put into history.
3. Tools: no shell (`proc_open` argv), only `allowed_commands`, paths strictly inside the root, size/output
   limits, timeout. Any path from the model is normalized; `..`, `\`, NUL, absolute → rejected.
4. The model cannot delete project files (deletions = a list in the answer). Project code changes only via
   `sandbox_export`; direct writes only for `pandoc_convert` results and `memory_update` on `memory_edit_files`.
5. Tool errors are text for the model + hint "Other tools: …". After the steps/context limit tools are not
   offered; a `<tool_call>` anyway → `finishReason: tool_limit`.
6. History: every append via `BaseAgent::push()`; a failed question is rolled back completely; compaction never
   touches the system prompt, the last assistant message or `note` args; folding takes whole turns only, so
   tool_call/result pairs are never split; the summary is a separate message after the system prompt.
7. Session sandboxes are stopped on any exit; runtime state (`storage/sandboxes/`, `storage/test-results/`) is
   in `.gitignore`.

## 6. Verify edits

`make lint && make offline` always; live: `php bin/chat.php test chat_basic`. Full list → `INTERNALS.md`.
