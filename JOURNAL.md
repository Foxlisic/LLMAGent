# JOURNAL.md — журнал изменений проекта

История правок: дата — что сделано — как проверено. Новые строки добавляются **сверху** (свежее вверху).
Этот файл **не** входит в системный промпт: `MEMORY.md` содержит только актуальное состояние проекта.
Если модели нужна история (зачем принято решение, что именно правили, что уже пробовано) — она читает
этот файл инструментами (`read_file JOURNAL.md` или `head_file`, чтобы взять последние записи).

Правило: после любой правки файлов проекта дописать сюда одну строку и вернуть обновлённые
`JOURNAL.md` (и `MEMORY.md`, если менялась память) в проект через `sandbox_export`.

## 2026-12-03

- **Конвертация документов: `pandoc_convert` (pandoc на хосте).** Новый `src/Tools/PandocTools.php` (обработчик `pandoc.convert`), `src/Cli/PandocCommand.php` (`php bin/chat.php pandoc check`), `storage/pandoc.css`, секция `pandoc` в `config.php` (bin/css/pdf_engine/timeout 60/max_files 10), инструмент в `storage/tool.json` (16 → 17), подключение в `bin/chat.php` (подкоманда `pandoc` + регистрация в цепочке инструментов, только если pandoc есть на хосте). Форматы строго pdf/html, вход только `.md`/`.markdown`, пути внутри корня, `.git` запрещён, запись через временный файл + rename, чужие файлы не перезаписываются (кроме `overwrite=1`), без pandoc инструмент модели не предлагается, без PDF-движка описание честно обещает только html. Офлайн-тест `test/pandoc_tool.php` (84 проверки, на подставных `bin/pandoc`/`bin/weasyprint`, без сети и Docker) добавлен в `make offline`. Правки этого захода: в `PandocTools::resolveInputs()` сообщение «не файл» теперь называет допустимые расширения (`— не файл (нужен .md или .markdown)`); в тесте — вывод `pandoc 9.99` на `--version` у подставного pandoc, границы слова для запрещённых форматов (`\bdoc\b` вместо подстроки: раньше ложно срабатывало на слове «pandoc»), проверка регистра формата по логу argv (`--to=html5`), сбойный вызов с корректным `output=docs/report.html` (с `output=…pdf` он отсекался раньше по расширению и до фейкового pandoc не доходил), `@unlink(docs/guide.html)` перед проверкой исчезнувшего pandoc. Проверено: `php -l` (src/bin/test + bootstrap/config), `php test/pandoc_tool.php` → ALL OK (84 ok, 0 FAIL), `make offline` (4 теста), `php bin/chat.php --no-sandbox --no-tools hi`. Открытый вопрос NEXT.md про `putenv` закрыт дампом: `Support\Process` наследует окружение, менять его не нужно.

- **`Makefile` в корне** (быстрый доступ к частым командам): `make` / `make chat Q="..."` — диалог, `chat-nt`/`chat-nm` (без инструментов / без памяти), `once` (один вопрос), `models`, `llm`, `llm-use NAME`, `tools`, `tools-add`, `tool-edit|remove|enable|disable NAME`, `sandbox`, `sandbox-build|up|exec|export|stop|cleanup`, `test [NAMES=...]`, `test-list`, `test-chat`, `offline`, `lint`, `check`, `all`, `clean`, `help` (список целей из комментариев `##`). Переменные: `Q MODEL ROOT NAME ID SRC DEST CMD NAMES PHP NET`; переменные не конфликтуют с целями (`model`/`tool`/`test` — только `MODEL`/`TOOL`/`TEST`); все цели `.PHONY` — иначе цель `test` конфликтовала бы с каталогом `test/`. README: новый раздел «Makefile» после «Проверка»; в MEMORY.md — строка в карте файлов и подсказка в «Verify edits». Check: `make help`, `make -n` по всем целям, `make lint` и `make offline` (ALL OK), `make tools` (exit 0), `make models` честно падает без сервера модели, проверка обязательных NAME/ID/Q/SRC/DEST.

