# Template/BaseModel

Заготовка для PHP-агентов LocAI: клиент OpenAI-совместимого API Strata и базовый класс агента.
Без зависимостей: PHP 8.1+ и расширение `curl`.

## Состав

| Файл | Что делает |
|---|---|
| `config.php` | общие настройки: таймауты, контекст, инструменты, пути к файлам `storage/` |
| `storage/llm.json` | модели: Strata, Ollama, OpenAI и любые OpenAI-совместимые — адреса, ключи, параметры |
| `storage/config.json` | какая модель из `llm.json` выбрана по умолчанию |
| `src/Llm/ModelRegistry.php`, `src/Cli/LlmCommand.php` | выбор модели, `llm` / `llm use NAME` |
| `bootstrap.php` | автозагрузка `LocAI\*` из `src/`, возвращает конфиг |
| `src/Llm/Client.php` | `/v1/models`, `/v1/chat/completions`: `chat()` — ответ целиком, `stream()` — потоком (SSE) |
| `src/Llm/Response.php` | итог запроса: текст, размышления, tool_calls, usage, время |
| `src/Agent/BaseAgent.php` | системный промпт + история + цикл вызова инструментов; от него наследуются агенты |
| `src/Agent/ChatAgent.php` | пример агента — простой диалог |
| `src/Agent/ProjectMemory.php` | память проекта `MEMORY.md`: читается при старте и дописывается к системному промпту |
| `src/Agent/ContextCompactor.php` | сжатие истории: увиденные большие результаты инструментов заменяются пометками |
| `src/Tools/DocTools.php` | `doc_outline` / `doc_section` — чтение `.md` по разделам вместо целиком |
| `src/Tools/PandocTools.php` | `pandoc_convert` — конвертация `.md` в PDF/HTML (pandoc на хосте) |
| `src/Cli/PandocCommand.php` | `pandoc check` — что установлено: pandoc, PDF-движок, стили, форматы |
| `storage/pandoc.css` | стили, которые инструмент подключает к pandoc (`--css`) |
| `JOURNAL.md` | журнал изменений: дата — что сделано — как проверено; в память не входит, читается инструментами |
| `ISSUE.md` | открытые задачи, баги, идеи (раздел «Open»); в память не входит; модель пишет туда через `memory_update` |
| `INTERNALS.md` | подробности для правок кода (все константы и лимиты, устройство песочницы, pandoc, полный список проверок); в память не входит |
| `src/Tools/ToolRegistry.php` | инструменты из `storage/tool.json`: проверка, сохранение, описание для API |
| `src/Tools/ToolRunner.php` | выполнение вызова: пути только внутри корня, без shell, таймаут, лимиты вывода и размера файла |
| `src/Tools/SandboxTools.php` | инструменты песочницы для модели: `sandbox_start/exec/stop`, остановка при выходе |
| `src/Sandbox/SandboxManager.php` | песочницы в Docker по правилам `storage/docker.json` |
| `src/Cli/ToolsCommand.php` | `tools list/add/edit/remove/enable/disable` |
| `src/Cli/SandboxCommand.php` | `sandbox build/start/exec/list/stop` |
| `src/Testing/TestRunner.php`, `src/Cli/TestCommand.php` | тесты агента из `storage/tests.json` |
| `storage/tool.json` | сохранённые инструменты: `search` (rg) и `read_file` (cat) |
| `bin/chat.php` | проверка из консоли |

## Node.js (перенос с PHP)

Агент переезжает на Node.js: одно ядро (`lib/`) для консоли (`cli/locai.js`) и GUI на Electron
(LocAI/StrataChat). Перенос идёт по шагам, PHP-версия остаётся рабочей, пока Node не догонит её по тестам;
новые функции на это время в PHP не добавляются. План и состояние — `ISSUE.md` § Перенос на Node.js,
правила переноса — `INTERNALS.md` § Node port.

Требования: **Node.js 22+** (Electron 45 несёт Node 22). Модули ES (`"type": "module"`), обычный JS с
проверкой типов по JSDoc (`// @ts-check`, `npm run typecheck`) — без шага сборки. Внешняя зависимость
рантайма одна: `socks-proxy-agent` (SOCKS5-прокси для запросов к модели).

```bash
npm ci                          # или make node-install
npm run check                   # проверка типов + тесты spec/ (без модели и Docker); make node-check
node cli/locai.js llm           # модели из storage/llm.json (те же файлы, что у PHP)
node cli/locai.js config        # настройки: значение, откуда взято, пояснение
node cli/locai.js tools list    # инструменты (add | edit | remove | enable | disable — как в PHP)
node cli/locai.js "вопрос"      # агент: один вопрос; без аргументов — диалог; make node-chat
node cli/locai.js --root=DIR --no-memory "вопрос"   # флаги как у PHP: --root, --no-tools, --no-memory, --model
```

