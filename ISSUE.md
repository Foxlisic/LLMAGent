# ISSUE.md — задачи, замечания, идеи

Очередь того, что ещё не сделано. **Не входит в системный промпт** (в отличие от `MEMORY.md`): читай
`doc_outline ISSUE.md` / `doc_section`, когда выбираешь, что делать, или нашёл проблему.

Правила записи (инструмент `memory_update file=ISSUE.md`):
- новая запись — `append` в раздел «Open»: `- **ID. Коротко.** Что не так / что сделать, где в коде (файл, функция).`
  ID — следующий свободный номер `B<N>`; одна запись — одна проблема, 1–3 строки;
- сделано — убери запись из «Open» (`replace` раздела), а в `JOURNAL.md` допиши, что и как проверено;
- решили не делать — перенеси в «Rejected» с причиной в одну строку.

## Перенос на Node.js — сделан (2026-12-04)

Агент на Node.js (ES-модули, JSDoc + `tsc` без сборки), одно ядро `lib/` для CLI и GUI (Electron,
LocAI/StrataChat). Шаги 1–7 — `doc/step19…step28`: llm, инструменты, агент, песочница, pandoc, тесты агента,
Node в песочнице, удаление PHP. Пока жили обе версии, Node сверялся с PHP байт в байт; эти результаты
закреплены эталонами `spec/golden/` (что видит модель). Сверка на настоящей модели — вручную пользователем.

## Open

- **G4. GUI: настройки** — модель, рассуждения, рабочий каталог, промпт, инструменты, профиль песочницы — в
  свойствах проекта / папки / чата (шаги 35–36). Осталось: прочие настройки `storage/config.json` без ручной
  правки; пункты «Поиск», «Артефакты» и др. в меню панели — заглушки.
- **A2. Запуск агента не переживает перезапуск окна** — `AgentHost` в памяти: после перезапуска или смены свойств
  агент начинает заново; ответ на незаконченный вопрос («Да» на «перезаписать?») уйдёт в `message()` как новое
  сообщение (`gui/main/agents.js`). Если мешает — сохранять ожидаемый вопрос в БД и при загрузке отвечать «отменено».
- **G6. GUI: голос и микрофон** — кнопки под полем ввода есть, пока отключены (серые).
- **G7. GUI: уведомления** — блок `#notice` над полем ввода скрыт; показывать в нём сообщения модели и ядра
  (свёрнуто, песочница, ошибки настроек).
- **G5. GUI: вызовы инструментов прошлых сеансов не хранятся** — после перезапуска агент видит только тексты
  вопросов и ответов (миграция v2: роль `tool`/вызовы в `messages`).
- **G8. GUI: размер и положение окна не запоминаются** — каждый запуск окно открывается по центру с `1440×800`
  (или во весь экран, `gui_maximized`); выбранные вручную границы не сохраняются. Если понадобится —
  `windowStatePersistence` (Electron 45) или своя запись `getBounds()` в БД/config.

- **B19. Частое сворачивание при большом защищённом хвосте** — если последние `chat_keep_steps` шагов вместе с
  системным промптом больше `chat_fold_to`, `_shrink()` срабатывает почти на каждом шаге мелкими партиями (каждая —
  пересчёт кеша с вопроса хода). Варианты: уменьшать `keepSteps` при нехватке, сжимать и защищённые шаги, порог
  с запасом от размера хвоста (`lib/agent/base-agent.js` `_shrink`, `_protectedFrom`).
- **B20. Описание `note` в `storage/tool.json`** — «после просмотра убираются из контекста» неверно с шага 47
  (убираются по порогу); поправить вместе с эталоном `tools-api.json`.

- **B6. Нет `llm add`** — модель добавляется только правкой `llm.json` руками.
- **B7. Остатки `*.locai-*.tmp`** после падения между записью и `rename` (`lib/sandbox/exporter.js`,
  `lib/tools/pandoc-tools.js`, `lib/tools/memory-tools.js`) — чистить при старте и/или добавить в `.gitignore`.
- **B8. `max_tokens` vs `max_completion_tokens`**: `lib/llm/client.js` по умолчанию шлёт `max_tokens`; новым
  моделям OpenAI нужен `max_completion_tokens` (сейчас только через `options` в `llm.json`).
- **B9. Нет `LICENSE`**.
- **B12. `ProjectMemory.load()` не проверяет символьную ссылку** (`lib/agent/project-memory.js`) — `MEMORY.md`
  может указывать за пределы проекта (`lstat` → симлинк не подгружать).
- **B13. Архив диалога только в памяти процесса** (`ChatArchive`): после перезапуска `read_chat_message` не
  видит прошлых сеансов. Если понадобится — JSONL в `storage/`; RAG по эмбеддингам — только если поиска
  подстрокой не хватит.
- **B14. pandoc: контейнер на каждый файл** (~0.5–1 с холодного старта). Если на пачках заметно — один
  `docker run` на вызов инструмента.

