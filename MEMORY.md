# MEMORY.md — project self-documentation (restore context fast)

> Read this first after a long break: it gives the project map, key constants, security
> invariants and the improvement queue. Details live in `README.md`.
> Update at the end of every editing session (section 14, Journal).

## 1. What this is

`Template/BaseModel` — skeleton for **LocAI** PHP agents: a client for OpenAI-compatible APIs
(Strata / Ollama / vLLM / llama.cpp / OpenAI / OpenRouter), a base agent class with a tool loop,
project file-reading tools and a Docker sandbox.

Dependencies: **PHP 8.1+** and the **`curl`** extension only. No `composer.json`, custom autoloader.
`pcntl`/`posix` recommended (signals, sandbox shutdown) — works without them, but worse.
Docker + Docker Compose v2 is needed only for sandboxes and sandbox tests.

Single entry point: `bin/chat.php` (also the dispatcher for all CLI subcommands).
The help file is named **`README.md`** (not `readme.md`).

## 2. Quick start / verification

```bash
php bin/chat.php --models                 # models on the selected server
php bin/chat.php "question"               # single question, streamed
php bin/chat.php                          # REPL: /help, /reset, /exit
php bin/chat.php --root=/path "question"  # tools operate in /path
php bin/chat.php --no-tools / --no-sandbox / --no-think / --model=NAME
php bin/chat.php llm | llm use NAME
php bin/chat.php tools list|add|edit|remove|enable|disable
php bin/chat.php sandbox build|start|exec|put|export|list|stop|cleanup
php bin/chat.php test --list | test [NAME...]
```

Syntax check after edits (fast, no model):

```bash
for f in $(find src bin -name '*.php'); do php -l "$f" >/dev/null || echo "SYNTAX $f"; done
```

Also `php -l bootstrap.php config.php bin/chat.php`. Full checks (`test`) need a live model;
sandbox tests also need Docker.

## 3. File map

| Path | Role |
|---|---|
| `bootstrap.php` | autoloader `LocAI\*` → `src/<Namespace>/<Class>.php`; returns the array from `config.php`; checks PHP 8.1+ and curl |
| `config.php` | global settings (paths to `storage/*.json`, timeouts, context, `allowed_commands`) |
| `bin/chat.php` | CLI: `--flags` and subcommand parsing, stream/tool output, signals, stats |
| `src/Llm/Client.php` | curl client for `/v1/models`, `/v1/chat/completions`; `chat()` and `stream()` (SSE), chunk parsing, tool_calls stitching |
| `src/Llm/Response.php` | request result: `content`, `reasoning`, `finishReason`, `toolCalls`, `usage`, `seconds`; `toMessage()` |
| `src/Llm/ModelRegistry.php` | reads `storage/llm.json`, selected model in `storage/config.json`, `apply()` → client config, env overrides |
| `src/Llm/LlmException.php` | LLM errors (text is shown to the user) |
| `src/Agent/BaseAgent.php` | system prompt + history + tool loop + context/limit accounting |
| `src/Agent/ChatAgent.php` | sample agent; `USAGE`/`usage()`/`usageHint()` — CLI help text |
| `src/Agent/ProjectMemory.php` | project memory `MEMORY.md`: loaded at startup, appended to the system prompt (truncation, console description) |
| `src/Tools/ToolRegistry.php` | `storage/tool.json`: load, `validate()`, `save()`, `remove()`, `setEnabled()`, `apiTools()` |
| `src/Tools/ToolRunner.php` | executing a call: params, paths, `exec` without shell, timeout, truncation, `addHandler()` |
| `src/Tools/SandboxTools.php` | `sandbox.*` handlers for the model + system-prompt hint (`HINT`) + `shutdown()` |
| `src/Tools/ToolFailure.php` | tool error: text goes to the **model**, not to the user |
| `src/Sandbox/SandboxManager.php` | Docker: profiles, build, start (compose + project copy), exec, putFile, listFiles, readFile, stop, cleanup, list |
| `src/Sandbox/ProjectExporter.php` | transfer sandbox → project: add/replace only, path checks, atomic write |
| `src/Sandbox/SandboxException.php` | sandbox errors |
| `src/Support/Process.php` | `Process::run()` (argv without shell, timeout, output cap) and `Process::passthru()` |
| `src/Cli/LlmCommand.php` | `llm`, `llm use NAME` |
| `src/Cli/ToolsCommand.php` | `tools ...` (Q&A editor) |
| `src/Cli/SandboxCommand.php` | manual sandboxes |
| `src/Cli/TestCommand.php` | `test`, name filtering, colored output, report |
| `src/Testing/TestRunner.php` | test run: fixture, agent, `expect` checks, cleanup |
| `storage/llm.json` | models (`{"models": {name: {...}}}`) |
| `storage/config.json` | `{"model": "strata"}` — selected model |
| `storage/tool.json` | tools (`{"tools": [...]}`) |
| `storage/docker.json` | sandbox rules (`profiles.php`) |
| `storage/tests.json` | agent tests (`{"tests": [...]}`) |
| `storage/sandboxes/<id>/docker-compose.yml` | state of running sandboxes (in `.gitignore`) |
| `storage/test-results/<date>.json` | test reports (in `.gitignore`) |
| `docker/php/Dockerfile` | sandbox image |
| `test/` | offline PHP tests, no model/Docker: `php test/project_memory.php`, `php test/sandbox_network.php` (see §12, B2) |

