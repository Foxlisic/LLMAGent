# MEMORY.md — project self-documentation (restore context fast)

> Read after a long break: map, constants, security invariants, improvement queue.
> Everything else lives in **`README.md`** (detailed, Russian): Состав · Проверка · Команды диалога ·
> Модели · Инструменты · Свой агент · Память проекта · Заметки · Песочница в Docker · Тесты агента.
> After edits: append a line to `JOURNAL.md` (history lives there, not in this file) and return
> the updated files to the project via `sandbox_export`.

## 1. What this is

`Template/BaseModel` — skeleton for **LocAI** PHP agents: OpenAI-compatible API client (Strata / Ollama /
vLLM / llama.cpp / OpenAI / OpenRouter), a base agent with a tool loop, read-only project tools, Docker sandbox.
Deps: **PHP 8.1+** + **`curl`** only — no `composer.json`, custom autoloader; `pcntl`/`posix` recommended
(signals, sandbox shutdown). Docker + Compose v2 only for sandboxes and their tests. Single entry point:
`bin/chat.php` (also the dispatcher for CLI subcommands). Help file is **`README.md`** (not `readme.md`).

## 2. File map → where to change X

| Path | Role / where to edit |
|---|---|
| `bootstrap.php` | autoloader `LocAI\*` → `src/<Ns>/<Class>.php`; returns `config.php` array; checks PHP 8.1+/curl |
| `config.php` | all defaults: timeouts, context, `tools_root`, `allowed_commands`, memory_*, paths to `storage/*.json` |
| `bin/chat.php` | CLI: `--flags` + subcommands, stream/tool output, signals, stats |
| `Makefile` | частые команды: `make` (чат), `once`, `llm`/`models`, `tools`, `sandbox-*`, `test`, `lint`/`offline`/`check`, `clean`, `help` |
| `src/Llm/Client.php` | curl `/v1/models`, `/v1/chat/completions`; `chat()`/`stream()` (SSE), chunk parse, tool_calls stitching (`payload` defaults → B8) |
| `src/Llm/Response.php` | `content`, `reasoning`, `finishReason`, `toolCalls`, `usage`, `seconds`; `toMessage()` |
| `src/Llm/ModelRegistry.php` | `llm.json` + selected model + env → client config (`apply()`); new protocol → here + `Client` |
| `src/Llm/LlmException.php` | LLM errors (text is shown to the user) |
| `src/Agent/BaseAgent.php` | system prompt + history + tool loop + context/limit accounting: `TOOLS_HINT`, `LIMIT_NOTES`, `ask()`, `calibrate()` |
| `src/Agent/ChatAgent.php` | sample agent; `USAGE`/`usage()`/`usageHint()` = CLI help text |
| `src/Agent/ProjectMemory.php` | `MEMORY.md` → system-prompt block: `load`, `appendTo`, `describe`, truncation |
| `src/Agent/ChatArchive.php` | session archive: every history message by stable id `#N` (`add`/`get`/`truncate`/`render`/`search`); originals survive compaction and folding |
| `src/Agent/ChatFolder.php` | folding old turns into the summary message (`absorb()`, `message()`, `SUMMARIZE_PROMPT`, `MARKER`, limits); index lines `#id …` + notes + LLM summary |
| `src/Agent/ContextCompactor.php` | history compaction: seen tool results > `compact_tool_chars` → stub; long args of executed calls → stub; `note` args kept |
| `src/Tools/DocTools.php` | `doc.outline` / `doc.section` handlers: read `.md` by sections (headings in code fences ignored) |
| `src/Tools/PandocTools.php` | `pandoc.convert` handler: `.md` → pdf/html in a one-shot `docker run --rm` of the sandbox image (`mode` docker; `host` = PATH, no isolation); `dockerRun()` (flags), `exec()`, `convertOne()` (/out temp dir → tmp+rename), `sandboxOptions()`, `FORMATS` whitelist, `check()`, `available()` |
| `src/Cli/PandocCommand.php` | `pandoc check` — mode, docker, image, pandoc/engine versions inside the image (or host), css, formats |
| `storage/pandoc.css` | styles the tool passes to pandoc via `--css` (only from `config.php`, never from the model) |
| `src/Tools/ToolRegistry.php` | `tool.json`: `validate()`, `save()`, `remove()`, `setEnabled()`, `apiTools()`, `HANDLERS` |
| `src/Tools/ToolRunner.php` | run one call: params, `resolvePath()`, exec without shell, timeout, `truncate()`, `addHandler()`, `describeHandler()`, `names()` |
| `src/Tools/SandboxTools.php` | `sandbox.*` handlers + `HINT` + `shutdown()`; `startDescription()`/`networkDescription()` |
| `src/Tools/ToolFailure.php` | tool error → text for the **model**, not the user |
| `src/Sandbox/SandboxManager.php` | Docker: profiles/`pick()`, `checkNetworks()`, `compose()`, `start()` (project copy), `exec()`, `putFile()`, `listFiles()`, `readFile()`, `stop()`, `cleanup()`, `list()` |
| `src/Sandbox/ProjectExporter.php` | sandbox → project (add/replace only): `checkTarget()`, `normalize()`, `write()` |
| `src/Sandbox/SandboxException.php` | sandbox errors |
| `src/Support/Process.php` | `run()` (argv without shell, timeout, output cap), `passthru()` |
| `src/Cli/{Llm,Tools,Sandbox,Test}Command.php` | `llm`, `tools …`, `sandbox …`, `test …` |
| `src/Testing/TestRunner.php` | fixture, fresh agent, `check()` on `expect`, cleanup |
| `storage/llm.json` / `config.json` / `tool.json` / `docker.json` / `tests.json` | models / selected model / tools / sandbox profile / agent tests |
| `storage/sandboxes/<id>/`, `storage/test-results/` | runtime state (`.gitignore`) |
| `JOURNAL.md` | журнал изменений (не в системном промпте; читается инструментами по необходимости) |
| `docker/php/Dockerfile` | sandbox image (PHP CLI, composer, sqlite3, intl, zip, bcmath, gd, ast, xml, git) |
| `test/*.php` | offline tests, no model/Docker: `project_memory.php`, `sandbox_network.php`, `context_compaction.php`, `pandoc_tool.php` (mode host: fake `bin/pandoc` + fake `weasyprint`), `pandoc_docker.php` (mode docker: fake `docker`, checks run flags/mounts) (B2) |