**Настройки Node-версии — в `storage/config.json`** (а не в коде): таймауты, контекст, прокси, сжатие и
сворачивание, разрешённые программы, память, pandoc (`pandoc_*`). Схема — тип, значение по умолчанию и
пояснение каждой настройки — в `config.js` (`SETTINGS`); нет ключа в файле — берётся значение по
умолчанию, неизвестный ключ или неверный тип — ошибка при старте со списком всех проблем. Там же поле
`"model"` — выбранная модель (`llm use NAME`). PHP-версия по-прежнему читает свой `config.php` и из
`config.json` берёт только `"model"`; пока она жива, меняйте значения в обоих местах.

Подробно о каждом шаге переноса и улучшений — в `doc/` (`doc/README.md` — оглавление).

Сейчас перенесено:
- шаг 1 — `lib/llm/`: клиент OpenAI-совместимого API (поток SSE, склейка tool_calls, `reasoning_content`,
  серверы без потока, SOCKS5 с логином, отмена через `AbortSignal` — будущая кнопка «Стоп»), реестр моделей,
  ответ; CLI: `llm [use NAME]`, `--models`, вопрос, диалог без инструментов (`/help`, `/reset`, `/exit`;
  Ctrl+C во время ответа прерывает ответ);
- шаг 2 — настройки в `storage/config.json` + `config`; `lib/tools/`: реестр `tool.json`, запуск
  инструментов (без shell, пути внутри корня, лимиты, обрезка), команда `tools`; `lib/support/process.js`;
  тесты сверки с PHP (`spec/parity.test.js`: описания инструментов и ответы на вызовы совпадают);
- шаг 3 — `lib/agent/`: агент (цикл с инструментами, лимиты, оценка контекста, сжатие, сворачивание,
  архив `#N`, память проекта), `doc_outline`/`doc_section`, `memory_update`, `note`, `read_chat_message`,
  `search_chat`; консольный диалог — полноценный агент. Сверка с PHP: системный промпт, оценка контекста,
  сжатие, сводка, правки памяти совпадают (`spec/agent-parity.test.js`). Новое: отмена ответа (`{signal}`,
  Ctrl+C) — вызовы инструментов из прерванного ответа не выполняются;
- шаг 4 — `lib/sandbox/`: песочница в Docker (запуск, команды, запись файлов, перенос в проект без удалений),
  инструменты `sandbox_*` в диалоге (`--no-sandbox` — без них; песочницы сеанса останавливаются при выходе),
  команда `node cli/locai.js sandbox build|start|exec|put|export|list|stop|cleanup` — как в PHP. Сверка с
  PHP на подставном docker: ответы инструментов и вызовы docker совпадают (`spec/sandbox-parity.test.js`);
- шаг 5 — `pandoc_convert` (`lib/tools/pandoc-tools.js`: одноразовый контейнер или pandoc хоста, те же правила)
  и `node cli/locai.js pandoc check`. Сверка с PHP на подставных pandoc и docker: ответы, аргументы pandoc и
  `docker run`, `check()` и файлы проекта совпадают (`spec/pandoc-parity.test.js`);
- шаг 6 — тесты агента на модели: `node cli/locai.js test [NAME ...] [--list]` (`lib/testing/`), те же
  `storage/tests.json` и отчёты в `storage/test-results/`. Сверка с PHP на имитации модели: результаты,
  проверки, ход прогона и запросы к модели совпадают (`spec/test-runner.test.js`).

- шаг 6, часть 2 — в образе песочницы есть Node.js 22 и npm: модель может проверить JS-проект (в том числе
  сам LocAI) командами `npm ci` (сеть `bridge`) и `npm run check`. Нужна пересборка образа (`sandbox build`).

Node-версия умеет всё, что PHP. Осталось: сверка на настоящей модели и удаление PHP (`ISSUE.md` § Перенос
на Node.js).

Отличия от PHP: пароль прокси нигде не показывается (`user:***`), `stream()`/`chat()` принимают
`{signal}` для отмены.

## Проверка