PHP lines: ~4110 in `src` + `bin` + `test` (largest: `SandboxManager` 581, `ToolRunner` 386,
`SandboxTools` 295, `TestRunner` 291, `Client` 283, `ToolRegistry` 252, `BaseAgent` 262).

## 4. Main flow (who calls whom)

```
bin/chat.php
  └ require bootstrap.php → config (array)
  ├ subcommands: sandbox → SandboxManager+SandboxCommand
  │              tools   → ToolRegistry+ToolsCommand
  │              llm     → ModelRegistry+LlmCommand
  │              test    → TestRunner+TestCommand
  └ REPL:
      ModelRegistry::apply(config, --model)      // llm.json + env → client config
      new Llm\Client(config)
      ProjectMemory::load(root, memory_file, memory_max_bytes)   // MEMORY.md -> memory block
      new ChatAgent(client) -> setContext() -> useMemory(memory) -> useTools(ToolRunner, max_tool_steps)
      ToolRegistry (tool.json) → ToolRunner(root, timeout)
          ToolRunner::addHandler('sandbox.*') ← SandboxTools(SandboxManager, root, log)
      agent->ask(text, onDelta)
          BaseAgent::ask(): loop
            messages() = system(+TOOLS_HINT + hints()) + history
            client->stream()/chat()
            tool_calls present → runTool() → ToolRunner::run() → result into history
            no tool_calls → answer into history, return Response
      SandboxTools::shutdown() via register_shutdown_function + pcntl signals
```

Errors: `ToolFailure` → text into history for the model; `LlmException`/`SandboxException`/
`RuntimeException`/`InvalidArgumentException` → `STDERR` and `exit(1)` in `bin/chat.php`.

## 5. Key constants and limits (change deliberately)

