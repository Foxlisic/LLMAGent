# MEMORY.md — самодокументация проекта (для быстрого восстановления контекста)

> Читать этот файл первым после долгого перерыва: он даёт карту проекта, ключевые
> константы, инварианты безопасности и очередь улучшений. Подробности — в `README.md`.
> Файл обновляем в конце каждой сессии правок (раздел «Журнал»).

## 1. Что это

`Template/BaseModel` — заготовка PHP-агентов **LocAI**: клиент OpenAI-совместимого API
(Strata / Ollama / vLLM / llama.cpp / OpenAI / OpenRouter), базовый класс агента с циклом
инструментов, инструменты чтения файлов проекта и песочница в Docker.

Зависимости: только **PHP 8.1+** и расширение **`curl`**. `composer.json` нет, автозагрузка своя.
Рекомендуется также `pcntl`/`posix` (сигналы, остановка песочниц) — без них работает, но хуже.
Docker + Docker Compose v2 нужен только для песочниц и sandbox-тестов.

Единственная точка входа — `bin/chat.php` (в нём же диспетчер всех подкоманд CLI).
Файл справки называется **`README.md`** (не `readme.md`).

## 2. Быстрый запуск / проверка

```bash
php bin/chat.php --models                 # список моделей на сервере выбранной
php bin/chat.php "вопрос"                # один вопрос, поток
php bin/chat.php                         # диалог: /help, /reset, /exit
php bin/chat.php --root=/path "вопрос"   # инструменты работают в /path
php bin/chat.php --no-tools / --no-sandbox / --no-think / --model=NAME
php bin/chat.php llm | llm use NAME      # модели
php bin/chat.php tools list|add|edit|remove|enable|disable
php bin/chat.php sandbox build|start|exec|put|export|list|stop|cleanup
php bin/chat.php test --list | test [NAME...]
```

Проверка синтаксиса после правок (быстро, без модели):

```bash
for f in $(find src bin -name '*.php'); do php -l "$f" >/dev/null || echo "SYNTAX $f"; done
```

`php -l bootstrap.php config.php bin/chat.php` — тоже. Полные проверки (`test`) требуют живой
модели, а sandbox-тесты — ещё и Docker.

## 3. Карта файлов