- **Сжатие контекста (B3).** Новый `src/Agent/ContextCompactor.php`: перед каждым запросом результаты
  инструментов, на которые модель уже ответила, длиннее `compact_tool_chars` (config.php, 2000; 0 — выкл.)
  заменяются пометкой (инструмент, аргументы, размер, первая строка, как перечитать точечно); длинные
  строковые аргументы выполненных вызовов (put_file/run) — тоже. Новый инструмент `note` (handler
  `agent.note`, регистрирует `BaseAgent`): модель сохраняет выжимку, её аргументы не сжимаются.
  `src/Tools/DocTools.php`: `doc_outline` / `doc_section` — `.md` по разделам. Подсказки в системном
  промпте; `сжато −N симв.` в статистике. B5: `ModelRegistry::select()` пишет `config.json` атомарно.
  `test/sandbox_network.php` больше не зависит от рабочего `docker.json` (падал после разрешения `bridge`).
  Check: `php -l` чисто; три офлайн-теста ALL OK (новый `test/context_compaction.php`, 25 проверок);
  сценарий через заглушку модели (README 24 КБ + JOURNAL + раздел MEMORY + заметки): контекст к концу
  ~8,1 тыс. токенов вместо ~15,6 тыс., тело запроса 22,5 КБ вместо 54,8 КБ. На живой модели не проверено.

- `docker/php/Dockerfile`: в образ песочницы добавлены **gd, ast, xml** (`php-gd`, `php-ast`, `php-xml`
  из задачи). Ставятся не apt-пакетами, а из исходников PHP: PHP в официальном образе собран сам
  (`/usr/src/php.tar.xz`, свой `extension_dir`), поэтому `apt install php-gd/php-xml/php-ast` тянул бы
  отдельный PHP из Debian с чужим `extension_dir`. Вместо этого: `docker-php-ext-configure gd
  --with-freetype --with-jpeg --with-webp` + `docker-php-ext-install gd`; xml-группа (`xml dom simplexml
  xmlreader xmlwriter`) — условно, через `php -m | grep -qi` (в базовом образе `php:*-cli` она уже
  встроена, ставится только если её нет); ast — `pecl install ast` + `docker-php-ext-enable ast`
  (apt-пакета под этот PHP нет). В apt-зависимости добавлены `libpng-dev libjpeg-dev libfreetype-dev
  libwebp-dev zlib1g-dev libxml2-dev pkg-config` (по `PKG_CHECK_MODULES` из `ext/gd/config.m4`; gd обязан
  включить хотя бы один формат, иначе configure падает). В конец RUN добавлены проверки `php -m` для
  `gd`/`ast`/`xml`/`dom` — сборка падает сразу, если расширение не поднялось. Описание образа
  обновлено в `README.md` (§Песочница в Docker) и в карте файлов `MEMORY.md`.
  Check: `sh -n` на извлечённой цепочке RUN чистый, прогон цепочки с заглушками
  `apt-get`/`docker-php-ext-*`/`pecl` — без ошибок; флаги gd сверены с `ext/gd/config.m4` из tarball
  образа; на живом образе песочницы (PHP 8.3.37) подтверждено, что `gd` и `ast` отсутствуют, а
  `xml/dom/SimpleXML/xmlreader/xmlwriter` уже есть. Сборка в песочнице (сеть `none`) не проверялась,
  **проверено на хосте с интернетом**: `php bin/chat.php sandbox build --php=8.3` собирается чисто,
  тест в песочнице показал ожидаемое поведение — gd, ast и xml-группа установлены.

## 2026-12-02