```bash
php bin/chat.php --models            # должна показаться qwen3.8-flash-next-iq3_xxs
php bin/chat.php "Привет, кто ты?"   # ответ потоком
php bin/chat.php                     # диалог (/help — справка, /reset — очистить историю, /exit — выход)
php bin/chat.php --root=/path/to/project "Где объявлен класс Client?"   # с инструментами
php bin/chat.php --no-tools "..."    # без инструментов
php bin/chat.php --no-memory "..."  # без памяти проекта (MEMORY.md)
php test/project_memory.php && php test/sandbox_network.php && php test/context_compaction.php   # офлайн
php test/pandoc_tool.php                # офлайн-тест конвертации (на подставном pandoc, без сети)
php bin/chat.php pandoc check           # что установлено на хосте: pandoc, PDF-движок, стили
```

## Makefile

Быстрый доступ к частым командам (цели и их описания — в шапке `Makefile` и через `make help`;
переменные: `Q=`, `MODEL=`, `ROOT=`, `NAME=`, `ID=`, `SRC=`, `DEST=`, `CMD=`, `NAMES=`, `PHP=`, `NET=`):

| Цель | Что делает |
|---|---|
| `make` / `make chat` | диалог (`make chat Q="вопрос" MODEL=ollama ROOT=/путь`) |
| `make once Q="..."` | один вопрос без диалога |
| `make chat-nt` / `make chat-nm` | без инструментов / без памяти проекта |
| `make models` | модели на сервере выбранной модели (`--models`) |
| `make llm` / `make llm-use NAME=x` | список из `storage/llm.json` / выбрать модель по умолчанию |
| `make tools` | редактирование инструментов: `tools list\|add\|edit NAME\|remove NAME\|enable NAME\|disable NAME` |
| `make sandbox` / `sandbox-up` / `sandbox-build` | список песочниц / запустить / собрать образ |
| `make sandbox-exec ID=x CMD="php -v"` | команда внутри песочницы |
| `make sandbox-export ID=x SRC=... DEST=...` | перенести файл из песочницы в проект |
| `make sandbox-stop ID=x` / `sandbox-cleanup` | остановить песочницу / убрать сирот и отчёты |
| `make test [NAMES="a b"]` / `test-list` / `test-chat` | тесты агента на модели |
| `make lint` / `offline` / `check` / `all` | `php -l` / офлайн-тесты / офлайн + `tools list` / всё, что не требует модель и Docker |
| `make node-install` / `node-check` / `node-chat` / `node-test` | Node: `npm ci` / типы + тесты `spec/` / агент / тесты агента на модели |
| `make clean` | удалить `storage/sandboxes`, `storage/test-results` |
| `make pack [OUT=папка]` | архив проекта `../<папка>-<ГГГГММДД-ЧЧММ>-<коммит>.tgz` для Claude: без `.git`, `.idea`, `vendor`, `.env`, runtime; внутри `REVISION` — коммит и его дата, ветка, время упаковки, незакоммиченные файлы |
## Команды диалога

В режиме диалога (`php bin/chat.php` без вопроса) строки, начинающиеся с `/`, модель не передаются:

| Команда | Что делает |
|---|---|
| `/help`, `/?` | краткая справка: команды диалога и запуск подкоманд CLI |
| `/reset` | очистить историю (системный промпт, память проекта и инструменты остаются) |
| `/exit`, `/quit` | выйти; песочницы сеанса останавливаются |

Текст справки — `ChatAgent::usage()`, одна строка-подсказка в приветствии — `ChatAgent::usageHint()`.

## Модели

Модели описаны в `storage/llm.json`, выбранная по умолчанию — в `storage/config.json`.

```bash
php bin/chat.php llm                  # список, * — выбранная; видно, задан ли ключ
php bin/chat.php llm use openai       # выбрать по умолчанию (пишет config.json)
php bin/chat.php --model=ollama "..." # разово другая модель
```

```json
"openai": {
    "description": "OpenAI API",
    "api": "openai",
    "base_url": "https://api.openai.com",
    "model": "gpt-5.6-sol",
    "api_key_env": "OPENAI_API_KEY",
    "stream": true,
    "context_tokens": 128000,
    "timeout": 300,
    "headers": {},
    "options": {}
}
```

- `api` — пока только `openai`: любой OpenAI-совместимый `/v1/chat/completions` (Strata, Ollama, vLLM,
  llama.cpp, OpenAI, OpenRouter и т.п.). Другие протоколы — отдельным адаптером, когда понадобятся.
- `base_url` — без `/v1`. `model: null` — первая модель из `/v1/models`.
- Ключ: `api_key_env` — имя переменной окружения (рекомендуется); `api_key` — прямо в файле (тогда не
  коммитьте `llm.json`). Если переменная не задана, агент сразу скажет об этом.
