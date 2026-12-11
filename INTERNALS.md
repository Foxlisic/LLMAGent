# INTERNALS.md — details for editing the code (not in the system prompt)

Moved out of `MEMORY.md` to keep the prompt small. Read with `doc_outline INTERNALS.md` / `doc_section`
when you change the corresponding part. Values here may lag behind the code — the code (`config.js` →
`SETTINGS`) and `storage/*.json` are the source of truth; fix this file with `memory_update` if you notice a mismatch.

## Constants and limits

- Settings (`storage/config.json`, schema and defaults in `config.js` → `SETTINGS`; `node cli/locai.js config`):
  `connect_timeout` 5 / `timeout` 600 s · `context_tokens` 128000, `context_fill` 0.8 (`llm.json` wins) · `proxy`
  `''` — SOCKS5 only (`socks5`/`socks5h`/`host:port`); priority `LOCAI_PROXY` > model `proxy` in `llm.json` >
  `config.json`; `127.0.0.1`/`localhost`/`::1` bypass the proxy; the password is masked everywhere (`user:***`) ·
  `tool_timeout` 20 s · `max_tool_steps` 0 = unlimited (`BaseAgent.useTools()` default 8; > 0 → after N rounds
  the last request goes without tools + `LIMIT_NOTES.steps`) · `context_notice` true → `BaseAgent._noteContext()`
  appends `contextNote()` to the last tool result right before the request (not yet sent → the cached prefix is
  intact; the archive keeps originals) + `CONTEXT_HINT` in the system prompt · `tools_root` =
  `LOCAI_TOOLS_ROOT` | `process.cwd()`, `--root` overrides. Unknown key / wrong type → startup error listing all
  problems. Flat `pandoc_*` keys in JSON → nested `pandoc` in `loadConfig()`; `"model"` belongs to `ModelRegistry`.
- Context (step 47): `chat_fold_at` 0.7 / `chat_fold_to` 0.4 of the limit, `chat_keep_turns` 1, `chat_keep_steps` 4,
  `chat_fold_llm` true. Below `at` nothing is removed; above it `_shrink()`: `compact()` of seen results except the
  last `keep_steps` steps of the turn → `_fold()` old turns → `_foldSteps()` early steps of the current turn, each
  only while `contextUsed() > to·limit`. The steps summary (`STEPS_MARKER`) is appended to the turn's question in
  `messages()`, baked into history by `_bakeSteps()` at the next `ask()` (`foldedNotes` → turn summary notes).
  `at` = 0 → old mode: `compact()` before every request. (`ChatFolder`: `INDEX_MAX_LINES` 60, `NOTES_MAX_CHARS` 3000,
  `SUMMARY_MAX_CHARS` 2500, `TRANSCRIPT_MAX_CHARS` 16000; `base-agent.js` `READ_CHUNK` 6000) · `compact_tool_chars`
  2000 (0 = off; `compactor.js` `ARG_MAX_CHARS` 300)
  · `base-agent.js`: `TOOL_RESERVE_TOKENS` 2000, `charsPerToken` 3.0 calibrated 1.5…6.0 by `usage.prompt_tokens`,
  `LIMIT_NOTES` = "tools are closed" text for `steps`/`context` limits.
- Memory: `memory_file` `MEMORY.md`, `memory_max_bytes` 32768 (0 = off; also the `memory_update` cap for
  MEMORY.md, other files 256 KiB) · `memory_edit_files` MEMORY.md ISSUE.md JOURNAL.md INTERNALS.md.
- Tools: `allowed_commands` `rg cat head tail wc ls file` (read-only) · `registry.js` `DEFAULT_MAX_OUTPUT` 8000
  chars, truncation at a line boundary + «Сузь запрос» · `read_file` `max_file_bytes` 32768 · name
  `^[a-z][a-z0-9_]{1,40}$`, `max_output_chars >= 100`, `command` xor `handler`, `{param}` ↔ params 1:1, program
  from `allowed_commands` (`ToolRegistry.validate()`). `tool.json` is saved with each `command` on one line.
  `label` / `brief` are window-only (never in `apiTools()`, so goldens do not change); `validate()` checks they are
  strings and that every `{param}` of `brief` exists.
