# LocAI — агент (ask)

Агент LocAI на **Node.js 22+**: клиент OpenAI-совместимого API (Strata, Ollama, vLLM, llama.cpp, OpenAI,
OpenRouter), агент с циклом вызова инструментов, инструменты для чтения проекта, песочница в Docker
(PHP + Node.js), конвертация документов (pandoc), тесты агента на модели. Одно ядро `lib/` — для консоли
(`cli/locai.js`) и GUI на Electron (LocAI/StrataChat).

Модули ES (`"type": "module"`), обычный JS с проверкой типов по JSDoc (`// @ts-check`, `tsc`) — без шага
сборки. Зависимость рантайма одна: `socks-proxy-agent` (SOCKS5-прокси для запросов к модели).
До 2026-12-04 агент был на PHP (история переноса — `doc/step19…step28`).

## Быстрый старт

```bash
make install                    # npm ci (Node.js 22+)
make check                      # проверка типов + тесты spec/ (без модели и Docker)
node cli/locai.js --models      # модели на сервере — должна показаться qwen3.8-flash-next-iq3_xxs
node cli/locai.js "Привет, кто ты?"                 # один вопрос, ответ потоком
node cli/locai.js                                   # диалог (/help, /reset, /exit)
node cli/locai.js --root=/path/to/project "Где объявлен класс Client?"
node cli/locai.js --no-tools "..."                  # без инструментов
node cli/locai.js --no-memory "..."                 # без памяти проекта (MEMORY.md)
node cli/locai.js --no-sandbox "..."                # без инструментов sandbox_*
node cli/locai.js --reasoning=low "..."             # уровень рассуждений (none … xhigh) вместо llm.json
```

## Окно (GUI)

Окно **Agent Ask** на Electron — бывший StrataChat (LocAI/StrataChat), перенесённый в этот проект; отвечает
**агент** — тот же, что в консоли (инструменты, песочница, pandoc, память проекта, настройки и модель из
`storage/`).

```bash
make install            # один раз: npm ci (скачивает Electron)
make gui                # = npm run gui (electron . --no-sandbox)
LOCAI_TOOLS_ROOT=/путь/к/проекту make gui   # с каким проектом работает агент (иначе tools_root или текущая папка)
```

- Шаги агента — отдельным блоком под «Размышлениями», видны и при свёрнутых размышлениях: вызов инструмента —
  строка `[Чтение оглавления] "ISSUE.md" → 303 симв.` (пока выполняется — `…`, ошибка — красным); щелчок
  раскрывает аргументы и результат (до 1000 символов). Песочница и свёртка контекста — строками `[Песочница] …`,
  `[Контекст] …`. Под ответом — статистика: `12.3 с · 1530 → 220 токенов · 18 ток/с · контекст 37%` (подсказка
  при наведении — finish и контекст в токенах). Шаги и статистика хранятся в БД вместе с ответом.
- История чата — SQLite в `storage/db/agent-ask.db` (в `.gitignore`). После перезапуска агент получает прошлую
  переписку чата (тексты вопросов и ответов; вызовы инструментов прошлых сеансов не хранятся).