| Where | What | Value |
|---|---|---|
| `config.php` | `connect_timeout` / `timeout` | 5 / 600 s |
| `config.php` | `context_tokens` / `context_fill` | 128000 / 0.8 (`llm.json` wins) |
| `config.php` | `tool_timeout` | 20 s per call |
| `config.php` | `max_tool_steps` | 32 rounds per question (`BaseAgent` default 8) |
| `config.php` | `allowed_commands` | `rg cat head tail wc ls file` — read-only |
| `config.php` | `memory_file` / `memory_max_bytes` | `MEMORY.md` / 32768 B in the system prompt (0 = memory off) |
| `ProjectMemory` | `FILE`, `MAX_BYTES` | `MEMORY.md`, 32768 B; truncation at line boundary + note to the model |
| `config.php` | `tools_root` | `LOCAI_TOOLS_ROOT` or `getcwd()`; overridden by `--root` |
| `BaseAgent` | `TOOL_RESERVE_TOKENS` | 2000 tokens reserved |
| `BaseAgent` | `charsPerToken` | estimate 3.0, calibrated by `usage.prompt_tokens` (1.5…6.0) |
| `BaseAgent` | `LIMIT_NOTES` | "tools are closed" text for `steps` / `context` limits |
| `ToolRegistry` | `DEFAULT_MAX_OUTPUT` | 8000 chars |
| `ToolRunner` | truncation | at line boundary + note "Сузь запрос" (narrow the query) |
| `SandboxManager` | `LABEL`, `PROJECT_MOUNT` | `locai.sandbox`, `/project` (ro) |
| `SandboxManager` | id / container name | `^[a-f0-9]{6}$`, `locai-sb-<id>` |
| `SandboxManager` | `NETWORK_MODES` | `none`, `bridge` only — `host`/`privileged`/`docker.sock` are unreachable from any setting |
| `docker.json` | `max_containers` | 1 |
| `docker.json` | memory / cpu / pids | 512m no swap / 1 / 128 |
| `docker.json` | `exec_timeout` / `exec_timeout_max` | 30 / 120 s |
| `docker.json` | `put_max_bytes` | 1 MiB |
| `docker.json` | `export_max_files` / `export_max_bytes` | 300 / 10 MiB |
| `SandboxTools` | `STDERR_CHARS` | 2000 chars of stderr to the model |
| sandbox exit codes | 124 = `timeout` timeout, 137 = killed (timeout or OOM → `killed`) |

## 6. Model configuration (`storage/llm.json`)

Model fields: `description`, `api` (only `openai` so far), `base_url` (no `/v1`),
`model` (`null` → first from `/v1/models`), `api_key_env` (recommended) / `api_key`,
`stream`, `options` (`temperature`, `max_tokens` or `max_completion_tokens`, ...),
`headers`, `context_tokens`, `timeout`, `connect_timeout`.

Priority: `LOCAI_BASE_URL` / `LOCAI_MODEL` / `LOCAI_API_KEY` > model from `llm.json` >
`config.php`. If `api_key_env` is set but the variable is missing, `ModelRegistry::apply()`
throws `LlmException` naming the variable.

Currently defined: `strata` (127.0.0.1:8081, `qwen3.8-flash-next-iq3_xxs`, selected),
`ollama` (127.0.0.1:11434, qwen3:8b), `openai` (key `OPENAI_API_KEY`).

## 7. Tools (`storage/tool.json`)

Active by default: `search` (rg), `read_file` (cat, `max_file_bytes` 32768),
`head_file`, `tail_file`, `count_lines` (wc), `list_dir` (ls), `file_type` (file),
`sandbox_start`, `sandbox_exec`, `sandbox_stop`, `sandbox_put_file`, `sandbox_run`, `sandbox_export`.

Format: `name`, `description`, `disabled`, `command` (argv; `{param}` substitution) **or**
`handler` (builtin: `sandbox.start|exec|stop|put_file|run|export`), `params`
(`type`: `string|integer|path`, `required`, `default`), `max_output_chars`, `max_file_bytes`.

`ToolRegistry::validate()` rules: name `^[a-z][a-z0-9_]{1,40}$`; description required;
`command` and `handler` are mutually exclusive; every `{...}` in the command must have a param
and vice versa; program must come from `allowed_commands`; `max_output_chars >= 100`.

Tools with `handler` are visible to the model only if the handler is registered
(`ToolRunner::names()`); their description/enabled state is edited via `tools`, the command is not.

## 8. Sandbox