5387 PHP lines in `src`+`bin`+`test` (biggest: `SandboxManager` 581, `PandocTools` 452, `ToolRunner` 386,
`BaseAgent` 311, `SandboxTools` 295, `TestRunner` 294, `Client` 283, `ToolRegistry` 253).

## 3. Flow

```
bin/chat.php → bootstrap (config) → subcommands (sandbox|tools|llm|test|pandoc) or REPL:
  ModelRegistry::apply(config, --model) → new Llm\Client → ProjectMemory::load(root, memory_file, memory_max_bytes)
  ChatAgent: setContext() → setCompaction(compact_tool_chars) → useMemory() → useTools(ToolRunner, max_tool_steps)
  DocTools(root)->register(ToolRunner); PandocTools(root, pandocOptions(config))->register(ToolRunner) — only when
  the sandbox image is built (mode docker) / pandoc is in PATH (mode host); independent of --no-sandbox; BaseAgent registers `agent.note` itself in useTools()/setCompaction()
  ToolRegistry(tool.json) → ToolRunner(root, timeout); ToolRunner::addHandler('sandbox.*') ← SandboxTools
  agent->ask(): loop { ContextCompactor::compact(history, ids); used > chat_fold_at → fold() (old turns → ChatFolder summary);
                      messages() = system(+memory block +TOOLS_HINT +hints()) + [summary] + history
                      → stream()/chat() → tool_calls ? ToolRunner::run() → history : answer }
  SandboxTools::shutdown() via register_shutdown_function + pcntl signals
```