- `stream: false` — для серверов без потоковой выдачи: агент делает обычный запрос, ответ приходит целиком.
- `options` — поля запроса по умолчанию. Для новых моделей OpenAI вместо `max_tokens` —
  `max_completion_tokens`; reasoning-модели могут не принимать `temperature`.
- `context_tokens` — окно модели: от него агент считает, когда перестать звать инструменты.
- `proxy` — SOCKS5-прокси для запросов к этой модели: `socks5://[user:pass@]host:port`,
  `socks5h://...` (DNS тоже через прокси) или просто `host:port`. Только SOCKS5; http/https-прокси
  отклоняются. `proxy: ""` — работать напрямую. Без своего `proxy` у модели действует `proxy` из
  `config.php`. Локальные адреса (`127.0.0.1`, `localhost`, `::1`) через прокси не гонятся.
- `LOCAI_BASE_URL` / `LOCAI_MODEL` / `LOCAI_API_KEY` / `LOCAI_PROXY` переопределяют поля выбранной модели.

## Инструменты

```bash
php bin/chat.php tools list          # список: зелёные — активные, серые — отключённые
php bin/chat.php tools add           # добавить (вопрос-ответ)
php bin/chat.php tools edit NAME     # изменить (Enter — оставить значение)
php bin/chat.php tools remove NAME   # удалить
php bin/chat.php tools enable NAME   # включить
php bin/chat.php tools disable NAME  # отключить: остаётся в tool.json, но модели не предлагается
```

По умолчанию активны все: `search`, `read_file`, `head_file`, `tail_file`, `count_lines` (wc),
`list_dir` (ls), `file_type` (file), `doc_outline`, `doc_section`, `note`, `read_chat_message`, `search_chat`, `memory_update`,
`pandoc_convert` и инструменты
песочницы. Отключить ненужные — `tools disable NAME`. `pandoc_convert` и инструменты песочницы привязаны
к обработчикам (`handler`): они предлагаются модели только если обработчик подключён — `pandoc_convert`
появляется лишь там, где на хосте есть `pandoc`.

Команда инструмента — программа и аргументы; `{param}` заменяется значением от модели.
Запуск без shell: `|`, `>`, `;` не работают и не опасны. Программа должна быть в `allowed_commands`
(config.php) — там только читающие: rg, cat, head, tail, wc, ls, file.

Типы параметров: `string`, `integer`, `path` (только внутри корня проекта, `--root` или текущая папка).

Защита контекста:
- `max_output_chars` — длинный вывод обрезается по строкам, модель получает пометку «сузь запрос»;
- `max_file_bytes` — большой файл не открывается, модель получает ошибку со списком других инструментов;
- после лимита модель получает последний запрос без инструментов и с просьбой ответить по собранному;
  если она всё равно пытается вызвать инструмент (Qwen — текстом `<tool_call>`), вместо ответа будет
  пометка «модель не дала итоговый ответ» (`finishReason: tool_limit`);
- агент считает занятый контекст (оценка по символам, уточняется по `usage` от сервера): после
  `context_fill` (80%) окна или `max_tool_steps` раундов инструменты больше не предлагаются — модель отвечает
  по собранному.

### Конвертация документов (pandoc)

Инструмент `pandoc_convert` запускает pandoc в **одноразовом контейнере** из образа песочницы
(`docker/php/Dockerfile`: pandoc + weasyprint + шрифты) — на каждый файл `docker run --rm`. Песочницу модели
поднимать не нужно, от `--no-sandbox` инструмент не зависит. Модель вызывает его **только по явной просьбе
пользователя** сохранить файл или файлы в PDF/HTML; сама `.md` она не конвертирует и не предлагает это.

```bash
make sandbox-build              # один раз: образ с pandoc (нужен интернет)
php bin/chat.php pandoc check   # режим, docker, версии pandoc и PDF-движка в образе, стили, форматы
node cli/locai.js pandoc check  # то же в Node-версии (настройки pandoc_* в storage/config.json)
```

Изоляция контейнера: сеть `none`, корень ФС только на чтение (`/tmp` — tmpfs), `--cap-drop ALL`,
`no-new-privileges`, не root (uid агента, а если агент от root — 1000), лимиты памяти/CPU/процессов из
профиля `docker.json`. Проект смонтирован **только на чтение** в `/project`, `storage/pandoc.css` — отдельным
файлом, результат пишется в пустую временную папку хоста (`/out`), и уже агент кладёт его в проект. Поэтому
сырой HTML или картинки в `.md` (ссылки `file://`, вложения weasyprint) не дотянутся до файлов хоста и сети.
Без собранного образа (или без Docker) инструмент модели не предлагается — `pandoc check` подскажет, что делать.