- Ответ рисуется Markdown не чаще ~3 раз в секунду (бережём CPU), размышления — сразу. Блоки кода
  подсвечиваются (highlight.js), язык — из ```` ```lang ````, иначе определяется автоматически; подсветка — когда
  блок закрыт, а не пока он печатается.
- Без анимаций интерфейса: панель, прокрутка «вниз» — сразу. Кнопка «вниз» — только когда лента не помещается и
  прокручена вверх. Размер шрифтов ленты и поля ввода — переменная `--chat-scale` в `gui/renderer/styles.css`
  (1.2 = +20%); ширина ленты 864px, поля ввода 922px.
- Модель, `reasoning_effort`, температура и прочее — из `storage/llm.json` и `storage/config.json`; ключи
  `llm.*` в настройках SQLite больше не используются.
- «Стоп» прерывает ответ (инструменты из прерванного ответа не выполняются); при выходе ответы сохраняются,
  песочницы сеанса останавливаются.
- Устройство: `gui/main/main.js` — окно и IPC (ES-модуль), `gui/main/chat.js` — чат на агенте (без Electron —
  тестируется в `spec/gui-chat.test.js`), `gui/main/db.js` — хранилище, `gui/preload/preload.cjs` — мост
  (CommonJS: preload в песочнице Chromium не бывает ES-модулем), `gui/renderer/` — окно как в StrataChat;
  `marked` и `DOMPurify` копирует в `gui/renderer/vendor/` `npm ci` (`gui/scripts/vendor.js`).

## Состав

| Путь | Что делает |
|---|---|
| `cli/locai.js` | консоль: флаги, подкоманды, диалог, статистика ответа |
| `gui/` | окно на Electron (бывший StrataChat): `main/` — окно, чат на агенте, SQLite; `preload/`; `renderer/` |
| `lib/app/session.js` | сеанс агента — одинаково для консоли и окна: память, инструменты, pandoc, песочница |
| `cli/*-command.js`, `cli/output.js`, `cli/prompter.js` | подкоманды `tools`, `sandbox`, `pandoc`, `test`; вывод; вопросы-ответы |
| `config.js` | схема настроек (тип, значение по умолчанию, пояснение) и `loadConfig()` |
| `lib/llm/` | `Client` (`/v1/models`, `/v1/chat/completions`: `chat()` целиком, `stream()` потоком SSE, SOCKS5, отмена `{signal}`), `Response`, `ModelRegistry` |
| `lib/agent/` | `BaseAgent` (системный промпт, история, цикл инструментов, учёт контекста), `ChatAgent`, `ProjectMemory`, сжатие (`compactor`), сворачивание (`folder`), архив `#N` |
| `lib/tools/` | `ToolRegistry` (`storage/tool.json`), `ToolRunner` (пути внутри корня, без shell, таймаут, лимиты), обработчики `doc_*`, `memory_update`, `pandoc_convert`, `sandbox_*` |
| `lib/sandbox/` | `SandboxManager` (песочницы в Docker по `storage/docker.json`), `ProjectExporter` (песочница → проект) |
| `lib/testing/` | `TestRunner` — тесты агента из `storage/tests.json` |
| `lib/support/` | запуск программ (`process`), разделы `.md`, строки (`text`) |
| `storage/config.json` | настройки и выбранная модель (`"model"`) |
| `storage/llm.json` | модели: адреса, ключи, параметры |
| `storage/tool.json` | инструменты модели |
| `storage/docker.json` | правила песочницы; `docker/php/Dockerfile` — образ (песочница и pandoc) |
| `storage/tests.json` | тесты агента на модели; `storage/pandoc.css` — стили PDF/HTML |
| `spec/` | тесты кода (`node:test`): имитации модели, docker, pandoc; эталоны `spec/golden/` |
| `MEMORY.md` | память проекта для модели (в системном промпте) |
| `INTERNALS.md` · `ISSUE.md` · `JOURNAL.md` · `doc/` | подробности для правок кода · задачи и баги · журнал · подробности каждого шага |

## Makefile

Цели и описания — `make help`; переменные: `Q=`, `MODEL=`, `ROOT=`, `NAME=`, `ID=`, `SRC=`, `DEST=`, `CMD=`,
`TIMEOUT=`, `NAMES=`, `PHP=`, `NET=`, `OUT=`.

| Цель | Что делает |
|---|---|
| `make gui` | окно (Electron): чат с агентом |
| `make` / `make chat` | диалог (`make chat Q="вопрос" MODEL=ollama ROOT=/путь`) |
| `make once Q="..."` | один вопрос |
| `make chat-nt` / `make chat-nm` | без инструментов / без памяти проекта |
| `make models` | модели на сервере выбранной модели (`--models`) |
| `make llm` / `make llm-use NAME=x` | список из `storage/llm.json` / выбрать модель по умолчанию |
| `make tools`, `tools-add`, `tool-edit NAME=x`, … | инструменты: `list\|add\|edit\|remove\|enable\|disable` |
| `make sandbox` / `sandbox-up` / `sandbox-build` | список песочниц / запустить / собрать образ |
| `make sandbox-exec ID=x CMD="php -v" [TIMEOUT=300]` | команда внутри песочницы |
| `make sandbox-export ID=x SRC=... DEST=...` | перенести из песочницы в проект |
| `make sandbox-stop ID=x` / `sandbox-cleanup` | остановить песочницу / убрать осиротевшие |
| `make pandoc-check` | готов ли `pandoc_convert` |
| `make install` / `check` / `golden` | `npm ci` / типы + тесты `spec/` / обновить эталоны `spec/golden/` |
| `make test [NAMES="a b"]` / `test-list` / `test-chat NAME=x` / `all` | тесты агента на модели / `check` + `test` |
| `make clean` | удалить `storage/sandboxes`, `storage/test-results` |
| `make pack [OUT=папка]` | архив проекта `../<папка>-<ГГГГММДД-ЧЧММ>-<коммит>.tgz` для Claude: без `.git`, `.idea`, `node_modules`, `vendor`, `.env`, runtime; внутри `REVISION` — коммит, ветка, время упаковки, незакоммиченные файлы |

## Команды диалога

В диалоге (`node cli/locai.js` без вопроса) строки, начинающиеся с `/`, модели не передаются:

| Команда | Что делает |
|---|---|
| `/help`, `/?` | краткая справка: команды диалога и подкоманды CLI |
| `/think [LEVEL]` | уровень рассуждений до конца сеанса: `none`…`xhigh`, `default` — как у модели в `llm.json`; без аргумента — показать |
| `/reset` | очистить историю, архив и сводку (системный промпт, память проекта и инструменты остаются) |
| `/exit`, `/quit` | выйти; песочницы сеанса останавливаются |

Ctrl+C во время ответа прерывает ответ (вызовы инструментов из прерванного ответа не выполняются).

## Настройки

Все настройки — в **`storage/config.json`**: таймауты, контекст, прокси, сжатие и сворачивание, разрешённые
программы, память, pandoc (`pandoc_*`). Схема — тип, значение по умолчанию и пояснение каждой — в `config.js`
(`SETTINGS`). Нет ключа в файле — значение по умолчанию; неизвестный ключ или неверный тип — ошибка при
старте со списком всех проблем.

```bash
node cli/locai.js config        # каждая настройка: значение, откуда взято, пояснение
```

## Модели

Модели описаны в `storage/llm.json`, выбранная по умолчанию — поле `"model"` в `storage/config.json`.

```bash
node cli/locai.js llm                  # список, * — выбранная; видно, задан ли ключ
node cli/locai.js llm use openai       # выбрать по умолчанию (пишет config.json)
node cli/locai.js --model=ollama "..." # разово другая модель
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

- `api` — пока только `openai`: любой OpenAI-совместимый `/v1/chat/completions`.
- `base_url` — без `/v1`. `model: null` — первая модель из `/v1/models`.
- Ключ: `api_key_env` — имя переменной окружения (рекомендуется); `api_key` — прямо в файле (тогда не
  коммитьте `llm.json`). Если переменная не задана, агент сразу скажет об этом.
- `stream: false` — для серверов без потоковой выдачи: ответ приходит целиком.
- `options` — поля запроса по умолчанию. Для новых моделей OpenAI вместо `max_tokens` —
  `max_completion_tokens`; reasoning-модели могут не принимать `temperature`.
- `context_tokens` — окно модели: от него агент считает, когда перестать звать инструменты.
- `reasoning_effort` — уровень рассуждений: `none` | `minimal` | `low` | `medium` | `high` | `xhigh`
  (поле запроса `reasoning_effort` — его понимают Strata, OpenAI, vLLM и др.; Strata: `none` — сразу отвечать,
  без поля — `high`). Нет поля — решает сервер. `reasoning_budget_tokens` — потолок токенов на рассуждения
  (Strata; `0` — без потолка). Разово — `--reasoning=low`, в диалоге — `/think low` (`/think default` — как у
  модели, `/think` — показать текущий). Уровень виден в `llm` и в приветствии диалога. Параметр `options`
  теста (`storage/tests.json`) может задать свой.
- `proxy` — SOCKS5-прокси для этой модели: `socks5://[user:pass@]host:port`, `socks5h://...` (DNS тоже
  через прокси) или `host:port`. Только SOCKS5. `proxy: ""` — напрямую. Без своего `proxy` действует `proxy`
  из `storage/config.json`. Локальные адреса (`127.0.0.1`, `localhost`, `::1`) через прокси не идут. Пароль
  прокси нигде не показывается (`user:***`).
- `LOCAI_BASE_URL` / `LOCAI_MODEL` / `LOCAI_API_KEY` / `LOCAI_PROXY` переопределяют поля выбранной модели,
  `LOCAI_TOOLS_ROOT` — корень инструментов.

## Инструменты

```bash
node cli/locai.js tools list          # список: зелёные — активные, серые — отключённые
node cli/locai.js tools add           # добавить (вопрос-ответ)
node cli/locai.js tools edit NAME     # изменить (Enter — оставить значение)
node cli/locai.js tools remove NAME   # удалить
node cli/locai.js tools enable NAME   # включить
node cli/locai.js tools disable NAME  # отключить: остаётся в tool.json, но модели не предлагается
```

По умолчанию активны все: `search` (rg), `read_file`, `head_file`, `tail_file`, `count_lines` (wc),
`list_dir` (ls), `file_type` (file), `doc_outline`, `doc_section`, `note`, `read_chat_message`, `search_chat`,
`memory_update`, `pandoc_convert` и инструменты песочницы. Встроенные (`"handler"` вместо `"command"`)
предлагаются модели, только если обработчик подключён: `pandoc_convert` — когда собран образ (или есть pandoc
на хосте), `sandbox_*` — когда есть `storage/docker.json` и нет `--no-sandbox`.

Команда инструмента — программа и аргументы; `{param}` заменяется значением от модели. Запуск без shell:
`|`, `>`, `;` не работают и не опасны. Программа должна быть в `allowed_commands` (`storage/config.json`) —
там только читающие: rg, cat, head, tail, wc, ls, file. Типы параметров: `string`, `integer`, `path` (только
внутри корня проекта: `--root` или текущая папка).

Подписи для окна (модели не отправляются, `tools list` показывает их строкой «в окне», `tools edit` сохраняет):
`"label"` — название по-русски (`"Чтение оглавления"`), `"brief"` — шаблон краткой записи: `{param}` — значение
(или `default` параметра), `[ … ]` — необязательная часть, выпадает, если параметр в ней пуст. Пример у
`search`: `"{pattern}"[ в "{path}"]` → `[Поиск] "TODO" в "lib" → 120 симв.` Без `brief` — первый обязательный
параметр в кавычках, без `label` — имя инструмента.

Защита контекста:
- `max_output_chars` — длинный вывод обрезается по строкам, модель получает пометку «сузь запрос»;
- `max_file_bytes` — большой файл не открывается, модель получает ошибку со списком других инструментов;
- агент считает занятый контекст (оценка по символам, уточняется по `usage` от сервера): после
  `context_fill` (80%) окна инструменты больше не предлагаются — модель отвечает по собранному; если она всё
  равно вызывает инструмент (Qwen — текстом `<tool_call>`), вместо ответа будет пометка «модель не дала
  итоговый ответ» (`finishReason: tool_limit`);
- `max_tool_steps` — лимит раундов вызовов на один вопрос; по умолчанию **0 — без лимита** (на настоящих
  задачах агенту не хватало шагов), тогда работу останавливает только лимит контекста;
- **модель знает, сколько контекста занято** (`context_notice`, по умолчанию включено): к последнему
  результату инструментов перед каждым запросом дописывается строка `[контекст: занято 37% (≈37900 из 102400
  токенов)]` — проценты от лимита `context_fill`, на котором инструменты закроются. В системном промпте —
  постоянная подсказка, как по ней планировать (после ~70% — `note`, узкие запросы, итог). Системный промпт и
  уже отправленная история не меняются, поэтому кеш начала контекста на Strata не сбивается.

### Сжатие контекста

Длинная работа (самомодификация, большие задачи) раньше упиралась в окно: каждый прочитанный файл
оставался в истории до конца. Теперь:

- **Результат инструмента виден модели один шаг.** Как только модель на него ответила, результат длиннее
  `compact_tool_chars` (`storage/config.json`, 2000 символов; `0` — выключить) заменяется пометкой: какой инструмент,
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
  #2 read_file {"path":"lib/llm/client.js"} → 9800 симв.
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

### Конвертация документов (pandoc)

`pandoc_convert` запускает pandoc в **одноразовом контейнере** из образа песочницы (`docker/php/Dockerfile`:
pandoc + weasyprint + шрифты) — на каждый файл `docker run --rm`. Песочницу модели поднимать не нужно, от
`--no-sandbox` инструмент не зависит. Модель вызывает его **только по явной просьбе пользователя** сохранить
файл(ы) в PDF/HTML.

```bash
make sandbox-build               # один раз: образ с pandoc (нужен интернет)
node cli/locai.js pandoc check   # режим, docker, версии pandoc и PDF-движка в образе, стили, форматы
```

Изоляция: сеть `none`, корень ФС только на чтение (`/tmp` — tmpfs), `--cap-drop ALL`, `no-new-privileges`, не
root (uid агента, а если агент от root — 1000), лимиты памяти/CPU/процессов из профиля `docker.json`. Проект
**только на чтение** в `/project`, `storage/pandoc.css` — отдельным файлом, результат — во временную папку
хоста (`/out`), в проект его кладёт агент. Сырой HTML или картинки в `.md` (`file://`, вложения weasyprint) не
дотянутся до файлов хоста и сети. Без образа (или без Docker) инструмент модели не предлагается.

Правила (`lib/tools/pandoc-tools.js`) параметрами модели не расширяются:
- форматы строго `pdf` и `html`; вход — `.md`/`.markdown` внутри корня; результат — `.pdf`/`.html` там же,
  расширение соответствует формату, `.git`, симлинки и выходы за корень запрещены;
- чужой существующий файл не перезаписывается: только созданный этим инструментом в сеансе либо
  `overwrite=1`, когда пользователь явно просит обновить именно его;
- результат → временный файл рядом с целью → `rename` (сбой не портит существующий файл);
- HTML самодостаточный (`--embed-resources`), картинки ищутся от папки `.md`;
- pandoc без shell с таймаутом; своих аргументов, движка и css модель не передаёт.

Настройки (`storage/config.json`): `pandoc_mode` (`docker` | `host` — pandoc из PATH хоста, без изоляции:
только если `.md` свои), `pandoc_bin`, `pandoc_css` (`''` — оформление pandoc), `pandoc_pdf_engine`
(`weasyprint`; `''` — движок pandoc по умолчанию), `pandoc_timeout` (60 с на файл), `pandoc_max_files` (10).

## Свой агент

```js
import { loadConfig } from './config.js';
import { BaseAgent } from './lib/agent/index.js';
import { Client } from './lib/llm/index.js';

class Summarizer extends BaseAgent {
    systemPrompt() {
        return 'Сжимай присланный текст до 5 пунктов.';
    }
}

const agent = new Summarizer(new Client(loadConfig()), { temperature: 0.3 });
console.log((await agent.ask(text)).content);
```

## Память проекта (MEMORY.md)

`MEMORY.md` в корне проекта — самодокументация: карта файлов, ключевые лимиты, инварианты. При старте агент
дописывает её к системному промпту и пишет `[memory] Память проекта загружена: <путь> — <размер>, ~N токенов`.
Так контекст не теряется после перезапуска: модель сразу знает проект.

- Файл и лимит — `memory_file` (`MEMORY.md`), `memory_max_bytes` (32768; `0` — не подгружать).
- `--no-memory` — без памяти; `--root=DIR` — память из `DIR/MEMORY.md`.
- Больше лимита — в промпт попадает начало по границе строки и пометка «память обрезана».
- Блок памяти постоянен между запросами и идёт сразу после базового промпта, поэтому начало контекста
  переиспользуется сервером.
- В промпт **не** входят (модель читает их `doc_outline`/`doc_section`): `JOURNAL.md` — история правок,
  `ISSUE.md` — открытые задачи и баги, `INTERNALS.md` — подробности для правок кода.
- **`memory_update`** — модель правит файлы из `memory_edit_files` (`MEMORY.md`, `ISSUE.md`, `JOURNAL.md`,
  `INTERNALS.md`) по разделам, без песочницы: `replace`, `append`/`prepend`, `create`. Только в корне, не
  симлинки; `MEMORY.md` не больше `memory_max_bytes`, остальные — 256 КБ; запись через временный файл +
  `rename`. Новая память попадает в промпт **со следующего сеанса**.
- Код модель возвращает в проект только через `sandbox_export`. Тестам агента память не подмешивается.

## Песочница в Docker

Нужны Docker и Docker Compose v2 (`docker compose`). Правила — в `storage/docker.json`.

```bash
node cli/locai.js sandbox build [--php=8.3]          # собрать образ один раз (нужен интернет)
node cli/locai.js sandbox start [--root=DIR]          # запустить; проект копируется в /tmp/workspace
node cli/locai.js sandbox start --network=bridge      # с интернетом — если bridge разрешён в docker.json
node cli/locai.js sandbox exec ID "php hello.php"     # любая команда внутри [--timeout=СЕК]
node cli/locai.js sandbox exec ID "npm ci && npm run check" --timeout=600
node cli/locai.js sandbox put ID path/a.php < a.php   # записать файл внутрь (до 1 МБ)
node cli/locai.js sandbox export ID src [--dest=DIR]  # перенести из песочницы в проект (без удаления)
node cli/locai.js sandbox list                        # с владельцем: агент (pid) или вручную
node cli/locai.js sandbox stop ID|all
node cli/locai.js sandbox cleanup                     # удалить осиротевшие (их агент упал)
```

Образ `docker/php/Dockerfile`: PHP CLI, composer, sqlite3 (+ pdo_sqlite), intl, zip, bcmath, gd (freetype,
jpeg, webp), ast, xml (dom, simplexml, xmlreader, xmlwriter), git, unzip, ripgrep (`rg`), **Node.js 22 + npm**
(из официального образа `node:22-bookworm-slim`), pandoc + weasyprint + шрифты (сборка падает, если пробная
конвертация в html/pdf не прошла). В песочнице модель проверяет и PHP-, и JS-проекты (в том числе сам LocAI:
`npm ci` — нужна сеть `bridge`, `node_modules` в песочницу не копируется; затем `npm run check`).
Расширения PHP ставятся из исходников (`docker-php-ext-install`, `pecl install ast`): apt-пакеты
`php-gd`/`php-xml`/`php-ast` тянули бы чужой PHP с другим `extension_dir`.

Что задаёт `docker.json` (профиль `php`):
- `php_versions` — разрешённые версии PHP (первая — по умолчанию);
- `memory` (1g, без swap), `cpus`, `pids`;
- `network` — сеть по умолчанию; `network_allowed` — какие можно выбрать. Только два режима: `none` (без
  интернета) и `bridge` (с интернетом, но видны и сервисы хоста на `0.0.0.0`; `127.0.0.1` внутри — сам
  контейнер). `host`, `privileged`, `docker.sock` недоступны всегда. Несоответствие `network`/`network_allowed`
  агент заметит при старте;
- `exec_timeout` (120 с) / `exec_timeout_max` (600 с) — таймаут команды по умолчанию / потолок;
  `workspace` — куда копируется проект; `copy_exclude` — что не копировать;
- `max_containers` — сколько песочниц одновременно (2).

`docker-compose.yml` собирает агент (файлы — в `storage/sandboxes/ID/`), модель его не пишет. Всегда:
пользователь `sandbox` (не root), `cap_drop: ALL`, `no-new-privileges`, проект только для чтения в `/project`
и скопирован в `/tmp/workspace` — правки внутри не трогают файлы на хосте. Песочницы находятся по меткам
`locai.*`, поэтому `list`/`stop` работают из любого запуска.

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
- вручную: `node cli/locai.js sandbox export ID PATH [--dest=DIR]`.

Если при запуске песочницы какие-то файлы проекта не скопировались (нет прав на чтение у пользователя
песочницы, uid 1000), это выводится предупреждением — и модели, и в консоль.

- `id` можно не указывать, если песочница одна. Модель управляет только песочницами своего сеанса.
- `timeout` — по умолчанию `exec_timeout` (120 с), не больше `exec_timeout_max` (600 с) из `docker.json`.
- Песочницы сеанса останавливаются при любом выходе: `/exit`, конец ввода, ошибка, Ctrl+C, SIGTERM.
- Если агент всё же умер, не остановив песочницу (`kill -9`, сбой), её удалит следующий запуск чата
  (или `sandbox cleanup`): у песочниц агента есть метка с pid владельца. Ручные (`sandbox start`) не трогаются.
- Это встроенные инструменты (`"handler": "sandbox.exec"` в `tool.json` вместо `command`):
  их можно включать/отключать и менять описание через `tools`, но не команду.

## Тесты агента

Прогон заданий из `storage/tests.json` на настоящей модели с автоматической проверкой результата.

```bash
node cli/locai.js test --list                     # список тестов
node cli/locai.js test                            # все (make test)
node cli/locai.js test sandbox_fib search_class   # выбранные (make test NAMES="...")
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

## Тесты кода

```bash
make check                      # npm run check: tsc по JSDoc + node --test "spec/**/*.test.js"
make golden                     # обновить эталоны spec/golden/ (после намеренной правки текстов для модели)
```

Модель, Docker и pandoc для них не нужны: `spec/helpers/mock-llm.js` — имитация сервера модели,
`spec/fixtures/fake-docker.js` и `fake-pandoc.js` — подставные программы. **Эталоны** `spec/golden/*.json`
закрепляют то, что видит модель (системный промпт, описания инструментов, подсказки, ответы, вызовы docker):
случайная правка текста ломает тест; намеренная — `make golden`, и diff эталонов идёт в коммит.

## Заметки

- Системный промпт не меняется между запросами и стоит первым — Strata переиспользует обработанное начало
  контекста. Память проекта — его постоянная часть.
- Размышления модели (`reasoning_content`) возвращаются в `Response.reasoning`, но в историю не попадают.
- Strata слушает `127.0.0.1`: из Docker-контейнера её не видно без `network_mode: host` или запуска Strata на
  `0.0.0.0` (тогда `LOCAI_BASE_URL=http://host.docker.internal:8081`).