Errors: `ToolFailure` → text into history for the model; `LlmException`/`SandboxException`/`RuntimeException`/
`InvalidArgumentException` → STDERR + `exit(1)`.

## 4. Constants and limits (change deliberately)

- `config.php`: `connect_timeout` 5 / `timeout` 600 s · `context_tokens` 128000, `context_fill` 0.8 (`llm.json` wins) · `proxy` `''` — SOCKS5-прокси по умолчанию (только `socks5`/`socks5h`/`host:port`; приоритет: `LOCAI_PROXY` > `proxy` модели в `llm.json` > `config.php`; запросы к `127.0.0.1`/`localhost`/`::1` идут мимо прокси)
  · `tool_timeout` 20 s · `max_tool_steps` 64 rounds/question (`BaseAgent` default 8)
  · `chat_fold_at` 0.6 / `chat_fold_to` 0.3 of the limit, `chat_keep_turns` 2, `chat_fold_llm` true
    (`ChatFolder`: `INDEX_MAX_LINES` 60, `NOTES_MAX_CHARS` 3000, `SUMMARY_MAX_CHARS` 2500, `TRANSCRIPT_MAX_CHARS` 16000;
    `BaseAgent::READ_CHUNK` 6000)
  · `compact_tool_chars` 2000 (`BaseAgent` default 2000, 0 = off; `ContextCompactor::ARG_MAX_CHARS` 300) · `allowed_commands`
  `rg cat head tail wc ls file` (read-only) · `memory_file` `MEMORY.md`, `memory_max_bytes` 32768 (0 = off)
  · `tools_root` = `LOCAI_TOOLS_ROOT`|`getcwd()`, `--root` overrides.
- `BaseAgent`: `TOOL_RESERVE_TOKENS` 2000 · `charsPerToken` 3.0, calibrated 1.5…6.0 by `usage.prompt_tokens`
  · `LIMIT_NOTES` = "tools are closed" text for `steps`/`context` limits.
- Tools: `ToolRegistry::DEFAULT_MAX_OUTPUT` 8000 chars · truncation at line boundary + note «Сузь запрос»
  · `read_file` `max_file_bytes` 32768 · name `^[a-z][a-z0-9_]{1,40}$`, `max_output_chars >= 100`,
  `command` xor `handler`, `{param}` ↔ params 1:1, program from `allowed_commands` (`ToolRegistry::validate()`).
- `SandboxManager`: `LABEL` `locai.sandbox`, `PROJECT_MOUNT` `/project` (ro), id `^[a-f0-9]{6}$`, container
  `locai-sb-<id>`, `NETWORK_MODES` = `none`|`bridge` **only** (`host`/`privileged`/`docker.sock` unreachable
  from any setting) · `SandboxTools::STDERR_CHARS` 2000 · exit 124 = timeout, 137 = killed.
- `docker.json` (profile `php`): `max_containers` 1 · 512m no swap / 1 cpu / 128 pids · `exec_timeout` 30,
  `exec_timeout_max` 120 · `put_max_bytes` 1 MiB · `export_max_files` 300, `export_max_bytes` 10 MiB ·
  `network_allowed` is still `["none"]` — add `"bridge"` to actually allow internet sandboxes.