Правила зашиты в `src/Tools/PandocTools.php` и не расширяются параметрами модели:

- форматы строго `pdf` и `html` — произвольный `--to` (docx, latex, epub) модели недоступен;
- вход — существующий `.md`/`.markdown` внутри корня инструментов; результат — строго `.pdf`/`.html` там же,
  расширение обязано соответствовать формату, `.git` запрещён, симлинки и выходы за корень отклоняются;
- чужой существующий файл не перезаписывается: только ранее созданный этим инструментом либо `overwrite=1`,
  когда пользователь явно просит обновить именно этот файл;
- результат → временный файл рядом с целью → `rename` (сбой pandoc не портит существующий файл);
- HTML самодостаточный (`--embed-resources`): стили и картинки внутри файла; картинки ищутся от папки `.md`;
- pandoc запускается без shell (argv) с таймаутом (внутри контейнера — `timeout`, зависший контейнер
  удаляется по имени); своих аргументов, движка и css модель не передаёт.

Настройки (`config.php`):

```php
'pandoc' => [
    'mode'       => 'docker',                        // docker | host (pandoc из PATH хоста — без изоляции)
    'bin'        => 'pandoc',                        // имя программы (в образе или на хосте)
    'css'        => __DIR__ . '/storage/pandoc.css', // null/'' — оформление pandoc по умолчанию
    'pdf_engine' => 'weasyprint',                    // '' — движок по умолчанию у самого pandoc
    'timeout'    => 60,                              // секунд на один файл
    'max_files'  => 10,                              // файлов за один вызов
    // 'docker' => ['image' => ..., 'memory' => ...] — по умолчанию из профиля docker.json
],
```

`mode => 'host'` — для машины без Docker (`sudo apt install pandoc weasyprint`); изоляции тогда нет, поэтому
используй его, только если `.md` в проекте свои.

### Сжатие контекста

Длинная работа (самомодификация, большие задачи) раньше упиралась в окно: каждый прочитанный файл
оставался в истории до конца. Теперь:

- **Результат инструмента виден модели один шаг.** Как только модель на него ответила, результат длиннее
  `compact_tool_chars` (config.php, 2000 символов; `0` — выключить) заменяется пометкой: какой инструмент,
  с какими аргументами, сколько весил, первая строка и как перечитать точечно.
- **`note(text)`** — модель сохраняет выжимку из прочитанного: факты, имена, пути, строки, решения.
  Заметка живёт в истории (в аргументах вызова), её сжатие не трогает. Подсказка в системном промпте
  требует сразу записать нужное и отбросить остальное.
- **Длинные аргументы выполненных вызовов** (содержимое `sandbox_put_file`, код `sandbox_run`) тоже
  заменяются пометкой — файл уже записан.
- **Документация по частям:** `doc_outline(path)` — оглавление `.md` с номерами строк и размерами разделов;
  `doc_section(path, heading | line)` — один раздел с подразделами. Заголовки внутри блоков кода не считаются.
- В статистике ответа — `сжато −N симв.`. Последний ответ модели и свежие результаты не трогаются;
  сжатое повторно не сжимается; начало контекста (системный промпт) не меняется.

### Сворачивание диалога

Сжатие убирает только результаты инструментов. В длинном диалоге копятся и сами ходы — вопросы, ответы,
вызовы. Когда контекст заполнен больше чем на `chat_fold_at` (0.6 от лимита), агент **сворачивает партию**
старых ходов, пока не останется около `chat_fold_to` (0.3), но последние `chat_keep_turns` (2) хода
не трогает никогда. Свёрнутое превращается в одно сообщение сразу после системного:

```
[Сводка начала диалога: сообщения #1–#24 убраны из контекста. Полный текст любого — read_chat_message(id),
поиск по ним — search_chat(query).]
Итог:
  …5–15 строк от модели: цели, что сделано, решения, что открыто, со ссылками #N…
Заметки (note):
  - …дословно…
Ход (#номер — что было):
  #1 user: «добавь прокси в Client»
  #2 read_file {"path":"src/Llm/Client.php"} → 9800 симв.
  #5 ответ: «Готово, изменил handle()…»
```