- Active by default: `search`, `read_file`, `head_file`, `tail_file`, `count_lines`, `list_dir`, `file_type`,
  `doc_outline`, `doc_section`, `note`, `read_chat_message`, `search_chat`, `memory_update`, `pandoc_convert`,
  `sandbox_start|exec|stop|put_file|run|export`. `handler` tools are visible only if registered
  (`ToolRunner.names()`); change their description/enable state via `tools`, never the command.
- Reasoning (`lib/llm/reasoning.js`): `reasoning_effort` ∈ `REASONING_LEVELS` (none minimal low medium high xhigh;
  checked by `checkReasoning()` in `ModelRegistry.apply()`, `--reasoning`, `/think`), `reasoning_budget_tokens` ≥ 0
  (0 = none). `Client.defaults` → request fields (nulls dropped; request `options` win); `Client.setReasoning()`
  changes later requests only. Strata: `none|low|medium|high`, default `high`; also `reasoning_budget_tokens`.
- Models (`llm.json`, fields in README §Модели): env `LOCAI_BASE_URL`/`LOCAI_MODEL`/`LOCAI_API_KEY` > model >
  `config.json`; missing `api_key_env` variable → `LlmError` naming it. Defined: `strata` (127.0.0.1:8081,
  `qwen3.8-flash-next-iq3_xxs`, selected), `ollama` (127.0.0.1:11434, qwen3:8b), `openai` (`OPENAI_API_KEY`).

## Sandbox

- Profile `php` = one image with PHP CLI + composer + sqlite + Node 22/npm + rg + pandoc (`docker/php/Dockerfile`,
  node from `node:22-bookworm-slim` as a build stage). Limits (`docker.json`): `max_containers` 2 · 1g no swap /
  1 cpu / 128 pids · `exec_timeout` 120, `exec_timeout_max` 600 (`npm ci && npm run check` needs minutes) · `put_max_bytes` 1 MiB · `export_max_files` 300, `export_max_bytes` 10 MiB ·
  `network` `none`, `network_allowed` `none`, `bridge`.
- `SandboxManager` (`lib/sandbox/manager.js`): `LABEL` `locai.sandbox`, `PROJECT_MOUNT` `/project` (ro), id `^[a-f0-9]{6}$`, container
  `locai-sb-<id>`, `NETWORK_MODES` = `none`|`bridge` **only** (`host`/`privileged`/`docker.sock` unreachable from
  any setting) · `sandbox-tools.js` `STDERR_CHARS` 2000 · exit 124 = timeout, 137 = killed (timeout or memory).
- Compose is generated by the manager (JSON as YAML) into `storage/sandboxes/<id>/`: `cap_drop: ALL`,
  `no-new-privileges`, `init: true`, `command: sleep infinity`, user `sandbox` (uid 1000), project mounted **ro**
  at `/project` and copied via `tar|tar` into `/tmp/workspace` (`copy_exclude`).
- State lives only in Docker labels (`locai.id/profile/php/network/project/workspace/owner/started`) — `list`/`stop`
  work from any process. `owner` = agent pid → `cleanup()` drops orphans (alive = `/proc/<pid>/cmdline` matches
  `node|electron`, `php` kept for sandboxes of the former PHP agent); `owner = 0` (`sandbox start`) is never
  touched automatically. `cli/locai.js` stops session sandboxes on exit, errors, Ctrl+C, SIGTERM/SIGHUP
  (`onExit`); a GUI calls `SandboxTools.shutdown()`.
- The model sees only its own session sandboxes (`SandboxTools._started`); `id` may be omitted when there is one.
- `sandbox_export` (`ProjectExporter`): no deletions, no symlinks, no `..`/absolute paths, limits checked before
  the first write, atomic `<target>.locai-<hex>.tmp` + `rename`, permissions of an existing file preserved,
  identical files not rewritten. Files unreadable by uid 1000 → `copyWarnings` in the log and the model's answer.