- **B17. Типы и линтер ослаблены**: `jsconfig.json` — `checkJs: true`, но `strict: false` (ошибки типов не блокируют), eslint нет, CI-конфига в репозитории нет (только `make check` локально). Если захочется надёжности при правках `base-agent.js`/`manager.js` — поднимать `strict` по частям (начать с `noImplicitAny`) + простой eslint-конфиг.
### PDF → JPG (растеризация PDF в картинки) — образа не хватает (2026-12-11)

- **Образ дополнен и проверен (2026-12-11):** `poppler-utils` 25.03.0-5+deb13u4 в первом apt-блоке
  `docker/php/Dockerfile` + smoke-шаг PDF → JPG в pandoc-слое. После пересборки (`make sandbox-build`)
  проверено в песочнице: `pdftocairo`/`pdftoppm`/`pdfinfo`/`pdftotext`/`pdftops`/`pdfimages`/`pdfseparate` в
  `/usr/bin`, `pdftocairo -v` → 25.03.0. Цепочка работает end-to-end: `pandoc --pdf-engine=weasyprint
  --css=storage/pandoc.css` → `%PDF` → `pdftocairo -jpeg -r 100` → JPEG (магические байты `ffd8ff`), `-png` тоже.
  `ghostscript`/`imagemagick`/`netpbm` в образе нет (так и задумано).
- Именование страниц (важно для парсинга имён): 1 страница → `out-1.jpg`; 12 страниц → `out-01.jpg … out-12.jpg`
  (ширина нулей зависит от числа страниц; у `pdftoppm` так же). Диапазон: `-f 3 -l 4` → `sel-03.jpg sel-04.jpg`.
  Поэтому в smoke-тесте glob `ok-page*.jpg`, а не фиксированное имя.
- Кириллица рендерится без доп. шрифтов: `pdffonts` → Nimbus-Roman (CID Type 0C OT, embedded+subset) из
  `fonts-urw-base35` через fontconfig; растр проверен PHP GD (`imagecolorat`; `imagegetpixel()` в PHP нет) —
  глифы на месте. `fonts-dejavu-core`/`fonts-noto` не потребовались (по этому тесту).
- **Ограничение для внедрения:** `show_image` принимает путь только внутри рабочей папки песочницы
  `/tmp/workspace` (`/tmp/…` → «Нужен путь внутри /tmp/workspace»). Значит PDF → JPG надо растеризовать
  сразу в рабочую папку (или копировать туда) перед `show_image` / `sandbox_export`.
- `pandoc_convert` этого не делает и не должен: `FORMATS` = pdf|html, `INPUT_EXT` = md/markdown
  (`lib/tools/pandoc-tools.js:48-51`). Расширять не планируем.
- `imagemagick` не ставим: в Debian `policy.xml` блокирует чтение PDF (`rights="none" pattern="PDF"`).
- **Осталось решить:** нужен ли отдельный инструмент агента (свой whitelist входа/выхода и лимиты, счёт
  страниц, работа в `/tmp/workspace`) или хватает `sandbox_exec` + `show_image` + `sandbox_export`
  (лимит экспорта 300 файлов / 10 MiB — многостраничный PDF в JPG в него упирается).
- Побочно (не про PDF→JPG): при рендере `storage/pandoc.css` weasyprint печатает WARNING и **игнорирует**
  правила — `text-rendering: optimizeLegibility` (стр. 15), `@media (max-width: 600px)` → «Expected a media
  type» (стр. 18), `overflow-x: auto` (112, 150), `gap: min(4vw, 1.5em)` (149). Стоит поправить css.
  Также в этой версии pandoc нет флага `--include-in-content-dir`.

## Closed

- **B15. `npm run check` в песочнице упирается в лимиты** — закрыт 2026-12-06: полный `npm ci && npm run check`
  в песочнице (bridge) прошёл зелёным за ~19 с, 137/OOM не было; `--test-concurrency` не нужен.
- **B16. `spec/sandbox-golden.test.js` падал при запуске тестов ВНУТРИ песочницы** — закрыт 2026-12-06 (тест
  зелёный и на хосте, и в песочнице). Причина была не в docker-in-docker (тест использует подставной docker:
  `spec/helpers/fake-docker.js:19` → `spec/fixtures/fake-docker.js`), а в нормализации путей: `norm()`
  (spec/sandbox-golden.test.js:50-58) подменяла `ROOT` → `LOCAI`, а в песочнице `ROOT` == профильная рабочая
  папка `/tmp/workspace`, которая остаётся в эталоне. Исправление: подмена `ROOT` убрана, `/tmp/workspace`
  хранится в эталоне (`spec/golden/sandbox-run.json`, `sandbox-api.json`, `tools-run.json`) как есть.

## Rejected

- **B2. Офлайн-тесты PHP-кода** — PHP удалён; всё перечисленное покрыто `spec/` (exporter, validate,
  resolvePath/truncate, ModelRegistry с env, разбор потока).
- **B4. `composer.json`/PSR-4** — PHP удалён.
- **B10. Пароль прокси виден** — в Node-версии маскируется (`user:***`) везде; PHP удалён.
- **B11. JOURNAL про `CURLOPT_PROXYUSERPWD`, опечатка в `Client.php`** — PHP удалён.