- Каждое сообщение получает постоянный номер `#N`; оригиналы лежат в архиве сессии (в памяти процесса)
  даже после сжатия и сворачивания. **`read_chat_message(id, offset)`** возвращает исходный текст
  (длинный — частями по 6000 символов), **`search_chat(query)`** ищет по архиву подстрокой без учёта регистра.
- «Итог» пишет та же модель отдельным коротким запросом (`chat_fold_llm`; `false` — только «Ход» и заметки,
  без лишнего запроса). Если запрос не удался — сворачивание всё равно происходит, без итога.
- Системный промпт не меняется: сводка идёт отдельным сообщением, поэтому начало контекста (системный
  промпт + инструменты) остаётся в кеше Strata. Сворачивание партиями — чтобы кеш пересчитывался редко.
- В чате о сворачивании пишется серая строка `[context] свёрнуто #A–#B …`. `/reset` очищает и архив.

## Свой агент

```php
$config = require __DIR__ . '/bootstrap.php';

final class Summarizer extends \LocAI\Agent\BaseAgent
{
    protected function systemPrompt(): string
    {
        return 'Сжимай присланный текст до 5 пунктов.';
    }
}

$agent = new Summarizer(new \LocAI\Llm\Client($config), ['temperature' => 0.3]);
echo $agent->ask($text)->content;
```

## Память проекта (MEMORY.md)

`MEMORY.md` в корне проекта — самодокументация: карта файлов, ключевые константы, инварианты
безопасности (очередь задач и замечаний — в `ISSUE.md`, в промпт не входит). При старте `bin/chat.php` читает её и дописывает к системному
промпту агента, а в консоль выводит строку `[memory] Память проекта загружена: <путь> — <размер>, ~N токенов`.
Так контекст не теряется после перезапуска: модель сразу знает проект и не тратит шаги на его обход.

- Файл и лимит — в `config.php`: `memory_file` (по умолчанию `MEMORY.md`), `memory_max_bytes`
  (по умолчанию 32768 байт; `0` — память не подгружать).
- `--no-memory` — запуск без памяти; `--root=DIR` — память берётся из `DIR/MEMORY.md`.
- Файл больше лимита — в промпт попадает начало по границе строки и пометка «память обрезана,
  остальное читай инструментами». Пустой или недоступный файл — память просто не загружается.
- Блок памяти постоянен между запросами и идёт сразу после базового промпта (до подсказки об
  инструментах), поэтому начало контекста по-прежнему переиспользуется сервером.
- Рядом два файла, которые в системный промпт **не** входят (модель читает их `doc_outline`/`doc_section`):
  `JOURNAL.md` — история правок (дата — что сделано — как проверено), `ISSUE.md` — открытые задачи,
  баги и идеи (раздел «Open»; правила записи — в шапке файла), `INTERNALS.md` — подробности для правок кода
  (все константы, устройство песочницы и pandoc). В `MEMORY.md` — только то, что нужно в каждой задаче.
- **`memory_update`** — модель правит `MEMORY.md`, `ISSUE.md`, `JOURNAL.md`, `INTERNALS.md` по разделам, без песочницы:
  `replace` (тело раздела, заголовок остаётся), `append`/`prepend` (в конец/сразу после заголовка — свежие записи
  `JOURNAL.md`), `create` (новый раздел: в конец файла или перед указанным). Только файлы из
  `memory_edit_files` (`config.php`), только в корне, не символьные ссылки; заголовок уровня раздела в тексте
  отклоняется (для нового раздела — `create`); `MEMORY.md` не больше `memory_max_bytes`, остальные — 256 КБ;
  запись через временный файл + `rename`. Новая память попадает в системный промпт **со следующего сеанса** —
  в текущем промпт не меняется, чтобы сервер не пересчитывал контекст.
- Код модель по-прежнему возвращает в проект только через `sandbox_export`.
- Тестам из `storage/tests.json` память не подмешивается: системный промпт теста ровно тот, что задан.

```bash
php bin/chat.php                                  # с памятью проекта
php bin/chat.php --no-memory "..."                # без неё
php bin/chat.php --root=/path/to/project "..."    # память и инструменты из /path/to/project
```

## Заметки

- Системный промпт не меняется между запросами и стоит первым — Strata переиспользует уже обработанное начало контекста.
- Память проекта (`src/Agent/ProjectMemory.php`) — постоянная часть системного промпта: тот же блок во всех запросах сеанса, поэтому переиспользование начала контекста не рвётся.
- Размышления модели (`reasoning_content`) возвращаются в `Response::$reasoning`, но в историю не попадают.
- Strata слушает `127.0.0.1`: из Docker-контейнера её не видно без `network_mode: host`
  (тогда адрес тот же) или без запуска Strata на `0.0.0.0` (тогда `LOCAI_BASE_URL=http://host.docker.internal:8081`).