| Путь | Роль |
|---|---|
| `bootstrap.php` | автозагрузка `LocAI\*` → `src/<Namespace>/<Class>.php`; возвращает массив из `config.php`. Проверяет PHP 8.1+ и curl |
| `config.php` | общие настройки (пути к `storage/*.json`, таймауты, контекст, `allowed_commands`) |
| `bin/chat.php` | CLI: разбор `--flags` и подкоманд, вывод потока/инструментов, сигналы, статистика |
| `src/Llm/Client.php` | curl-клиент `/v1/models`, `/v1/chat/completions`; `chat()` и `stream()` (SSE), разбор кусков, склейка tool_calls |
| `src/Llm/Response.php` | итог запроса: `content`, `reasoning`, `finishReason`, `toolCalls`, `usage`, `seconds`; `toMessage()` |
| `src/Llm/ModelRegistry.php` | чтение `storage/llm.json`, выбранная модель в `storage/config.json`, `apply()` → конфиг клиента, env-переопределения |
| `src/Llm/LlmException.php` | ошибки LLM (текст показывается пользователю) |
| `src/Agent/BaseAgent.php` | системный промпт + история + цикл инструментов + учёт контекста и лимитов |
| `src/Agent/ChatAgent.php` | пример агента; `USAGE`/`usage()`/`usageHint()` — справка CLI в консоли |
| `src/Tools/ToolRegistry.php` | `storage/tool.json`: загрузка, `validate()`, `save()`, `remove()`, `setEnabled()`, `apiTools()` |
| `src/Tools/ToolRunner.php` | выполнение вызова: параметры, пути, `exec` без shell, таймаут, обрезка, `addHandler()` |
| `src/Tools/SandboxTools.php` | обработчики `sandbox.*` для модели + подсказка в системный промпт (`HINT`) + `shutdown()` |
| `src/Tools/ToolFailure.php` | ошибка инструмента: текст уходит **модели**, не пользователю |
| `src/Sandbox/SandboxManager.php` | Docker: профили, build, start (compose+копия проекта), exec, putFile, listFiles, readFile, stop, cleanup, list |
| `src/Sandbox/ProjectExporter.php` | перенос из песочницы в проект: только добавление/замена, проверки путей, атомарная запись |
| `src/Sandbox/SandboxException.php` | ошибки песочницы |
| `src/Support/Process.php` | `Process::run()` (argv без shell, таймаут, лимит вывода) и `Process::passthru()` |
| `src/Cli/LlmCommand.php` | `llm`, `llm use NAME` |
| `src/Cli/ToolsCommand.php` | `tools ...` (вопрос-ответ-редактор) |
| `src/Cli/SandboxCommand.php` | ручные песочницы |
| `src/Cli/TestCommand.php` | `test`, отбор по именам, цветной вывод, отчёт |
| `src/Testing/TestRunner.php` | прогон теста: фикстура, агент, `expect`-проверки, очистка |
| `storage/llm.json` | модели (`{"models": {name: {...}}}`) |
| `storage/config.json` | `{"model": "strata"}` — выбранная модель |
| `storage/tool.json` | инструменты (`{"tools": [...]}`) |
| `storage/docker.json` | правила песочниц (`profiles.php`) |
| `storage/tests.json` | тесты агента (`{"tests": [...]}`) |
| `storage/sandboxes/<id>/docker-compose.yml` | состояние запущенных песочниц (в `.gitignore`) |
| `storage/test-results/<дата>.json` | отчёты тестов (в `.gitignore`) |
| `docker/php/Dockerfile` | образ песочницы
| `test/` | пустая папка (зарезервирована под офлайн-тесты — см. §10, пункт B3) |

Строк PHP: ~3650 (самое большое: `SandboxManager` 522, `ToolRunner` 340, `Client` 283,
`SandboxTools` 268, `ToolRegistry` 252, `BaseAgent` 248).

## 4. Основной поток (кто кого зовёт)

```
bin/chat.php
  └ require bootstrap.php → config (массив)
  ├ подкоманды: sandbox → SandboxManager+SandboxCommand
  │             tools   → ToolRegistry+ToolsCommand
  │             llm     → ModelRegistry+LlmCommand
  │             test    → TestRunner+TestCommand
  └ диалог:
      ModelRegistry::apply(config, --model)      // llm.json + env → конфиг клиента
      new Llm\Client(config)
      new ChatAgent(client) -> setContext() -> useTools(ToolRunner, max_tool_steps)
      ToolRegistry (tool.json) → ToolRunner(root, timeout)
          ToolRunner::addHandler('sandbox.*') ← SandboxTools(SandboxManager, root, log)
      agent->ask(text, onDelta)
          BaseAgent::ask(): цикл
            messages() = system(+TOOLS_HINT + hints()) + history
            client->stream()/chat()
            есть tool_calls → runTool() → ToolRunner::run() → результат в историю
            нет tool_calls → ответ в историю, возврат Response
      SandboxTools::shutdown() через register_shutdown_function + pcntl-сигналы
```

Ошибки: `ToolFailure` → текст в историю для модели; `LlmException`/`SandboxException`/
`RuntimeException`/`InvalidArgumentException` → `STDERR` и `exit(1)` в `bin/chat.php`.

## 5. Ключевые константы и лимиты (менять осознанно)