- Networks: `network_allowed` may list only `none`/`bridge`; the default must be one of them; `docker.json` is
  validated at startup (`checkNetworks()`); `network_mode` in compose is always explicit. `bridge` gives internet
  but also exposes host services bound to `0.0.0.0`. The `sandbox_start` description and its `network` parameter
  are built from the profile (`describeHandler()`), so the model is never promised a forbidden network.
- Strata listens on `127.0.0.1` → unreachable from a `none` container; with `bridge` only if Strata listens on
  `0.0.0.0` (then `LOCAI_BASE_URL=http://host.docker.internal:8081`).

## pandoc_convert

`lib/tools/pandoc-tools.js`; settings `pandoc_*` (`config.json`): `mode` `docker` (image/memory/cpus/pids from the default `docker.json` profile) | `host`
(PATH, no isolation) · `bin` `pandoc` · `css` `storage/pandoc.css` · `pdf_engine` `weasyprint` (`''` = pandoc's
default) · `timeout` 60 s per file · `max_files` 10 · `max_input_bytes` 1 MiB · `max_output_bytes` 16 MiB.
Docker run: `--rm --network none --read-only --tmpfs /tmp --cap-drop ALL no-new-privileges`, uid of the agent or
1000, project ro at `/project`, css ro at `/style/pandoc.css`, empty temp dir at `/out`; inner `timeout`, outer
+30 s then `docker rm -f`. `FORMATS` = `pdf`|`html` **only** (`--to` `pdf`/`html5`), html `--embed-resources`,
`INPUT_EXT` md/markdown, `OUTPUT_EXT` pdf/html, `FORBIDDEN_DIRS` `.git`. No image (or no host pandoc) → the tool
is not offered. `register()`, `available()`, `check()` are async (`docker image inspect`) — the CLI awaits
registration before the agent starts.

## GUI (Electron)

- `gui/main/main.js` — ES module (package `"type": "module"`, `"main"`); DB `storage/db/agent-ask.db`
  (`ROOT`-relative, gitignored); `will-quit` → `ChatService.shutdown()` (abort, wait
  for saves, stop sandboxes) → `store.close()` → `app.exit(0)`. Preload must be CommonJS (`preload.cjs`, sandboxed).
- `gui/main/chat.js` — `ChatService` without Electron imports (tested in `spec/gui-chat.test.js` with a real
  `node:sqlite` Store): one `Session` per chat, created on the first question; `restorable()` rebuilds the agent
  history from DB pairs user → non-empty, non-error answer (new messages excluded). Agent steps are a separate
  `steps` list (`chat:step`, upsert by `id`), not in `reasoning`: tool calls come from `createSession({onTool})`
  (`BaseAgent.onToolStart` → `running`, `onTool` → `ok`/`error`, same model call id; step ids are our own
  `t1, t2…` because model ids may be empty or repeat), `label`/`brief` from `lib/tools/brief.js`, result preview
  ≤ 1000 chars; sandbox/context notes come from the session `log` (`kind` tool there is ignored — CLI keeps its
  `[tool]` line). `answerStats()` — whole-answer seconds; tokens/tps of the **last** model request (like the CLI
  footer); context used/limit/% after the answer. DB v2 adds `messages.steps` (JSON, default `[]`) and
  `messages.stats` (JSON or NULL); `Store` returns them parsed. Answer text after a tool step starts on a new
  paragraph.
  `active` is cleared **before** `chat:done` (the window may send the next question right away), and the job's
  `.finally` deletes only its own controller.