- The `compose` file is generated by the manager (JSON as YAML) in `storage/sandboxes/<id>/`;
  dangerous options cannot appear from anywhere: `cap_drop: ALL`, `no-new-privileges`,
  `init: true`, `command: sleep infinity`, user `sandbox` (uid 1000), project mounted read-only
  at `/project`, project copied via `tar|tar` into `/tmp/workspace` (with `copy_exclude`).
- State lives in Docker labels (`locai.id/profile/php/network/project/workspace/owner/started`),
  there is no state file — so `list`/`stop` work from any process.
- `owner = pid` of the agent → `cleanup()` removes orphaned ones (checks `/proc/<pid>/cmdline`
  for `php`); `owner = 0` (started via `sandbox start`) is never touched automatically.
- The model sees only sandboxes of its own session (`SandboxTools::$started`); `id` may be
  omitted when there is exactly one.
- `sandbox_export` is the only way to change project files: no deletions, no symlinks,
  no `..`/absolute paths, limits are checked before the first write, writes are atomic
  (`<target>.locai-<hex>.tmp` + `rename`), permissions of an existing file are preserved,
  identical files are not rewritten.
- If some files could not be copied (uid 1000 lacks read permission) — a warning goes to the
  log and to the model's answer (`copyWarnings`).
- Networks: `network_allowed` in `docker.json` may list only `none` and `bridge` (`SandboxManager::NETWORK_MODES`);
  the profile default must be one of them, and `docker.json` is checked at startup (`checkNetworks`), not at
  `sandbox start`. `network_mode` in the generated compose is always explicit. `bridge` gives the container
  internet but also exposes host services bound to `0.0.0.0` (`127.0.0.1` inside the container is the container
  itself). The `sandbox_start` description and its `network` parameter are built from `docker.json`
  (`SandboxTools::startDescription()/networkDescription()` via `ToolRunner::describeHandler()`), so the model
  cannot be promised a network that the profile forbids.
- Strata note: Strata listens on `127.0.0.1`, unreachable from a container with network `none` (with `bridge`
  it is reachable only if Strata listens on `0.0.0.0`, then use `LOCAI_BASE_URL=http://host.docker.internal:8081`).

## 9. Agent tests (`storage/tests.json`)

10 tests: `chat_basic`, `search_class`, `read_small_file`, `big_file_fallback`,
`project_update`, `project_no_delete`, `sandbox_fib`, `sandbox_sqlite`, `sandbox_no_network`,
`sandbox_timeout`. Each gets a fresh agent with a clean history; `requires: ["sandbox"]` → SKIP
without Docker.

Format: `name`, `description`, `prompt`, `system?`, `options?`, `requires?`, `max_tool_steps?`,
`files?` (text or array of parts; `{"repeat": "... {n} ...", "times": N}`), `project_root?`
(careful: the real project root), `expect`: `answer_contains`, `answer_not_contains`,
`answer_regex`, `tools_called` (`"a|b"` = at least one), `tools_not_called`, `max_tool_calls`,
`max_seconds`, `sandbox_stopped`, `files_unchanged`, `files_contain`, `files_exist`.

Fixture — a temp folder `locai-test-*` in `sys_get_temp_dir()` with `chmod 0755` (otherwise the
container cannot read it); only that own folder is deleted. Report —
`storage/test-results/<Ymd-His-ms>.json`, exit code 1 on failure.

## 10. Invariants (do not break when editing)

1. The system prompt (base prompt + project memory block + tool hints) and the tool set stay constant
   across requests and come first — otherwise
   KV-context reuse (REUSED) on Strata breaks.
2. `reasoning` is not put into history (context saving).
3. Tools: no shell (`proc_open` argv), only `allowed_commands`, paths strictly inside the root
   (`realpath` + prefix), output/size limits, timeout.
4. The model cannot delete a project file; deletion is only a list in the answer to the user.
5. Tool errors — text for the model + hint "Other tools: ...".
6. After the steps/context limit tools are no longer offered; if the model still asks for a tool
   (Qwen writes `<tool_call>`), the answer is marked `finishReason: tool_limit`.