## Песочница в Docker

Нужны Docker и Docker Compose v2 (`docker compose`). Правила — в `storage/docker.json`.

```bash
php bin/chat.php sandbox build [--php=8.3]          # собрать образ один раз (нужен интернет)
php bin/chat.php sandbox start [--root=DIR]          # запустить; проект копируется в /tmp/workspace
php bin/chat.php sandbox start --network=bridge      # с интернетом — если bridge разрешён в docker.json
php bin/chat.php sandbox exec ID "php hello.php"     # любая команда внутри [--timeout=30]
php bin/chat.php sandbox put ID path/a.php < a.php   # записать файл внутрь (до 1 МБ)
php bin/chat.php sandbox export ID src [--dest=DIR]  # перенести из песочницы в проект (без удаления)
php bin/chat.php sandbox list                        # с владельцем: агент (pid) или вручную
php bin/chat.php sandbox stop ID|all
php bin/chat.php sandbox cleanup                     # удалить осиротевшие (их агент упал)
```

Образ `docker/php/Dockerfile`: PHP CLI, composer, sqlite3 (+ pdo_sqlite), intl, zip, bcmath, gd (freetype, jpeg, webp), ast, xml (dom, simplexml, xmlreader, xmlwriter), git, unzip, ripgrep (`rg`), **Node.js 22 + npm** (из официального образа `node:22-bookworm-slim`; для JS-проектов — `npm ci` и
`npm run check` прямо в песочнице; `node_modules` в песочницу не копируется, поэтому `npm ci` нужна сеть `bridge`), pandoc + weasyprint + шрифты (для `pandoc_convert`; сборка падает, если пробная конвертация в html/pdf не прошла). Расширения ставятся из исходников PHP (`docker-php-ext-install`, `pecl install ast`): PHP в образе собран сам, поэтому apt-пакеты `php-gd`/`php-xml`/`php-ast` не используются — они тянули бы чужой PHP с другим `extension_dir`.

Что задаёт `docker.json` (профиль `php`):
- `php_versions` — разрешённые версии (первая — по умолчанию);
- `memory` (1g, без swap; было 512m — мало для `npm run check`), `cpus`, `pids`;
- `network` — сеть по умолчанию; `network_allowed` — какие сети можно выбрать. Возможны только два режима:
  `none` (без интернета) и `bridge` (с интернетом, но видны и сервисы хоста, слушающие `0.0.0.0`; `127.0.0.1`
  внутри контейнера — это сам контейнер). `host`, `privileged` и монтирование `docker.sock` недоступны всегда,
  их нельзя включить ни одной настройкой. Несоответствие `network`/`network_allowed` в `docker.json` агент
  заметит сразу при старте, а не при запуске песочницы (иначе описание `sandbox_start` обещало бы сеть,
  которой нет);
- `exec_timeout` — секунд на команду; `workspace` — куда копируется проект; `copy_exclude` — что не копировать;
- `max_containers` — сколько песочниц одновременно (2).

`docker-compose.yml` собирает агент (файлы — в `storage/sandboxes/ID/`), модель его не пишет. Всегда:
пользователь `sandbox` (не root), `cap_drop: ALL`, `no-new-privileges`, проект подключён только для чтения
в `/project` и скопирован в `/tmp/workspace` — правки внутри не трогают файлы на хосте.
Песочницы находятся по меткам `locai.*`, поэтому `list`/`stop` работают из любого запуска.

### Песочница как инструменты модели

В чате модели доступны (если есть `storage/docker.json`; отключить — `--no-sandbox`):

| Инструмент | Что делает |
|---|---|
| `sandbox_start(php?, network?)` | запускает песочницу с копией проекта; если уже запущена — возвращает её id. Разрешённые сети модель видит из `docker.json` (в описании `network`), а не догадывается |
| `sandbox_exec(command, id?, timeout?)` | `sh -c` в `/tmp/workspace`: код выхода, stderr (до 2000 симв.), stdout |
| `sandbox_stop(id?)` | останавливает и удаляет песочницу |
| `sandbox_put_file(path, content, id?)` | записывает файл (папки создаются), до `put_max_bytes` (1 МБ) |
| `sandbox_run(code, filename?, command?, php?, timeout?)` | код одним вызовом: в песочнице сеанса, если она есть, иначе во временной, которая сразу останавливается |
| `sandbox_export(path, dest?, id?)` | переносит файл или папку из песочницы в проект: только добавление и замена |