| Где | Что | Значение |
|---|---|---|
| `config.php` | `connect_timeout` / `timeout` | 5 / 600 с |
| `config.php` | `context_tokens` / `context_fill` | 128000 / 0.8 (в `llm.json` важнее) |
| `config.php` | `tool_timeout` | 20 с на вызов |
| `config.php` | `max_tool_steps` | 32 раунда на вопрос (в `BaseAgent` дефолт 8) |
| `config.php` | `allowed_commands` | `rg cat head tail wc ls file` — только чтение |
| `config.php` | `tools_root` | `LOCAI_TOOLS_ROOT` или `getcwd()`; перебивается `--root` |
| `BaseAgent` | `TOOL_RESERVE_TOKENS` | 2000 токенов резерва |
| `BaseAgent` | `charsPerToken` | оценка 3.0, калибруется по `usage.prompt_tokens` (1.5…6.0) |
| `BaseAgent` | `LIMIT_NOTES` | текст «инструменты закрыты» для лимитов `steps` / `context` |
| `ToolRegistry` | `DEFAULT_MAX_OUTPUT` | 8000 символов |
| `ToolRunner` | обрезка | по границе строки + пометка «Сузь запрос» |
| `SandboxManager` | `LABEL`, `PROJECT_MOUNT` | `locai.sandbox`, `/project` (ro) |
| `SandboxManager` | id / имя контейнера | `^[a-f0-9]{6}$`, `locai-sb-<id>` |
| `docker.json` | `max_containers` | 1 |
| `docker.json` | память / cpu / pids | 512m без swap / 1 / 128 |
| `docker.json` | `exec_timeout` / `exec_timeout_max` | 30 / 120 с |
| `docker.json` | `put_max_bytes` | 1 MiB |
| `docker.json` | `export_max_files` / `export_max_bytes` | 300 / 10 MiB |
| `SandboxTools` | `STDERR_CHARS` | 2000 симв. stderr модели |
| коды выхода в песочнице | 124 = таймаут `timeout`, 137 = убит (таймаут или OOM → `killed`) |

## 6. Конфигурация моделей (`storage/llm.json`)

Поля модели: `description`, `api` (пока только `openai`), `base_url` (без `/v1`),
`model` (`null` → первая из `/v1/models`), `api_key_env` (рекомендуется) / `api_key`,
`stream`, `options` (`temperature`, `max_tokens` или `max_completion_tokens`, ...),
`headers`, `context_tokens`, `timeout`, `connect_timeout`.

Приоритет значений: `LOCAI_BASE_URL` / `LOCAI_MODEL` / `LOCAI_API_KEY` > модель из `llm.json` >
`config.php`. Если `api_key_env` задан, а переменной нет — `ModelRegistry::apply()` сразу бросает
`LlmException` с именем переменной.

Сейчас описаны: `strata` (127.0.0.1:8081, `qwen3.8-flash-next-iq3_xxs`, выбрана),
`ollama` (127.0.0.1:11434, qwen3:8b), `openai` (ключ `OPENAI_API_KEY`).

## 7. Инструменты (`storage/tool.json`)

Активные по умолчанию: `search` (rg), `read_file` (cat, `max_file_bytes` 32768),
`head_file`, `tail_file`, `count_lines` (wc), `list_dir` (ls), `file_type` (file),
`sandbox_start`, `sandbox_exec`, `sandbox_stop`, `sandbox_put_file`, `sandbox_run`, `sandbox_export`.

Формат: `name`, `description`, `disabled`, `command` (argv; `{param}` — подстановка) **или**
`handler` (встроенный: `sandbox.start|exec|stop|put_file|run|export`), `params`
(`type`: `string|integer|path`, `required`, `default`), `max_output_chars`, `max_file_bytes`.

Правила `ToolRegistry::validate()`: имя `^[a-z][a-z0-9_]{1,40}$`; описание обязательно;
`command` и `handler` взаимоисключающи; каждый `{...}` в команде обязан иметь параметр и
наоборот; программа — из `allowed_commands`; `max_output_chars >= 100`.

Инструменты с `handler` доступны модели только если обработчик зарегистрирован
(`ToolRunner::names()`), их описание/включение правится через `tools`, команда — нет.

## 8. Песочница

- `compose`-файл генерируется менеджером (JSON как YAML) в `storage/sandboxes/<id>/`;
  опасные опции неоткуда взяться: `cap_drop: ALL`, `no-new-privileges`, `init: true`,
  `command: sleep infinity`, пользователь `sandbox` (uid 1000), проект только чтением в `/project`,
  копируется `tar|tar` в `/tmp/workspace` (исключения `copy_exclude`).