- Projects (DB v4): `projects(id, title, archived, collapsed, settings, …)`; `folders.project_id` (FK `ON DELETE
  CASCADE`, one level, folders exist only inside a project); `chats.project_id` (`ON DELETE SET NULL`) and
  `chats.folder_id` (`ON DELETE SET NULL`): deleting a folder moves its chats to the project root, deleting a
  project deletes its folders and moves all its chats out of projects. Invariant `folder_id ⇒ project_id =
  folder.project_id` is kept by `Store.place()`. v4 turned v3 top-level folders into projects (same ids, chats to
  the project root). Only a **fresh** DB gets chat 0. Archived project/folder hides its content; restoring a chat
  whose project is archived moves it out of projects, whose folder is archived — to the project root; a folder
  cannot be restored while its project is archived. `ChatService` wraps `Store` CRUD and emits `chats:changed`
  after every change (and after send / done for order, auto-title, busy) — the window re-reads `tree()`
  `{projects, folders, chats, busy}`. `send()` auto-titles a chat still named `Новый чат` with no messages (first
  line, ≤ 60 chars) and unarchives it. `history()` overlays the in-memory `live` state of a streaming answer (DB is
  flushed only every 500 ms). `deleteChat()` aborts, awaits the chat's job, shuts its session down, then deletes.
  `Store.getMessage()` returns `null` for a missing id.
- Prompt parts (`lib/agent/prompts.js`, `PROMPT_PARTS` / `DEFAULT_PROMPTS`): keys `memory_header`, `memory_footer`,
  `tools`, `context`, `archive`, `docs`, `memory`, `sandbox`, `pandoc`, `summarize`; built-in texts stay in their
  modules (exported). Overrides: `BaseAgent.setPrompts()` (memory header/footer, tools, context, folder's
  summarize prompt), `ToolRunner.setPrompts()` (handler hints by `hintKey` — 4th arg of `addHandler`). The session
  gets only parts that differ from built-ins, so without own texts the system prompt is byte-identical (goldens).
- Context panel (step 47): `BaseAgent.contextMap()` → blocks `system|summary|user|call|result|answer` (id, label,
  tokens = JSON length / `charsPerToken`, + image tokens; `compacted` for stubs) + `limit/window/used/fold_at/fold_to/
  chars_per_token` + `totals` (requests incl. summary requests, prompt/completion tokens, model seconds);
  `onContext(cb)` before every request, after the answer and after a rollback. `ChatService`: `contexts` (last map per
  chat, dropped with the session), `startedAt`, `context(chatId)` → `{map, busySince}` (no session → `map: null`, no
  session is opened), event `chat:context`. Renderer `context.js` (`ctxPanel`, before `renderer.js`): scale = max(limit,
  sum), blocks ≥ 3 px (big ones shrink to keep the fill end), labels ≥ 14 px, live reasoning/answer from `chat:delta`
  (chars / `chars_per_token`, reset by each map); `localStorage` `agentAsk.contextPanel`; hidden with `.chat[hidden]`.