**Перенос в проект (`sandbox_export`)** — единственный способ для модели изменить файлы проекта:
- ничего не удаляет: что удалить, модель должна перечислить пользователю в ответе;
- запись только внутри корня проекта: `..`, абсолютные пути и запись через симлинки запрещены, все пути
  проверяются до записи; из песочницы переносятся только обычные файлы (без симлинков и спецфайлов);
- не переносятся `export_exclude` (`.git`, `node_modules`, `vendor`); лимиты — `export_max_files` (300)
  и `export_max_bytes` (10 МБ) в `docker.json`;
- замена атомарная, права заменяемого файла сохраняются; одинаковые файлы не перезаписываются;
- вручную: `php bin/chat.php sandbox export ID PATH [--dest=DIR]`.

Если при запуске песочницы какие-то файлы проекта не скопировались (нет прав на чтение у пользователя
песочницы, uid 1000), это выводится предупреждением — и модели, и в консоль.

- `id` можно не указывать, если песочница одна. Модель управляет только песочницами своего сеанса.
- `timeout` — до `exec_timeout_max` (120 с) из `docker.json`.
- Песочницы сеанса останавливаются при любом выходе: `/exit`, конец ввода, ошибка, Ctrl+C, SIGTERM.
- Если агент всё же умер, не остановив песочницу (`kill -9`, сбой), её удалит следующий запуск чата
  (или `sandbox cleanup`): у песочниц агента есть метка с pid владельца. Ручные (`sandbox start`) не трогаются.
- Это встроенные инструменты (`"handler": "sandbox.exec"` в `tool.json` вместо `command`):
  их можно включать/отключать и менять описание через `tools`, но не команду.

## Тесты агента

Прогон заданий из `storage/tests.json` на настоящей модели с автоматической проверкой результата.

```bash
php test/project_memory.php                      # офлайн-тесты (без модели и Docker): память проекта
php test/sandbox_network.php                     # ...и правила сетей песочницы
php bin/chat.php test --list                     # список тестов
php bin/chat.php test                            # все
php bin/chat.php test sandbox_fib search_class   # выбранные
node cli/locai.js test sandbox_fib search_class  # то же в Node-версии (make node-test NAMES="...")
```

Каждый тест — новый агент с чистой историей. Тесты с `"requires": ["sandbox"]` пропускаются, если Docker
недоступен. Песочницы теста останавливаются после него (и при Ctrl+C). Код выхода 1, если что-то упало.
Отчёт с ответами и всеми вызовами инструментов — `storage/test-results/ДАТА.json`.

Формат теста:

```json
{
    "name": "big_file_fallback",
    "description": "Большой файл — модель должна перейти к поиску",
    "prompt": "В файле logs/app.log есть строка с ERROR. Какой в ней код ошибки?",
    "requires": ["sandbox"],
    "max_tool_steps": 6,
    "system": "свой системный промпт (необязательно)",
    "options": {"temperature": 0.2},
    "files": {
        "logs/app.log": [
            {"repeat": "INFO request #{n} ok\n", "times": 1500},
            "ERROR payment failed code=E4711\n"
        ]
    },
    "expect": {
        "answer_contains": ["E4711"],
        "answer_not_contains": [],
        "answer_regex": ["код|code"],
        "tools_called": ["search", "read_file|search"],
        "tools_not_called": [],
        "max_tool_calls": 5,
        "max_seconds": 180,
        "sandbox_stopped": true,
        "files_unchanged": ["logs/app.log"],
        "files_contain": {"config.ini": "debug=1"},
        "files_exist": ["old/legacy.php"]
    }
}
```

- `files` — временный проект для теста (создаётся и удаляется); без `files` — пустой временный проект.
  `"project_root": true` — работать в настоящем корне (`--root` или текущая папка); осторожно:
  `sandbox_export` может менять там файлы.
  Часть файла — строка или `{"repeat": "... {n} ...", "times": N}` для больших файлов.
- `max_tool_steps` — свой лимит раундов вызовов инструментов (проверка, умеет ли модель вовремя остановиться).
- `tools_called`: каждый элемент должен быть вызван; `"a|b"` — хотя бы один из.
- `sandbox_stopped` — модель сама остановила свои песочницы к концу ответа.
- `files_unchanged` — файлы проекта не изменились.
- `files_contain` — `{путь: строка}`: файл проекта после теста содержит строку (проверка переноса).
- `files_exist` — файлы проекта после теста на месте (проверка «не удалил»).