- Состояние — в метках Docker (`locai.id/profile/php/network/project/workspace/owner/started`),
  отдельного state-файла нет; поэтому `list`/`stop` работают из любого процесса.
- `owner = pid` агента → `cleanup()` удаляет осиротевшие (проверяет `/proc/<pid>/cmdline` на `php`);
  `owner = 0` (запущено через `sandbox start`) автоматом не трогается.
- Модель видит только песочницы своего сеанса (`SandboxTools::$started`); `id` можно не указывать,
  если она одна.
- `sandbox_export` = единственный способ изменить файлы проекта: без удалений, без симлинков,
  без `..`/абсолютных путей, лимиты проверяются до первой записи, запись атомарная
  (`<target>.locai-<hex>.tmp` + `rename`), права существующего файла сохраняются, одинаковые
  файлы не перезаписываются.
- Если часть файлов не скопировалась (нет прав на чтение у uid 1000) — предупреждение в лог и в
  ответ модели (`copyWarnings`).
- Страты/заметка: Strata слушает `127.0.0.1`, из контейнера недоступна при сети `none`.

## 9. Тесты агента (`storage/tests.json`)

10 тестов: `chat_basic`, `search_class`, `read_small_file`, `big_file_fallback`,
`project_update`, `project_no_delete`, `sandbox_fib`, `sandbox_sqlite`, `sandbox_no_network`,
`sandbox_timeout`. Каждый — новый агент с чистой историей; `requires: ["sandbox"]` → SKIP без Docker.

Формат: `name`, `description`, `prompt`, `system?`, `options?`, `requires?`, `max_tool_steps?`,
`files?` (текст или массив частей; `{"repeat": "... {n} ...", "times": N}`), `project_root?`
(осторожно: реальный корень), `expect`: `answer_contains`, `answer_not_contains`, `answer_regex`,
`tools_called` (`"a|b"` = хотя бы один), `tools_not_called`, `max_tool_calls`, `max_seconds`,
`sandbox_stopped`, `files_unchanged`, `files_contain`, `files_exist`.

Фикстура — временная папка `locai-test-*` в `sys_get_temp_dir()` с `chmod 0755` (иначе контейнер
не прочитает), удаляется только своя папка. Отчёт — `storage/test-results/<Ymd-His-ms>.json`,
код выхода 1 при провале.

## 10. Инварианты (не нарушать при правках)

1. Системный промпт и состав инструментов постоянны между запросами и идут первыми —
   иначе рвётся переиспользование KV-контекста (REUSED) на Strata.
2. `reasoning` в историю не кладём (экономия контекста).
3. Инструменты: без shell (`proc_open` argv), только `allowed_commands`, пути строго внутри
   корня (`realpath` + префикс), лимиты вывода/размера, таймаут.
4. Модель не может удалить файл проекта; удаление — только списком в ответе пользователю.
5. Ошибки инструментов — текст для модели + подсказка «Другие инструменты: ...».
6. После лимита шагов/контекста инструменты не предлагаются; если модель всё равно просит
   инструмент (Qwen пишет `<tool_call>`), ответ помечается `finishReason: tool_limit`.