- Images (step 38): DB v5 `images` (BLOB of the re-encoded PNG, `description`, `status` pending|done|error|skipped,
  FK to chat and message, cascade). `gui/main/images.js` `createCodec(nativeImage)`: magic bytes PNG/JPEG only,
  ≤ 20 MB, decode → resize to ≤ 1568 px → `toPNG()` (drops metadata and trailing data); tests use a fake nativeImage.
  `ChatService.send(chatId, text, images)` normalizes all before writing (one bad file — nothing is saved).
  `generate()` → `_recognize()`: per image a tool-like step `describe_image` («Распознавание картинки»), request via
  `lib/agent/vision.js` `describeImage()` (non-stream, system prompt = prompt part `vision`) to `vision_model ??
  model`; the model needs `vision: true` in llm.json, else `skipped`. `withImages()` appends `imagesNote()` marks to
  the question; `BaseAgent.ask(text, onDelta, {images: AgentImage[]})` keeps them on the history message
  (`images` field, never sent as is): `apiMessages()` turns them into `image_url` parts; `_dropImages()` before
  each request removes images older than `setImageTurns(n)` questions (config `chat_image_turns`, default 3) and,
  when `contextUsed()` exceeds the fold threshold (`chat_fold_at`, else 0.6), all but the current turn's — the text
  mark stays. Estimates: `chars()` ignores `images`/`synthetic`, `imageTokens()` adds ⌈w/28⌉·⌈h/28⌉+2 per image
  (also subtracted before `_calibrate`). `read_image` (`lib/tools/image-tools.js`, handler `image.read`, only when
  `createSession({images})` — the window): `BaseAgent.attachImage()` → after the tool results a `synthetic` user
  message «[Картинка #N по запросу read_image]» with the image; source is limited to the chat's own images. `restorable()` rebuilds user turns with the marks.
  Renderer `images.js` (loaded before `renderer.js`): attachments, `chat.image(id)` → blob URL (CSP `img-src blob:`),
  `chat:image` updates the caption.
- Answer images (step 40): `show_image` (`image.show`, `ImageTools` with `sink`): bytes from
  `SandboxTools.readFile()` (path relative to the workspace or absolute inside it; no `..`) or from the project
  (realpath inside the root), ≤ 20 MB → `ChatService` sink → codec (re-encode) → `images` row with `message_id` =
  the assistant message, `description` = title, event `chat:attach`. Renderer: `withImageLinks()` turns
  `](image:N)` into `](#locai-image-N)` before Markdown (DOMPurify keeps fragment URLs), `placeImages()` swaps in
  blob URLs of this answer's images, the rest go to `.message-attachments`; CSP still `img-src 'self' blob:`.
- Profiles (`lib/app/profiles.js`, `Profiles`): base = `storage/{config,llm,docker,tool}.json` + built-in prompts
  (`{prompt, parts}`), read-only; own = `storage/profiles/<slug>/{config,llm,docker,prompts}.json` as RFC 7386 merge
  patches (`mergePatch` / `diffPatch`) and `tool.json` `{tools: {name: patch | full | null}}` (`applyTools` /
  `diffTools`: base order, new ones appended). `save()` validates by building the files into `buildDir/check`
  (`build()`) and reading them with `resolveSettings`, `ModelRegistry`, `ToolRegistry.validate` + checks of model,
  `vision_model` (needs `vision: true`), `reasoning`, `docker.default_profile`, prompts; empty patch → file removed.
  `config.js` `RESERVED` now also allows `vision_model` and `reasoning` in config.json (profile-only, CLI ignores
  them). Window: `gui/main/profiles.js` `profileView()` + IPC `profiles:get|save|clone|delete`;
  `gui/renderer/profiles.js` edits a copy of the profile in memory until «Сохранить».
- Profiles in properties (step 42): settings field `profile` (absent = base). `SettingsCatalog.info(slug)` /
  `config(slug)`: base → `load()`; own → `Profiles.config(slug, load())` = base config + profile config.json keys
  that differ from storage's + paths to the built files (`buildDir/s-<slug>/{config,llm,docker,tool,prompts}.json`).
  `ChatService.applyProfile(kind, id, slug)` replaces settings with `{profile}` (chat — session dropped);
  `saveSettings` keeps the stored profile; clients are cached per `profile|model|reasoning`. `storage/prompts.json`
  (`loadPrompts`, config `prompts_file`): base prompts over built-ins; `createSession` passes its parts that differ
  from built-ins (`ownParts`) under `opts.prompts`, so with built-in texts goldens stay byte-identical.
- Debug export: `ChatService.exportHistory(chatId)` → `sessionsDir/<id>.json` (`storage/sessions`), creating the
  session from the DB if needed; `BaseAgent.debugDump()` = next request (`apiMessages`, image data URLs shortened),
  tools, context estimate, archive (stored without images). Auto after each answer when `gui.debug_export`.
- Properties (`gui/main/settings.js`, `SettingsCatalog`): fields `prompt`, `prompts` (key → text, own parts only), `vision_model`,
  `tools_off`, `model`, `reasoning`
  (`reasoning_effort` level or `null` = as the model in llm.json; options carry each model's own level),
  `docker_profile`, `root`; the `settings` column (JSON) stores **only overrides** of the defaults (`DEFAULT_PROMPT`, all tools on,
  `ModelRegistry.selected()`, docker.json `default_profile`, `LOCAI_TOOLS_ROOT` / `tools_root` / cwd);
  `effective()` = defaults + overrides; `clean()` validates (known model/profile/tools, absolute existing dir) and
  drops values equal to defaults. Inheritance is a copy at creation (`createFolder` ← project, `createChat` ←
  folder or project). `ChatService.session()` builds the session from the chat's effective values: `apply(load(),
  model)` + `reasoning_effort` override (client cached per model + reasoning), `createSession({root, prompt,
  toolsOff, sandboxProfile})` → `ChatAgent(prompt)`,
  `ToolRunner.disable()` (hidden from `apiTools()`/hints, call → «отключён»), `SandboxTools.useProfile()` (default
  for `sandbox_start`, also its description). Saving chat properties drops the session (`stale` → after the running
  answer); history is restored from the DB. IPC `settings:get|save|pick-dir` (pick-dir — `dialog.showOpenDialog`).
- `gui/renderer/sidebar.js` — tree (projects under the nav item «Проекты», loose chats under «Чаты» — `.nav-group`
  with `+` on hover; archive section below), «…» menu (one `#menu`; items may be `{header}`, `{separator}`,
  `{checked}` radio, `{hint}`; delete confirm inside the menu, no native dialogs), inline rename (tree re-render is suspended while renaming —
  `chats:changed` would wipe the input), HTML5 drag and drop (`application/x-chat-id`, `[data-drop]` = `root` |
  `p:<id>` | `f:<id>`). `gui/renderer/settings.js` — properties page (`#settings-view` replaces `.chat`);
  the model button under the composer opens a model + reasoning menu (`openModelMenu` in `renderer.js`) that
  saves into the chat's properties. Classic
  scripts share globals with `renderer.js` (`openChat`, `currentChatId`, `onTreeChanged`, `openSettings`,
  `showChatView`); the open chat id is kept in `localStorage`. Events of other chats are ignored.