- Журнал вынесен из `MEMORY.md` в этот файл: история больше не занимает место в системном промпте,
  а память остаётся только актуальным состоянием проекта. `ProjectMemory::FOOTER` теперь просит дописывать
  строку в `JOURNAL.md` и сообщает модели, что историю можно прочитать отсюда инструментами;
  `test/project_memory.php` проверяет, что промпт ссылается на `JOURNAL.md`; README (§Память проекта,
  §Состав) и `MEMORY.md` (§9, карта файлов) обновлены. Check: `php -l` чисто по `src bin test`;
  `php test/project_memory.php` ALL OK (память грузится, не обрезана, порядок prompt → memory → tools hint,
  в промпте есть ссылка на `JOURNAL.md`), `php test/sandbox_network.php` ALL OK; `MEMORY.md` 15022 → 13546 Б (~4910 → ~4410 токенов в системном промпте).
- MEMORY.md сжат: разделов 14 → 9, убрано дублирование `README.md` (использование CLI, поля моделей,
  форматы инструментов/тестов, песочница) — вместо них ссылки на README; карта файлов объединена с
  «где менять X»; константы сгруппированы; записи журнала сокращены. Check: `php test/project_memory.php`
  ALL OK (память грузится целиком, без обрезки), `php test/sandbox_network.php` ALL OK; 21834 → 15022 Б
  (~6100 → ~4910 токенов в системном промпте). Код не менялся.
- B1 (сети песочницы): `SandboxManager` получил `NETWORK_MODES` (только `none`/`bridge`), `checkNetworks()`
  (проверка `docker.json` при старте), `networkOptions()`/`networkLabel()`, всегда явный `network_mode`
  в генерируемом compose и предупреждение в консоли при `bridge`. `ToolRunner::describeHandler()` подставляет
  эти уточнения в `apiTools()` (`parameters.properties` остаётся объектом — правка через приведение к массиву).
  `SandboxTools` строит описание `sandbox_start` и параметр `network` из профиля, поэтому модель не видит
  обещаний сети, которую запрещает профиль; базовые тексты `tool.json` нейтральны; `sandbox` CLI печатает
  разрешённые сети; README описывает оба режима и оговорку про хост-`0.0.0.0`. Новый офлайн-тест
  `test/sandbox_network.php` (28 проверок). Check: `php -l` чисто по `src bin test`; оба офлайн-теста ALL OK;
  `tools list` и usage `sandbox` показывают исправленные тексты; `tool.json` изменён в 2 строках описаний.
  Не проверено: реальный контейнер с `bridge` (не было Docker там, где готовились правки).
  `storage/docker.json` не менялся: `network_allowed` всё ещё `["none"]` — чтобы разрешить песочницы
  с интернетом, добавь туда `"bridge"`.
- Память проекта: новый `src/Agent/ProjectMemory.php` читает `MEMORY.md` из корня проекта,
  `BaseAgent::useMemory()` добавляет её в системный промпт (после базового промпта, до подсказки об
  инструментах — префикс остаётся стабильным); `bin/chat.php` загружает её и печатает строку
  `[memory] Память проекта загружена: …` (плюс `--no-memory`; `memory_file`/`memory_max_bytes` = 32768 Б;
  обрезка по границе строки с пометкой модели); тестам блок памяти не подмешивается. Check: `php -l` чисто;
  офлайн-проверки загрузки/обрезки/отказа путей/порядка промпта; проверка payload против фейкового
  OpenAI-совместимого сервера — системный промпт побайтово одинаков между запросами, память учтена
  в `contextUsed()`. Добавлен первый офлайн-тест `test/project_memory.php` (начало B2).
- MEMORY.md переведён на английский и сокращён (размер контекста); счётчики строк обновлены.
  Check: файл перечитан, структура и номера разделов не изменились.
- Создан MEMORY.md (обход проекта: карта файлов, константы, инварианты, очередь B1…B9).
  Check: `php -l` всех файлов — 0 ошибок; найдено расхождение B1 (`bridge`).