- `PandocTools` (`config.php` → `pandoc`): `mode` `docker` (image/memory/cpus/pids from the default `docker.json` profile; run: `--network none --read-only --tmpfs /tmp --cap-drop ALL no-new-privileges`, uid of the agent or 1000, project ro at `/project`, css ro at `/style/pandoc.css`, temp out dir at `/out`, inner `timeout`, outer +30 s then `docker rm -f`) · `bin` `pandoc` · `css` `storage/pandoc.css` · `pdf_engine` `weasyprint`
  (`''` = pandoc's own default engine) · `timeout` 60 s per file · `max_files` 10 · `max_input_bytes` 1 MiB ·
  `max_output_bytes` 16 MiB; `FORMATS` = `pdf`|`html` **only** (`--to` = `pdf`/`html5`) · `INPUT_EXT` md/markdown ·
  `OUTPUT_EXT` pdf/html · `FORBIDDEN_DIRS` `.git`. No image/docker (or no host pandoc) → tool is not offered to the model.
- Models (`llm.json`, fields in README §Модели): env `LOCAI_BASE_URL`/`LOCAI_MODEL`/`LOCAI_API_KEY` > model
  > `config.php`; missing `api_key_env` variable → `LlmException` naming it. Defined: `strata`
  (127.0.0.1:8081, `qwen3.8-flash-next-iq3_xxs`, selected), `ollama` (127.0.0.1:11434, qwen3:8b), `openai`
  (`OPENAI_API_KEY`).
- Tools active by default: `search`, `read_file`, `head_file`, `tail_file`, `count_lines`, `list_dir`,
  `file_type`, `doc_outline`, `doc_section`, `note`, `read_chat_message`, `search_chat`, `pandoc_convert`, `sandbox_start|exec|stop|put_file|run|export`. `handler` tools are visible only if registered
  (`ToolRunner::names()`); edit their description/enable state via `tools`, never the command.

## 5. Invariants (do not break when editing)

1. System prompt (base prompt + memory block + tool hints) and the tool set are constant across requests and
   come first — otherwise KV-context reuse (REUSED) on Strata breaks.
2. `reasoning` is never put into history (context saving).
3. Tools: no shell (`proc_open` argv), only `allowed_commands`, paths strictly inside the root (`realpath` +
   prefix), output/size limits, timeout.
4. The model cannot delete a project file; deletion is only a list in the answer to the user.
5. Tool errors are text for the model + hint "Other tools: …".
6. After the steps/context limit tools are no longer offered; if the model still asks for a tool (Qwen writes
   `<tool_call>`) the answer is marked `finishReason: tool_limit`.
7. A failed question is removed from history and archive completely (`rollback($markId)`); ids continue without gaps.
8. Session sandboxes are stopped on any exit (`register_shutdown_function` + signals).
9. Any path from the model is normalized; `..`, `\`, NUL, absolute → rejected.
10. State in `.gitignore`: `storage/sandboxes/`, `storage/test-results/`.
11. Compaction never touches the system prompt, the last assistant message and what follows it, or `note`
    arguments; it is idempotent (stub prefix `[Убрано из контекста`) — safe to run before every request.
12. Every history append goes through `BaseAgent::push()` (history + `ids` + archive stay in sync). Folding takes
    whole turns only (from a `user` message), keeps the last `chat_keep_turns`, so tool_call/result pairs are never
    split; the summary is a separate `user` message after the system prompt, never part of it.

## 6. Sandbox facts (not obvious from the code)

- Compose is generated by the manager (JSON as YAML) into `storage/sandboxes/<id>/`; dangerous options cannot
  appear from anywhere: `cap_drop: ALL`, `no-new-privileges`, `init: true`, `command: sleep infinity`, user
  `sandbox` (uid 1000), project mounted **ro** at `/project` and copied via `tar|tar` into `/tmp/workspace`
  (`copy_exclude`).
- State lives only in Docker labels (`locai.id/profile/php/network/project/workspace/owner/started`) — so
  `list`/`stop` work from any process. `owner` = agent pid → `cleanup()` drops orphans (checks
  `/proc/<pid>/cmdline` for `php`); `owner = 0` (started via `sandbox start`) is never touched automatically.
- The model sees only its own session sandboxes (`SandboxTools::$started`); `id` may be omitted when there is one.
- `sandbox_export` is the only way to change project files: no deletions, no symlinks, no `..`/absolute paths,
  limits checked before the first write, atomic writes (`<target>.locai-<hex>.tmp` + `rename`), permissions of
  an existing file preserved, identical files not rewritten. Files unreadable by uid 1000 → `copyWarnings` in
  the log and in the model's answer.
- Networks: `network_allowed` may list only `none`/`bridge`; the profile default must be one of them;
  `docker.json` is validated at startup (`checkNetworks()`), not at `sandbox start`; `network_mode` in the
  generated compose is always explicit. `bridge` gives internet but also exposes host services bound to
  `0.0.0.0` (`127.0.0.1` inside the container is the container itself). The `sandbox_start` description and its
  `network` parameter are built from the profile (`describeHandler()`), so the model is never promised a
  network the profile forbids.
- Strata listens on `127.0.0.1` → unreachable from a `none` container; with `bridge` only if Strata listens on
  `0.0.0.0` (then `LOCAI_BASE_URL=http://host.docker.internal:8081`).

## 7. Verify edits
```bash
for f in $(find src bin -name '*.php'); do php -l "$f" >/dev/null || echo "SYNTAX $f"; done   # always
php -l bootstrap.php config.php bin/chat.php
make offline   # php test/{project_memory,sandbox_network,context_compaction}.php — no model, no Docker
make tools | make llm | make sandbox          # quick, no network (or: php bin/chat.php tools list | llm | sandbox list)
php bin/chat.php --no-sandbox --no-tools hi                      # [memory] line + system prompt build
php bin/chat.php test chat_basic                                 # live model; sandbox_fib: model + Docker
# sandbox/export changes: verify inside the sandbox (sandbox_run), then sandbox_export + git diff
```

`bin/chat.php test` runs 10 agent tests from `storage/tests.json` (5 have `requires: ["sandbox"]` → SKIP
without Docker); format in README §Тесты агента; report `storage/test-results/<Ymd-His-ms>.json`, exit 1 on failure.

## 8. Improvement queue

Blockers/bugs: none open. **B1 (fixed 2026-12-02)** — sandbox networks: allowed modes come from `docker.json`
(validated at startup), compose always sets `network_mode`, tool/parameter descriptions are generated from the
profile (see §6).

- **B2. Offline code tests (started).** Done: `test/project_memory.php`, `test/sandbox_network.php` (docker.json
  validation, `network_mode` in compose, no `privileged`/`cap_add`/`devices`, honesty of the `sandbox_start`
  description, stability of `apiTools()`; uses its own profile, not the working `docker.json`),
  `test/context_compaction.php` (compactor rules, `DocTools`, `note`). To add: `ProjectExporter` path/symlink rejection,
  `ToolRegistry::validate()`, `ToolRunner::resolvePath()/truncate()`, `ModelRegistry::apply()` with env
  overrides, `Client::consumeChunk()` on fixed chunks.
- ~~B3. History is never compacted~~ — **done 2026-12-03**: `ContextCompactor` + `note` + `doc_outline/section`.
  ~~Fold old user/assistant turns~~ — **done 2026-12-03**: `ChatArchive` + `ChatFolder`, `read_chat_message`/`search_chat`.
  Later: persist the archive (JSONL) across sessions; embedding RAG over it only if substring search is not enough.
- **B4. No `composer.json`/PSR-4** (custom autoloader) — hurts IDEs/third-party tests; can be added without
  changing runtime.
- ~~B5. `storage/config.json` non-atomic~~ — **done 2026-12-03** (tmp + rename in `ModelRegistry::select()`).
- **B6. No `llm add`** — a model is added only by editing `llm.json` by hand.
- **B7. Leftover export temp files**: a crash between `file_put_contents` and `rename` can leave
  `*.locai-*.tmp` in the project — clean at startup and/or add to `.gitignore`.
- **B8. `max_tokens` vs `max_completion_tokens`**: `Client::payload` defaults use `max_tokens`; new OpenAI
  models need `max_completion_tokens` (today only via `options` in `llm.json`).
- **B9. No `LICENSE`**; no MEMORY-style description of tool/agent extensibility (README §Свой агент is short).

## 9. History

Change history lives in **`JOURNAL.md`** in the project root (date — what was done — how it was
verified, newest first). It is **not** part of the system prompt: this file keeps only the current state.
If the history is needed (why a decision was made, what has already been tried), read it with tools:
`read_file JOURNAL.md` or `head_file` for the newest entries.