- `gui/renderer/` — StrataChat layout (change its look only on request). UI rules from the user: **no UI
  animations** (sidebar, scrolling, chevrons — instant; only the streaming text and its cursor are live);
  Markdown re-render ≤ every `renderIntervalMs` (config `gui_markdown_ms`, default 200, read once per window via
  IPC `app:ui-settings` → `uiSettings()` in `chat.js`; broken config.json → default). `gui_maximized` (default true) is
  read in `createWindow()` (`gui/main/main.js`) and applied as `win.maximize()` before `win.show()`; reasoning/agent steps are
  appended at once (reasoning into one text node). Auto-scroll: `follow` flag — off when the user moves the list
  up (`scrollTop` decreased), on at the very bottom (gap ≤ 2px) or by `scrollToBottom()`; growth handlers call
  `afterGrow()`, at most once per animation frame (no layout read per token). Earlier a per-chunk «< 40px from
  bottom» check pulled a dragged scrollbar thumb back down. Answer layout: steps → reasoning → `.message-meta`
  (stats) → text → status;
  code highlighting (`markdown.js`, highlight.js) only for **closed** fences (`token.closed` from `walkTokens`:
  closing ``` in `raw`) or with `{final: true}` (history, `chat:done`), cached (200 blocks); `--chat-scale` (1.2;
  `.messages` 864px, `.composer-area` 922px)
  scales chat/composer fonts; `#btn-scroll-down` visible only when the list overflows and is not at the bottom;
  `#notice` is kept hidden for future model/core notices; voice/mic buttons are disabled placeholders. Vendor
  libs (`marked`, `DOMPurify`, `highlight.min.js` + `highlight.css` from `@highlightjs/cdn-assets`) are copied by
  `postinstall` (`gui/scripts/vendor.js`, `gui/renderer/vendor/` is gitignored). Sandbox image sets
  `ELECTRON_SKIP_BINARY_DOWNLOAD=1` so `npm ci` there does not fetch Electron.
- Manual end-to-end check (not in `npm test`): Playwright `_electron` + `xvfb-run`, mock LLM via `LOCAI_BASE_URL`,
  isolated `XDG_CONFIG_HOME`, `LOCAI_TOOLS_ROOT`.

## Custom agents (agents/)

- `lib/agents/registry.js`: `listAgents(dir)` — subfolders with `agent.json` + `index.js`, sorted by name;
  `pickAgent(list, key)` — 1-based number or name; `loadAgent(info, ctx)` — `import(index.js)`, `new Default(ctx)`,
  requires `welcome()`/`run()`; `runAgent(agent)` — `welcome()` false → cancel, else `run()`, `shutdown?.()` always.
- `AgentContext`: `info`, `config`, `client`, `baseDir`, `io {ask, yes, say, log}`, `onDelta`, `signal`,
  `createSession(opts)` (= `lib/app/session.js` with `baseDir` filled in). The agent chooses tools (`toolsOff`),
  prompt, memory/sandbox; host does not write files for it.
- CLI: `cli/agents-command.js` (`AgentsCommand`: `list`, `choose`, `run`; codes 0 / 1 cancel or unknown / 130 Ctrl+C).
  REPL reads lines through ONE async iterator (`nextLine()`): with piped stdin `rl.question()` would miss lines
  already buffered by `for await`, so `/agents` dialog questions use the same iterator.
- mindmap: `scan.js` `scanProject(root)` (skips `.git`, `node_modules`, `vendor`, `dist`, `build`, `storage`, hidden
  dirs except `.github`; ≤ 20000 files) → languages, tree, manifests, entry candidates, routes, layers; `factsText()` ≤
  14000 chars. Session: tools on, memory off, sandbox off, write tools off (`memory_update`, `note`,
  `pandoc_convert`, `sandbox_*`, `show_image`); two asks — survey (entries, 1–3 call paths), write (fixed OVERVIEW
  sections); `unwrap()` strips a ```markdown fence; file + stamp line written by the agent.

### Chat working folder in the header (step45)

- `#chat-root` (right side of `.chat-header`): `showRoot(s)` from `updateModelName()` — the same `settings:get` call,
  so it refreshes on chat open, `chats:changed` and model menu saves. Path in an rtl span wrapped in LRM marks →
  ellipsis on the left. Click → `settings.pickDir(root)` → `settings.save('chat', id, {...values, root})`
  (`SettingsCatalog.clean` validates the folder; session becomes stale / is dropped as for any settings change).

### Window runs (Автоматизация, step44)

- DB v6: `chats.agent` (agent name, null — ordinary chat; agent chats are outside projects, `moveChat` refuses),
  `messages.actions` (JSON `[{label, text}]` — buttons under the answer). Project folder = `settings.root` of the chat.
- `ChatService.agents()` / `createAgentChat(name, root)` (absolute existing dir; greeting = `agent.greeting()` or
  title + description + root; actions = `agentOptions()`); `_host(chatId)` — `AgentHost` + `loadAgent()` with ctx:
  `host.context()` (io, getters `signal`/`onDelta` of the current turn) + config/client from chat settings, `root`,
  `createSession` (chat prompts / sandbox profile, `toolsOff` = chat ∪ agent, log/onTool → `sinks` → steps).
  `_dropSession` also closes the host (settings change, delete, shutdown).
- `generate()` for agent chats: `host.turn(question, out)` instead of `agent.ask`; `say` → own paragraph (and the
  next model content starts a new paragraph), `log` → note step; result = actions (question choices or options);
  error / stop → options again. No stats. Images refused.
- `AgentHost.turn`: answer a pending `io.ask` (resolve) or start `message(text)` (agent without `message()`: only
  «Запустить» → `welcome()` → `run()`). `_input()` ends the turn early with choices and keeps the agent's promise
  pending; `close()` rejects it.
- Renderer: `#section-automation` / `#automation-tree` (`c.agent`), modal `#run-modal` (pickDir), `.message-actions`
  (only the last message shows them), `send(preset)`. Events that arrive before `chat:send` returns the message id
  (fast agent turns) are remembered in `orphans` → `send()` reloads history. User messages render as Markdown
  (`renderMarkdown(text, {final: true, breaks: true})`).

## Verify edits (full list)

```bash
make check                                    # tsc by JSDoc + node --test spec/ — no model, no Docker
make tools | make llm | make sandbox          # quick, no network
node cli/locai.js --no-sandbox --no-tools hi  # [memory] line + system prompt build
node cli/locai.js pandoc check                # pandoc image / host
node cli/locai.js test chat_basic             # live model; sandbox_fib: model + Docker
# in a sandbox (network bridge): npm ci && npm run check  — timeout 600
```

`node cli/locai.js test` runs the agent tests from `storage/tests.json` (`requires: ["sandbox"]` → SKIP without
Docker); format in README §Тесты агента; report `storage/test-results/<Ymd-His-ms>.json`, exit 1 on failure.

## Code rules

- Layout: `lib/<area>/*.js` — core, no Electron, never prints (callbacks `onDelta`, `onTool`, `onNotice`, `log`);
  `cli/` — console only; `spec/*.test.js` — `node:test`. ES modules, JSDoc + `// @ts-check`, `tsc` must pass.
- All I/O is async; the agent loop is sequential. Cancellation via `AbortSignal` (`{signal}`): a cancelled answer
  ends the loop without running its tool calls. `history()` returns a copy; the archive stores copies.
- `lib/llm/client.js`: `node:http(s)` + `socks-proxy-agent` (not `fetch`: no SOCKS in undici); connect timeout on
  the socket, total timeout on the request; stream parsing in `consumeChunk()`/`parseSseLine()`.
- Strings in model-facing limits: `lib/support/text.js` — `len`/`sub` in code points (emoji = 1, not 2), `trim`
  on ASCII whitespace only, `WS` = ASCII `\s`, `phpJsonLength()` = request size as JSON with `\/` and `\u2028`
  escaped. This keeps `contextUsed()` (and the moments of compaction/folding/limits) as they were in the PHP
  agent; do not replace with `.length`. Byte limits via `Buffer.byteLength`. Invalid UTF-8 in command output →
  `U+FFFD`.
- **Golden files** `spec/golden/*.json` pin what the model sees: system prompt, tool descriptions, hints, tool
  answers, docker/pandoc calls, test-runner requests (`spec/*-golden.test.js`, `spec/test-runner.test.js`,
  helper `spec/helpers/golden.js`). They were recorded while Node matched the PHP agent byte for byte. A text
  change for the model breaks them on purpose: if intended — `make golden` (= `UPDATE_GOLDEN=1 npm test`) and
  review/commit the diff of `spec/golden/` (the Strata prefix cache and model behaviour depend on these texts).
  Normalize paths, random ids, uid, time before `golden()`.
- Tests must not depend on texts of external programs (system language, version: `ls` says «невозможно получить
  доступ» in ru_RU; `file`, `rg` output differs) — assert codes, program names, ASCII paths. Tests that need a
  program skip without it (`search` without `rg`).
- Test doubles: `spec/helpers/mock-llm.js` — scripted OpenAI-compatible server (`queue`, `route(body)` answers
  matching requests first, e.g. fold summaries; `requests`); `socks5.js` — minimal SOCKS5 server;
  `spec/fixtures/fake-docker.js` (first in `PATH` via `helpers/fake-docker.js`) — containers as folders, `exec`
  and `run` executed for real with container paths remapped, every call logged (args, stdin, compose); failure
  modes `FAKE_DOCKER_DOWN`, `FAKE_DOCKER_NO_IMAGE`, `FAKE_DOCKER_UP_FAIL`, image programs from
  `FAKE_DOCKER_IMAGE_PATH`; `fake-pandoc.js` — pandoc/weasyprint (`FAKE_PANDOC_FAIL=1|124|empty`). Scenario
  tests first assert that the scenario really succeeds. Real Docker (network, limits) and the outer `docker run`
  timeout (+30 s → `docker rm -f`) are checked by hand.