7. A failed question is removed from history completely (`array_splice($this->history, $mark)`).
8. Session sandboxes are stopped on any exit (`register_shutdown_function` + signals).
9. Any path from the model is normalized; `..`, `\`, NUL, absolute → rejected.
10. State files (in `.gitignore`): `storage/sandboxes/`, `storage/test-results/`.

## 11. "I want to change X → where to look"

| Task | File / place |
|---|---|
| Add/change a tool | `storage/tool.json` + `src/Cli/ToolsCommand.php`; validation — `ToolRegistry::validate()` |
| New builtin handler | `ToolRegistry::HANDLERS` + `SandboxTools::register()` (or own `addHandler`) + entry in `tool.json` |
| New model/protocol | `ModelRegistry` (fields, `apply()`), `Client` (requests); for another protocol — a new adapter |
| Prompt/agent loop, context accounting | `src/Agent/BaseAgent.php` (`TOOLS_HINT`, `LIMIT_NOTES`, `ask()`, `calibrate()`) |
| Project memory (MEMORY.md) loading/limits | `src/Agent/ProjectMemory.php` (`load`, `appendTo`, `describe`) + `config.php` memory_* + `bin/chat.php` --no-memory |
| Help text in chat | `src/Agent/ChatAgent.php::USAGE` |
| CLI flags/output, statistics | `bin/chat.php` |
| Docker rules, sandbox limits | `storage/docker.json` + `SandboxManager::compose()`, `pick()`, `exec()`, `networkOptions()` |
| What the model sees about a builtin tool (description/params) | `ToolRunner::describeHandler()` (see `SandboxTools::register()`) |
| Transfer-to-project security | `src/Sandbox/ProjectExporter.php` (`checkTarget`, `write`, `normalize`) |
| Running external processes | `src/Support/Process.php` |
| Agent tests | `storage/tests.json` + `src/Testing/TestRunner.php::check()` |

## 12. Self-improvement queue (found while walking the project)

Blockers / bugs: none open.
- **B1 (fixed 2026-12-02).** Network `bridge` was promised by the `sandbox_start` description while
  `docker.json → network_allowed: ["none"]` forbade it. Now the allowed networks come from `docker.json`
  (checked at startup), the compose always sets `network_mode` explicitly, and the tool/parameter descriptions
  are generated from the profile — `bridge` is supported by the code and is enabled by adding it to
  `network_allowed` (the default profile still ships `none` only).

Debt:
- **B2. Offline code tests (started).** `test/project_memory.php` (project memory) and
  `test/sandbox_network.php` (network rules: `docker.json` validation, `network_mode` in the generated compose,
  no `privileged`/`cap_add`/`devices`, honesty of the `sandbox_start` description, stability of `apiTools()`)
  run without a model or Docker. Still to add: path normalization and rejection of `..`/symlinks
  (`ProjectExporter`), `ToolRegistry::validate()`, `ToolRunner::resolvePath()/truncate()`,
  `ModelRegistry::apply()` with env overrides, SSE parsing (`Client::consumeChunk`) on fixed chunks.
- **B3. History is never compacted.** `BaseAgent` only stops offering tools; long sessions are not
  compressed or trimmed. Options: sliding window, folding old steps, dropping old `role: tool`
  messages while keeping the last N.
- **B4. No `composer.json`/PSR-4** (autoloader is custom) — hurts IDEs and third-party tests;
  a `composer.json` with `autoload.psr-4` can be added without changing runtime.
- **B5. Writing `storage/config.json` is not atomic** (`file_put_contents`), unlike `tool.json`
  (tmp + rename). Minor, but consistency is useful.
- **B6. No `llm add` command** — a model is added only by editing `llm.json` by hand.
- **B7. Leftover export temp files.** On a failed `rename` `ProjectExporter` deletes the `.tmp`, but
  if the process dies between `file_put_contents` and `rename` a `*.locai-*.tmp` may stay in the
  project; clean it at startup and/or add it to `.gitignore`.
- **B8. `max_tokens` vs `max_completion_tokens`.** `Client::payload` defaults include `max_tokens`;
  new OpenAI models need `max_completion_tokens` (currently only via `options` in `llm.json`) —
  could be normalized by a model flag.
- **B9. No `LICENSE`**; README has a short "how to plug in your own agent" section, but there is no
  MEMORY-style description of tool/agent extensibility.

## 13. How to verify edits

1. `php -l` over all `*.php` (see §2) — always.
2. `php bin/chat.php tools list` / `llm` / `sandbox list` — quick checks without network.
3. `php bin/chat.php --no-sandbox --no-tools hi` — checks the [memory] line in the console and the system prompt build
4. `php test/project_memory.php`, `php test/sandbox_network.php` — offline tests (no model, no Docker)
5. `php bin/chat.php test chat_basic` — needs a live model; `test sandbox_fib` — model + Docker.
6. Verify sandbox/export changes inside the sandbox itself (`sandbox_run`), then
   `sandbox_export` and `git diff`.
7. After any edit — append a line to §14.

## 14. Change journal (append top-down: date — what was done — verification)

- 2026-12-02 — B1 (sandbox networks): `SandboxManager` got `NETWORK_MODES` (`none`/`bridge` only), `checkNetworks()`
  validating `docker.json` at startup (bad mode or `network` not in `network_allowed` fails immediately),
  `networkOptions()`/`networkLabel()`, always explicit `network_mode` in the generated compose and a console warning
  when starting with `bridge`. `ToolRunner` got `describeHandler()` and applies those clarifications in `apiTools()`
  (`parameters.properties` stays an object — it is edited through an array cast). `SandboxTools` builds the
  `sandbox_start` description and its `network` parameter from the profile, so the model sees only the networks
  `docker.json` allows; `tool.json` keeps neutral base texts; `sandbox` CLI usage now prints the allowed networks;
  README documents both modes and the host-`0.0.0.0` caveat. New offline test `test/sandbox_network.php` (28 checks).
  Check: `php -l` clean over `src bin test`; `php test/sandbox_network.php` ALL OK; `php test/project_memory.php`
  ALL OK; `tools list` and `sandbox` usage show the corrected texts; `storage/tool.json` touched in 2 description
  lines only (no reformatting). Not verified: a real `bridge` container (no Docker in the sandbox where the edits
  were prepared). `storage/docker.json` unchanged: `network_allowed` is still `["none"]` — add `"bridge"` there to
  actually enable internet sandboxes.

- 2026-12-02 — project memory: new `src/Agent/ProjectMemory.php` loads `MEMORY.md` from the project root,
  `BaseAgent::useMemory()` appends it to the system prompt (after the base prompt, before tool hints, so the
  prefix stays stable); `bin/chat.php` loads it and prints the `[memory] Память проекта загружена: ...` line
  (also `--no-memory`; `config.php` `memory_file`/`memory_max_bytes` = 32768 B; truncation at line boundary with
  a note to the model); tests get no memory block. Check: `php -l` clean; offline checks for load / truncation /
  rejected paths / prompt order; payload check against a fake OpenAI-compatible server — system prompt
  byte-identical across requests, memory counted in `contextUsed()` (~6100 tokens for this MEMORY.md).
  Added the first offline test `test/project_memory.php` (starts B2: no model, no Docker).
- 2026-12-02 — MEMORY.md translated to English and condensed (context size); line counts refreshed
  (`wc -l`: 3593 PHP lines total). Check: file re-read, structure/section numbers unchanged.
- 2026-12-02 — created MEMORY.md (project walk, file map, constants, invariants, queue B1…B9).
  Check: `php -l` of all files — 0 errors; found the B1 (`bridge`) mismatch.