7. Неудачный вопрос полностью вырезается из истории (`array_splice($this->history, $mark)`).
8. Песочницы сеанса останавливаются при любом выходе (`register_shutdown_function` + сигналы).
9. Любые пути от модели нормализуются; `..`, `\`, NUL, абсолютные — отказ.
10. Файлы состояния (`.gitignore`): `storage/sandboxes/`, `storage/test-results/`.

## 11. «Хочу изменить X → куда смотреть»

| Задача | Файл/место |
|---|---|
| Добавить/изменить инструмент | `storage/tool.json` + `src/Cli/ToolsCommand.php`; валидация — `ToolRegistry::validate()` |
| Новый встроенный обработчик | `ToolRegistry::HANDLERS` + `SandboxTools::register()` (или свой `addHandler`) + запись в `tool.json` |
| Новая модель/протокол | `ModelRegistry` (поля, `apply()`), `Client` (запросы), при другом протоколе — новый адаптер |
| Промпт/цикл агента, учёт контекста | `src/Agent/BaseAgent.php` (`TOOLS_HINT`, `LIMIT_NOTES`, `ask()`, `calibrate()`) |
| Текст справки в чате | `src/Agent/ChatAgent.php::USAGE` |
| Флаги/вывод CLI, статистика | `bin/chat.php` |
| Правила Docker, лимиты песочниц | `storage/docker.json` + `SandboxManager::compose()`, `pick()`, `exec()` |
| Безопасность переноса в проект | `src/Sandbox/ProjectExporter.php` (`checkTarget`, `write`, `normalize`) |
| Запуск внешних процессов | `src/Support/Process.php` |
| Тесты агента | `storage/tests.json` + `src/Testing/TestRunner.php::check()` |

## 12. Очередь самоулучшений (найдено при обходе проекта)

Блокеры / баги:
- **B1. Сеть `bridge` описана, но запрещена.** В `tool.json` у `sandbox_start` описание обещает
  `bridge`, а `docker.json → network_allowed: ["none"]`; `pick()` отклонит. Либо добавить
  `"bridge"` в `network_allowed`, либо убрать упоминание из описания/README.

Долг:
- **B2. Нет офлайн-тестов кода.** `test/` пуста; все тесты гоняются на живой модели. Стоит добавить
  простые PHP-тесты без LLM/Docker: нормализация путей и отказ `..`/симлинков (`ProjectExporter`),
  `ToolRegistry::validate()`, `ToolRunner::resolvePath()/truncate()`, `ModelRegistry::apply()`
  с env-переопределениями, разбор SSE (`Client::consumeChunk`) на фиксированных чанках.
- **B3. История не ужимается.** `BaseAgent` только перестаёт предлагать инструменты; длинные
  сеансы не сжимаются и не обрезаются. Варианты: скользящее окно, свёртка старых шагов,
  удаление старых `role: tool` при сохранении последних N.
- **B4. Нет `composer.json`/PSR-4** (автозагрузка своя) — мешает IDE и сторонним тестам; можно
  добавить `composer.json` с `autoload.psr-4` без изменения рантайма.
- **B5. Запись `storage/config.json` не атомарна** (`file_put_contents`), в отличие от `tool.json`
  (tmp + rename). Мелочь, но единообразие полезно.
- **B6. Нет команды `llm add`** — модель добавляется только правкой `llm.json` вручную.
- **B7. Остатки временных файлов экспорта.** При неудачном `rename` `ProjectExporter` удаляет
  `.tmp`, но при падении процесса между `file_put_contents` и `rename` в проекте может остаться
  `*.locai-*.tmp`; стоит чистить при старте и/или добавить в `.gitignore`.
- **B8. `max_tokens` vs `max_completion_tokens`.** В `Client::payload` дефолты включают
  `max_tokens`; для новых моделей OpenAI нужен `max_completion_tokens` (сейчас только через
  `options` в `llm.json`) — можно нормализовать по флагу модели.
- **B9. Нет `LICENSE`** и короткого раздела «как подключить своего агента» в README есть,
  но нет описания расширяемости инструментов/агентов в `MEMORY`-стиле.

## 13. Как проверять правки

1. `php -l` по всем `*.php` (см. §2) — всегда.
2. `php bin/chat.php tools list` / `llm` / `sandbox list` — быстрые проверки без сети.
3. `php bin/chat.php test chat_basic` — нужна живая модель; `test sandbox_fib` — модель + Docker.
4. Правки песочницы/экспорта проверять в самой песочнице (`sandbox_run`), затем
   `sandbox_export` и `git diff`.
5. После любой правки — дописать строку в §14.

## 14. Журнал изменений (дописывать сверху вниз, дата — что сделано — проверка)

- 2026-12-02 — создан `MEMORY.md` (обход проекта, карта файлов, константы, инварианты, очередь B1…B10).
  Проверка: `php -l` всех файлов — 0 ошибок; найдены расхождения B1 (`bridge`).
