# JOURNAL.md — журнал изменений проекта

# Правило

### Dockerfile: `poppler-utils` для растеризации PDF → JPG/PNG (пока только образ)

- `docker/php/Dockerfile`: `poppler-utils` в первом apt-блоке (`pdftocairo`, `pdftoppm`, `pdfinfo`); в smoke-проверке
  pandoc-слоя шаг PDF → JPG: `pdftocairo -jpeg -r 100 /tmp/ok.pdf /tmp/ok-page` + проверка JPEG-магических байт
  (`od -An -tx1 -N3 "$(ls /tmp/ok-page*.jpg | head -n 1)" | tr -d ' \n' | grep -qx ffd8ff`) — сборка падает, если
  растеризатора нет. Имя страницы не фиксируем (`-singlefile` для `-jpeg` не гарантирован; при ≥10 страницах
  `ok-page-01.jpg`). Комментарии вынесены над блоком `RUN` (комментарий внутри продолжения `\` ломает сборку).
  Ghostscript и ImageMagick не ставим (в Debian `policy.xml` блокирует чтение PDF).
- Пересобрано пользователем, проверено в песочнице: `poppler-utils 25.03.0-5+deb13u4`, `pdftocairo -v` → 25.03.0;
  `pdftocairo / pdftoppm / pdfinfo / pdftotext / pdftops / pdfimages / pdfseparate` в PATH. Цепочка end-to-end:
  `pandoc --pdf-engine=weasyprint --css=storage/pandoc.css` → `%PDF` 13087 → `-jpeg` → `ok-page-1.jpg` 18278,
  магические байты `ffd8ff`; `-png` тоже валиден. Именование: 1 страница → `…-1.jpg`, 12 страниц →
  `…-01.jpg …-12.jpg` (поэтому в тесте глоб). Диапазон страниц: `-f 3 -l 4` → `sel-03.jpg sel-04.jpg`.
  Кириллица рендерится: `pdffonts` → Nimbus-Roman CID Type 0C (OT), embedded+subset (шрифты `fonts-urw-base35`
  через fontconfig); растр проверен PHP GD (`imagecolorat`; `imagegetpixel()` в PHP нет) — чернильные пиксели есть.
  `fonts-dejavu-core`/`fonts-noto` не понадобились.
- Ограничение для внедрения: `show_image` принимает путь только внутри рабочей папки песочницы `/tmp/workspace`
  (ошибка «нужен путь внутри /tmp/workspace») → растеризовать нужно туда, а не в `/tmp`.
- Побочно: weasyprint при каждой конвертации предупреждает и ИГНОРИРУЕТ в `storage/pandoc.css` правила
  `text-rendering: optimizeLegibility` (стр. 15), `@media (max-width: 600px)` (18), `overflow-x: auto` (112, 150),
  `gap: min(4vw, 1.5em)` (149).
- Не сделано: путь PDF → картинка для агента (`sandbox_exec` + `show_image` + `sandbox_export` или отдельный
  инструмент) — см. ISSUE.md § Open. `pandoc_convert` не расширяем: `FORMATS = {pdf, html}`,
  `INPUT_EXT = md/markdown` (`lib/tools/pandoc-tools.js:48-51`).

## 2026-12-11 — GIF-экспорт на чистом C: перенесён в `tools/gif/` (код предназначен для другого проекта)

Написан и проверен в песочнице (не в проекте) автономный `gifenc.h` (~336 строк, только libc):
палитра 6×6×6 + дизеринг Bayer 4×4, LZW-кодер (хеш-таблица 8192, до 4096 кодов), LZW-декодер для
проверки круга, запись GIF87a: `gif_write_header` (GCT), `gif_write_gce`, `gif_write_frame`,
`gif_write_loop` (NETSCAPE2.0), `gif_write_indexed`, `gif_write_rgb`.

Проверено в песочнице (PHP GD как независимый декодер + самописный парсер блоков):
- round-trip encode→decode: 8 профилей данных (mix/blocks/coprim/sparse/const/overflow 500k/tiny1/tiny2) — OK;
- анимация 12 кадров 160×120 (73 КБ, 2.54 бит/пиксель на кадр): все 12 кадров декодируются побайтно верно,
  GD читает те же индексы, что записал кодер;
- размер: 320×200 градиент 52 КБ, сплошной кадр 0.04–0.13 бит/пиксель.

Найденные при проверке ловушки GIF (то, на чём реально спотыкаешься):
1. после Image Descriptor обязателен байт LZW minimum code size (его забыли — файл читался «криво»);
2. у GCE должен быть terminator 0x00 после 4 байт данных;
3. правило роста ширины кода в LZW отложенное: кодер повышает `code_size` при `next_code > (1<<code_size)`,
   декодер — при `next >= (1<<code_size)`; перепутать их = «BAD code» на середине файла;
4. случай Kwee-Kwitsch (`code == next`) в декодере;
5. тесты сами баговали: декодеру надо передавать длину блока ВМЕСТЕ с байтами длин подблоков.

Вывод для ответа: формат простой (заголовок + палитра + блоки), сложно только в LZW-таблице и в
«правилах ширины кода»; всё это ~300–400 строк C и несколько часов с проверкой чужим декодером.

## 2026-12-09 — lens вынесен в отдельный проект (step46)

- `tools/lens/lens.js` и `spec/lens.test.js` — вне LocAI: отдельный проект `lens` (архив lens-20261209.tgz: `lens.js`,
  `test/`, `package.json`, `Makefile`, `README.md`). Здесь убраны: `tools/`, цель `make lens`, `tools/**/*.js` в
  `jsconfig.json`, строка в MEMORY, B18 в ISSUE. Записи журнала о lens ниже оставлены как история.
- Проверено: `npm run check` (189 тестов — минус 11 тестов lens); в проекте lens — `npm run check` (11 тестов).

## 2026-12-09 — Рабочая папка чата в шапке (step45)

- Случай: новый чат унаследовал рабочий каталог прежнего проекта, и агент молча писал код туда. Теперь справа в
  шапке чата серым — рабочая папка (полный путь в подсказке, «унаследована», если не своя); щелчок — окно выбора
  папки, выбранная сохраняется в свойства чата (root), со следующего вопроса агент работает в ней.
- `gui/renderer/index.html`, `renderer.js` (`showRoot`, `pickRoot`), `styles.css` (`.chat-root`).
- Основа шага — файлы с Диска (temp) поверх step44: правки gui_maximized, tools/lens, Dockerfile (AsmOS) уже в ней.
- Проверено: `npm run check` (200 тестов), сквозной прогон окна (путь по умолчанию, выбор папки через заглушку
  диалога → свойства чата, длинный путь — многоточие слева). Подробно: `doc/step45-gui-chat-root.md`.


## 2026-12-09 — lens: исправлено «зерно» кадра и LOD пола (`tools/lens/lens.js`)

Стеклянный шар (`tools/lens/lens.js`, автономный Node-скрипт) выдавал кадр, покрытый цветным шумом.

- **Причина шума**: джиттер суперсэмплинга был задан в нормированных координатах кадра
  (`const jitter = o.samples > 1 ? 1 : 0` → сдвиг до ±0.5 = полкадра!), поэтому `samples>1`
  усреднял лучи из разных частей сцены вместо одного пикселя. Теперь сдвиг не больше пикселя:
  `jx = (rnd()-0.5) * (2/W)`, `jy = (rnd()-0.5) * (2/H)` (строки ~441-443). Шум соседних
  пикселей (средний перепад яркости): было 26.1 при samples=3 → стало 6.03 (samples=1: 6.08).
- **LOD пола**: вместо «усреднения по 24 выборочным клеткам» (`CAP = 24`) — честный mipmap:
  `mipAvg(ix, iz, k)` усредняет блок 2^k×2^k клеток (с кэшем), уровень подбирается по размеру
  пятна пикселя на полу (`lodLevel` + потолок `MIP_BLOCKS = 8`, `MAX_FOOT = 40`). Пол вдали
  перестаёт шуметь и остаётся читаемой мозаикой.
- `renderScene(partial)` — поправлен JSDoc (`@param {Partial<ReturnType<typeof resolveOptions>>=}`):
  старый `@param o` не совпадал с именем параметра и валился в tsc.
- `jsconfig.json` — в `include` добавлен `tools/**/*.js`: код `tools/` теперь под typecheck.
- `Makefile` — цель `lens` (`make lens [W=1100] [H=760] [IOR=1.52] [CELL=0.25] [SAMPLES=3] [OUT=…]`,
  `XOR=1` — --xor-only); `.gitignore` + `tools/lens/out/`.
- `spec/lens.test.js` — новый тест «суперсэмплинг не даёт зерна»: средний перепад яркости
  соседних пикселей при samples=3 не больше, чем при samples=1 (проверяет, что при возврате
  старого jitter тест падает). Всего в файле 10 тестов.
- Пример кадра: `tools/lens/lens.png` (1100×760, ior 1.52, dispersion 0.012, samples 3, cell 0.25).

Проверено в песочнице (Node 22.23.5, `npm install typescript @types/node`): `npm run check` →
tsc без ошибок, `# tests 199 / # pass 199 / # fail 0`; `make lens W=320 H=220` работает;
`node --test spec/lens.test.js` → 10 pass.
- **`--out` как папка (EISDIR)**: пользователь запустил `--out=.` → `writeFileSync('.')` падал с
  `EISDIR` уже после рендера. Новый экспорт `resolveOutPath(out)`: путь с `/` на конце или
  существующая папка → пишется `lens.png` внутри неё; путь без расширения тоже получает `.png`.
  Путь проверяется до рендера. Тест №10 в `spec/lens.test.js` (11 тестов, `npm test` → 200 pass).

## 2026-12-06 — Окно сразу раскрыто на весь экран (`gui_maximized`)

По просьбе: при открытии окна оно автоматически разворачивается на весь экран.

- `config.js` — новая настройка `gui_maximized` (boolean, по умолчанию `true`): «при открытии сразу развернуть на
  весь экран (`false` — обычное окно 1440×800)»; в `loadConfig()` вошло в `gui.maximized`.
- `storage/config.json` — `"gui_maximized": true` (после `gui_markdown_ms`: тест порядка ключей в
  `spec/config.test.js`).
- `gui/main/chat.js` — `uiSettings()` возвращает `{ markdown_ms, maximized }`; при битом `config.json` —
  `maximized` из `SETTINGS` (окно всё равно открывается).
- `gui/main/main.js` — `createWindow()` читает `uiSettings()` один раз: при `maximized` окно создаётся с
  `show: false` и разворачивается на `ready-to-show` перед `show()` (без прыжка геометрии); иначе как раньше.
  Кнопка «Развернуть/Восстановить» в заголовке работает как прежде — `window:maximized-changed` informs renderer.
- `gui/preload/preload.cjs` — комментарий к `uiSettings` про `{ markdown_ms, maximized }`.
- `spec/gui-chat.test.js` — тест `uiSettings` проверяет обе поля и значения по умолчанию при битом config.json.
- `README.md` (§ окна) и `INTERNALS.md` (раздел GUI) — описание настройки.

Проверено в песочнице (network bridge, `npm ci`): `npm run check` — tsc чисто, 189/189 тестов, golden не
трогали (`gui_*` в эталонах не встречаются). Окно Electron в песочнице не запускается (нет X) — визуально не
проверялось.
После любой правки файлов проекта — запись в раздел текущей даты через `memory_update`
(`file=JOURNAL.md`, `mode=prepend`; нет раздела даты — `mode=create` перед последней датой).
Запись короткая; подробности шага (что, зачем, решения, проверка) — отдельным файлом в `doc/stepNN-….md`.
- Повторный прогон в песочнице (bridge, Node v22.23.5): `npm ci && timeout 550 npm run check` → **160/160 pass, fail 0**
  (tsc прошёл), и отдельно `node --test spec/sandbox-golden.test.js` → 1 pass. B16 закрыт: в `norm()`
  (spec/sandbox-golden.test.js:50-58) подмена `ROOT` → `LOCAI` убрана, эталон (`spec/golden/sandbox-run.json`)
  хранит `/tmp/workspace` как есть — тест одинаково зелёный и на хосте, и внутри песочницы. B15: полный
  `npm run check` в песочнице прошёл за ~19 с, 137/OOM нет → закрыт. Файлы проекта не менялись.

## 2026-12-06 — Проверка гипотезы о провале golden-теста в песочнице (docker-in-docker?)

- Песочница (bridge): `npm ci && node --test spec/sandbox-golden.test.js` — тест прошёл (1 pass). Значит провал
  в прошлом прогоне не из-за docker-in-docker: тест использует подставной docker (`spec/helpers/fake-docker.js:19`
  → `spec/fixtures/fake-docker.js`), настоящего docker в песочнице нет и он не вызывается.
- Истинная причина: `norm()` (spec/sandbox-golden.test.js:50-58) заменяет `ROOT` → `LOCAI`; в песочнице корень
  проекта = `/tmp/workspace` = рабочая папка, поэтому в actual `/tmp/workspace` → `LOCAI`, а эталон остаётся с
  `/tmp/workspace` → 7 различий (строки «Копия проекта — в …», «Переносить можно только из …»).
- Также проверено подозрение B15 (`node --test` vs лимиты песочницы): golden-тест в песочнице прошёл быстро,
  137/OOM не было — подозрение не подтвердилось (для полного `npm run check` остаётся открытым).
- Файлы проекта не менялись; запись в ISSUE.md (B16 уточнён, B15 дополнен).
История правок: дата — что сделано — как проверено. Новые строки добавляются **сверху** (свежее вверху).
Этот файл **не** входит в системный промпт: `MEMORY.md` содержит только актуальное состояние проекта.
Если модели нужна история (зачем принято решение, что именно правили, что уже пробовано) — она читает
этот файл по разделам (`doc_outline JOURNAL.md` → `doc_section` нужной даты).

### Силуэт девушки по картинке через PHP GD (новый файл `draw/silhouette.php`)

- Задача: нарисовать контурами силуэт девушки с картинки 1024×1280 (вид со спины, школьная форма у моря).
- `draw/silhouette.php` (236 строк): формы заданы полилиниями `[x,y]` в координатах исходной картинки
  (волосы, шея, торс, 2 рукава, кисти, пояс, юбка с подолом-зубчиками, складки, воротник, пряди),
  сглаживание — Catmull-Rom (`smooth()`, `sub=12`), обводка — `stroke()` (несколько параллельных `imageline`).
  Три вывода в `draw/`: `silhouette.png` (тёмная заливка + белые детали), `contours.png` (только линии),
  `sketch.png` (контур фигуры на фоне: солнце с веером лучей, пунктирные горизонт и ряды волн).
- Проверено в песочнице (PHP 8.3, GD + Liberation fonts): `php silhouette.php` → 3 PNG 1024×1280;
  геометрия сверена ASCII-снимком `imagecolorat` (голова ~460–700, плечи 700–920, юбка до ~1160, ноги 1150–1280).
- Нашлось про GD: `imagepolygon($im, $flat, $color)` без `num_points` рисует только обводку (заливки нет),
  а с `num_points` → Deprecated; для заливки нужен `imagefilledpolygon()`. Исправлено в `fillShape()`.
- Перенесено в проект через `sandbox_export` (только .php; PNG остались в песочнице и показаны через `show_image`).

## 2026-12-05

- **Автоматизация в окне (step44).** Вместо «Запланированные задачи» — «Автоматизация»: запуски агентов из
  `agents/` — чаты с агентом и папкой проекта. «+» — окно: агент (выпадающий список) и папка («Открыть…»). У
  сообщений агента — кнопки (действия агента, варианты его вопросов), щелчок — сообщение в чат. mindmap в окне:
  «Составить OVERVIEW.md», «Быстрый обзор (без модели)», своё сообщение — вопрос о проекте. Сообщения пользователя
  во всех чатах — Markdown. БД v6 (`chats.agent`, `messages.actions`). Проверено: `npm run check` (189 тестов,
  эталоны без изменений), сквозной прогон окна (создание запуска, кнопки, вопрос «перезаписать?», OVERVIEW.md).
  Подробно: `doc/step44-gui-automation.md`.

- **Свои агенты, первый — mindmap (step43).** Папка `agents/` (agent.json + index.js с `welcome()`/`run()`),
  консоль: `agents [NAME|N]` и `/agents` в диалоге. mindmap спрашивает папку проекта, делает обзор без модели и
  сеансом с инструментами чтения составляет `OVERVIEW.md` (языки, структура, точки входа, путь вызова). Исправлен
  разделитель над кнопками на странице профилей. Проверено: `npm run check` (184 теста, эталоны без изменений),
  прогон агента на заглушке модели (CLI и диалог). Подробно: `doc/step43-agents-mindmap.md`.

- **Профиль в свойствах и мелочи окна (step42).** В свойствах проекта / папки / чата — «Профиль» и «Применить»
  (с подтверждением): значения по умолчанию и сеанс — из профиля. `storage/prompts.json` — промпты базового
  профиля (окно и консоль). Подменю «Персонализация → Профили». Поля растут по тексту; поле ввода — до ×3,
  Enter — подтверждение отправки, Ctrl+Enter — новая строка. Проверено: `npm run check` (179 тестов, эталоны без
  изменений), сквозной прогон окна. Подробно: `doc/step42-gui-profile-apply.md`.

- **Персонализация → Профили (step41).** Заготовки настроек: базовый — storage/*.json (просмотр), свои —
  storage/profiles/<имя>/ с файлами тех же имён и prompts.json, только отличия (JSON Merge Patch). Вкладки: общие
  (модель, распознавание картинок, рассуждения, профиль песочницы), части промптов, инструменты (вкл/выкл,
  описание, свойства и параметры, добавить / удалить). Сохранение проверяет профиль теми же классами, что и агент.
  Проверено: `npm run check` (177 тестов), сквозной прогон окна. Подробно: `doc/step41-gui-profiles.md`.

## 2026-12-04

- **Картинки в ответе и экспорт истории (step40).** `show_image(path)` — PNG/JPEG из песочницы или проекта,
  пересборка как у входящих, номер для `![…](image:N)`; без метки — внизу ответа. «Экспорт истории (отладка)» —
  `storage/sessions/<id>.json`: следующий запрос к модели целиком, контекст, архив; `gui_debug_export` — после
  каждого ответа. Проверено: `npm run check` (173 теста; эталон `tools-api` — новый инструмент), сквозной прогон
  окна. Подробно: `doc/step40-gui-answer-images.md`.

- **Сжатие картинок (step39).** Картинка остаётся в диалоге `chat_image_turns` ходов (3), потом — только её
  отметка; при нехватке контекста картинки прошлых ходов убираются сразу. `read_image(id)` — перечитать картинку
  чата (приходит следующим сообщением). Оценка токенов картинки без base64. Проверено: `npm run check`
  (170 тестов; эталон `tools-api` — новый инструмент). Подробно: `doc/step39-gui-image-compaction.md`.

- **Картинки на вход (step38).** «+», вставка, перетаскивание; main пересобирает картинку (nativeImage → PNG,
  ≤ 1568 px, без метаданных), распознаёт её моделью из свойств «Распознавание картинок» (`vision: true` в
  llm.json), описание — под картинкой; агенту — вопрос с отметками `[Картинка #N …]` и картинки только в этом
  ходе, дальше — отметки. БД v5. Проверено: `npm run check` (167 тестов, эталоны без изменений), сквозной прогон
  окна. Подробно: `doc/step38-gui-images.md`.

- **Свойства: части системного промпта (step37).** Память проекта (до и после MEMORY.md), общие правила
  инструментов, занятый контекст, подсказки инструментов и промпт сжатия диалога — каждая часть своим полем в
  свойствах проекта / папки / чата (`lib/agent/prompts.js`). Без своих текстов промпт прежний байт в байт.
  Проверено: `npm run check` (162 теста, эталоны без изменений), сквозной прогон окна. Подробно:
  `doc/step37-gui-prompt-parts.md`.

- **Окно: меню панели и рассуждения (step36).** Проекты — под пунктом «Проекты» (значок папки), чаты вне проектов —
  под «Чаты» (значок чата); «+» при наведении. Свойство «Рассуждения» (reasoning_effort; по умолчанию — как у
  модели) у проекта, папки и чата; кнопка под полем ввода — меню модели и уровня рассуждений, как в Claude.
  Проверено: `npm run check` (160 тестов), сквозной прогон окна. Подробно: `doc/step36-gui-nav-reasoning.md`.

- **Окно: проекты и свойства (step35, G2).** «Проекты» в панели: у проекта папки одного уровня и чаты без папки,
  «Чаты» — вне проектов; перенос чатов между проектами, папками и «Чатами». Страница свойств — одинаковая у
  проекта, папки и чата: рабочий каталог, модель (llm.json), профиль песочницы (docker.json), главный системный
  промпт, инструменты (по умолчанию все). Наследование — копией при создании; хранятся только отличия от
  настроек по умолчанию. Сеанс чата собирается из его свойств; смена — новый сеанс со следующего вопроса. БД v4:
  прежние папки стали проектами. `gui_markdown_ms` по умолчанию 200 (как в config.json). Проверено:
  `npm run check` (160 тестов, эталоны без изменений), сквозной прогон окна. Подробно: `doc/step35-gui-projects.md`.

- **Окно: прокрутка и порядок блоков (step34).** Во время ответа ползунок справа больше не отбрасывает вниз: лента
  следует за ответом, пока её не сдвинули вверх, прокрутка — не чаще раза за кадр, размышления дописываются в
  один текстовый узел. Частота перерисовки Markdown — `gui_markdown_ms` в `storage/config.json` (333). У ответа
  сверху вниз: шаги, «Размышления», статистика, текст. Проверено: `npm run check` (155 тестов), сквозной прогон
  окна (ползунок во время ответа, шаги, чаты). Подробно: `doc/step34-gui-scroll-layout.md`.

- **Окно: несколько чатов и папки (step33, G1).** Раздел «Чаты» вместо демо-дерева: папки и чаты вне папок, новый
  чат («Создать», карандаш), новая папка; меню «…» — переименовать в строке, в архив / вернуть, удалить с
  подтверждением (папка — чаты в общую область); перетаскивание чата в папку и обратно; «Архив» отдельным
  разделом. Новый чат называется по первому вопросу, архивный возвращается, если в него написали. Свой сеанс
  агента на чат, переключение во время ответа (текущее состояние ответа — из памяти, не из БД). БД v3. Проверено:
  `npm run check` (154 теста), сквозной прогон окна (создание, папка, перенос туда и обратно, архив, удаление,
  перезапуск). Подробно: `doc/step33-gui-chats.md`.

- **Окно: шаги агента (step32, G3).** Вызовы инструментов — отдельным блоком, видны и при свёрнутых
  «Размышлениях»: `[Чтение оглавления] "ISSUE.md" → 303 симв.` (подписи `label`/`brief` в `storage/tool.json`,
  `lib/tools/brief.js`), карточка раскрывает аргументы и результат; песочница и контекст — заметками; под ответом —
  время, токены, ток/с, занятый контекст. Шаги и статистика — в БД (миграция v2). Шрифт +20% вместо +25%, лента
  864px, поле ввода 922px. Проверено: `npm run check` (151 тест, эталоны без изменений), сквозной прогон окна.
  Подробно: `doc/step32-gui-steps.md`.

- **Окно: интерфейс (step31).** «Agent Ask» в заголовке, «Нейроагент» в панели; «Встречи» убраны; уведомление
  скрыто (будет для сообщений модели/ядра); «Отправить», «Голос», «Микрофон» — под полем ввода (голос и микрофон
  серые, отключены); шрифт ленты и поля +25% (`--chat-scale`); «вниз» — только при переполнении; без анимаций
  (панель, прокрутка); Markdown — не чаще ~3 раз/с; подсветка кода highlight.js с автоопределением языка, когда
  блок закрыт. БД окна — `storage/db/agent-ask.db` (без миграции старой). Проверено: `npm run check`, сквозной
  прогон окна (Playwright + xvfb). Подробно: `doc/step31-gui-ui.md`.

- **Окно (GUI) в ask (step30).** StrataChat (LocAI/StrataChat) перенесён в `gui/`: окно, preload и renderer — как
  были, вместо своего клиента модели — агент из `lib/` (инструменты, песочница, pandoc, память, настройки из
  `storage/`). Шаги агента — в «Размышлениях», история чата — в той же SQLite (`~/.config/StrataChat`), после
  перезапуска переписка возвращается агенту. Общий сеанс `lib/app/session.js` для CLI и GUI. Исправлена гонка из
  StrataChat: следующий вопрос сразу после ответа. Проверено: `npm run check` (tsc + 144 теста), сквозной прогон
  настоящего окна (Playwright + xvfb, имитация модели). Подробно: `doc/step30-gui.md`.

- **N1–N3 (step29).** `max_tool_steps` по умолчанию 0 — без лимита (тормоз — лимит контекста). Модель видит занятый
  контекст: `[контекст: занято N% (≈U из L токенов)]` у последнего результата инструментов перед запросом +
  подсказка в системном промпте (`context_notice`). Уровень рассуждений на модель: `reasoning_effort` /
  `reasoning_budget_tokens` в `llm.json` (strata — `high`, как и было по умолчанию у Strata), `--reasoning=LEVEL`,
  `/think` в диалоге, видно в `llm`. Эталоны обновлены (подсказка, строки о контексте). Проверено: `npm run check`
  (tsc + 137 тестов), `LC_ALL=C`. Подробно: `doc/step29-steps-context-reasoning.md`.

- **PHP-версия агента удалена (step28), перенос на Node.js завершён.** Удалены `bin/`, `src/`, `test/`,
  `bootstrap.php`, `config.php`. Сверка с PHP заменена эталонами `spec/golden/*.json` (записаны, пока Node совпадал
  с PHP; `make golden` — обновить после намеренной правки текстов для модели). Тексты для модели про
  `php bin/chat.php`/`config.php` → `node cli/locai.js`/`storage/config.json`. Makefile — на `node cli/locai.js`
  (`install`, `check`, `golden`, `pandoc-check`). README, MEMORY, INTERNALS, ISSUE — под Node. Таймаут команды в
  песочнице: 120 с по умолчанию, до 600 (`npm ci && npm run check` не укладывался в 30). Проверено:
  `npm run check` (tsc + 131 тест), эталоны стабильны при `LC_ALL=C`, патч на чистой копии. Подробно:
  `doc/step28-remove-php.md`.

- **Песочница: rg и 1g (step27).** `npm run check` проекта в песочнице упал на двух тестах `search`: в образе не было
  `rg`. Добавлен `ripgrep` (проверка на сборке), память профиля — 1g (для `npm run check`), подсказка модели
  упоминает rg (PHP и Node одинаково). Тесты `search` пропускаются, если `rg` нет. Проверено: `npm run check`
  (133 теста), без `rg` в PATH — 131 + 2 пропущено, `make offline`. Подробно: `doc/step27-sandbox-rg-memory.md`.

- **Перенос на Node.js, шаг 6, часть 2 (step26).** В образе песочницы — Node.js 22 и npm (стадия `node:22-bookworm-slim`
  в `docker/php/Dockerfile`, проверка версии на сборке). Модель узнаёт об этом из подсказки и описаний
  `sandbox_start`/`sandbox_exec` (одинаково в PHP и Node), в том числе что `node_modules` не копируется и для
  `npm ci` нужна сеть `bridge`. Нужна пересборка образа. Проверено: `npm run check` (tsc + 132 теста),
  `make offline`; сборка образа здесь не проверялась (нет Docker). Подробно: `doc/step26-sandbox-node.md`.

- **Перенос на Node.js, шаг 6, часть 1 (step25).** Тесты агента на модели: `lib/testing/test-runner.js` 1:1 с PHP,
  `node cli/locai.js test [NAME ...] [--list]`, `make node-test`. Сверка с PHP на имитации модели и подставном
  docker: результаты, проверки, ход прогона и запросы к модели совпадают. В `ISSUE.md` записаны отложенные до
  удаления PHP пожелания N1–N3 (лимит шагов, остаток контекста для модели, уровень рассуждений на модель).
  Проверено: `npm run check` (tsc + 131 тест), `make offline`. Подробно: `doc/step25-node-tests.md`.

- **Перенос на Node.js, шаг 5 (step24).** `pandoc_convert` (`lib/tools/pandoc-tools.js`) 1:1 с PHP — одноразовый
  контейнер или pandoc хоста — и `node cli/locai.js pandoc check`. Тесты на подставных pandoc и docker, сверка с
  PHP: ответы, аргументы pandoc и `docker run`, `check()`, файлы проекта совпадают. `max_containers` поднят до 2
  (модель держит свою песочницу, вторая — для ручной работы). Проверено: `npm run check` (tsc + 127 тестов),
  `make offline`. Подробно: `doc/step24-node-pandoc.md`.

- **Перенос на Node.js, шаг 4 (step23).** `lib/sandbox/` — песочница 1:1 с PHP (`SandboxManager`,
  `ProjectExporter`), инструменты `sandbox_*`, команда `sandbox`; песочницы сеанса останавливаются при выходе.
  Тесты — на подставном docker (Docker-демон не нужен), сверка с PHP: ответы и вызовы docker совпадают.
  PHP: `processAlive` считает живыми и Node-владельцев. Проверено: `npm run check` (tsc + 118 тестов),
  `make offline`. Подробно: `doc/step23-node-sandbox.md`.

- **Перенос на Node.js, шаг 3 (step22).** `lib/agent/` — агент 1:1 с PHP (цикл с инструментами, лимиты, оценка
  контекста, сжатие, сворачивание, архив, память), `doc_*`, `memory_update`, `note`, `read_chat_message`,
  `search_chat`; консольный диалог через агента. Сверка с PHP: системный промпт, оценка контекста, сжатие,
  сводка, правки памяти — совпадают. Проверено: `npm run check` (tsc + 105 тестов), `make offline`.
  Подробно: `doc/step22-node-agent.md`.

- **Исправлен тест под русскую локаль (step21).** `spec/tool-runner.test.js` ждал английский текст ошибки `ls`;
  теперь проверяет только код, программу и путь латиницей. Правило — в `INTERNALS.md` § Node port.
  Проверено: `npm test` при трёх локалях. Подробно: `doc/step21-fix-locale-test.md`.

- **Перенос на Node.js, шаг 2 (step20).** Настройки Node-версии — в `storage/config.json` (схема и пояснения —
  `config.js`, команда `config`); `lib/tools/` (реестр `tool.json`, запуск инструментов), `lib/support/process.js`,
  команда `tools`; сверка с PHP (`spec/parity.test.js`); папка `doc/` — подробный журнал шагов.
  Проверено: `npm run check` (tsc + 83 теста), `make offline`. Подробно: `doc/step20-node-tools.md`.

- **Перенос на Node.js, шаг 1 (step19).** Решение: агент переезжает на Node 22 (ES-модули, JSDoc + `tsc`
  без сборки), одно ядро `lib/` для CLI и GUI (Electron). `package.json` (зависимость `socks-proxy-agent`;
  dev: `typescript`, `@types/node`), `jsconfig.json`, `config.js` (ключи = `config.php`). `lib/llm/`: `Client`
  (`node:http(s)`, поток SSE с разрывом символов между кусками, склейка tool_calls по index, сервер без потока,
  SOCKS5 через `socks-proxy-agent`, отмена `AbortSignal`, таймауты соединения и запроса, пароль прокси
  скрыт в сообщениях — закрывает B10 для Node), `Response`, `ModelRegistry`, `LlmError`, `proxy.js`.
  `cli/locai.js`: `llm [use]`, `--models`, вопрос, диалог без инструментов, Ctrl+C прерывает ответ.
  `spec/`: 43 теста (имитация сервера модели, свой SOCKS5-сервер с логином). Makefile: `node-install`,
  `node-check`, `node-chat`. План переноса — `ISSUE.md`, правила — `INTERNALS.md` § Node port.
  Проверено: `npm run check` (tsc + 43 теста), `make offline` (PHP не тронут).

- **ISSUE.md в каждом сеансе (step18).** Шапка блока памяти (`ProjectMemory::HEADER`) и `MEMORY.md` велят перед
  работой над кодом открыть «Open» в `ISSUE.md` (doc_outline → doc_section), а сделанный пункт убрать оттуда и
  записать в JOURNAL.md — для любых задач, не только самоулучшения. Проверено: `make offline`.

## 2026-12-03

- **MEMORY.md сокращён (step17): 16.8 → 5.8 КБ.** Подробности — в новый `INTERNALS.md` (не в промпте): все
  константы и лимиты, факты о песочнице (compose, метки, экспорт, сети), pandoc, полный список проверок. Карта
  файлов ужата (группы, без мелких классов и счётчика строк), поток и инварианты сжаты без потери смысла
  (12 → 7 пунктов), устаревшее «`network_allowed` ещё `["none"]`» убрано. `INTERNALS.md` добавлен в
  `memory_edit_files`; шапка блока памяти (`ProjectMemory::HEADER`) перечисляет README/INTERNALS/ISSUE/JOURNAL
  и когда их читать. Проверено: `make offline`.

- **`memory_update` + ISSUE.md (step16).** Новый `src/Tools/MemoryTools.php` (обработчик `memory.update`): правка
  одного раздела `MEMORY.md` / `ISSUE.md` / `JOURNAL.md` (`memory_edit_files` в `config.php`) — `replace`, `append`,
  `prepend`, `create` (в конец или перед разделом); заголовок уровня раздела в тексте отклоняется, повтор
  заголовка раздела убирается; лимит `memory_max_bytes` для памяти и 256 КБ для остальных; не симлинки; tmp +
  rename. Память меняется со следующего сеанса (системный промпт в сеансе постоянен). Разбор Markdown вынесен в
  `src/Support/Markdown.php` (общий с `DocTools`). Очередь улучшений из `MEMORY.md` §8 перенесена в `ISSUE.md`
  (только открытые пункты + замечания ревью B10–B14), в памяти — ссылка; шапка/подвал блока памяти
  (`ProjectMemory`) отправляют находки в ISSUE.md, историю — в JOURNAL.md через `memory_update`.
  `make pack`: дата и время в имени архива (`ask-20261203-2014-<коммит>.tgz`), в `REVISION` — дата коммита и
  время упаковки. Проверено: `test/memory_tool.php` (новый), `make offline` (7 тестов), `make pack` во временном
  git-репозитории.

- **`make pack` (step15).** Архив проекта для работы с Claude через tgz: `../<папка>-<короткий коммит>.tgz`
  (`OUT=папка`), без `.git`, `.idea`, `vendor`, `node_modules`, `.env`, `*.tgz`, `storage/sandboxes`,
  `storage/test-results`; внутри `REVISION` — полный коммит, ветка, дата и `git status --porcelain`
  (создаётся перед упаковкой и удаляется, на всякий случай в `.gitignore`). README §Makefile, `make help`.
  Проверено: временный git-репозиторий с мусором (sandboxes, vendor, .env) — в архив не попал, REVISION на месте.

- **pandoc в контейнере (шаг 2, step14).** Сборка падала: у pandoc нет ключа `--list-formats` → в
  `docker/php/Dockerfile` `--list-output-formats` и пробные конвертации md → html (`--embed-resources`) и
  md → pdf (weasyprint, проверка сигнатуры `%PDF`). `PandocTools`: `mode` (`docker` по умолчанию | `host`);
  в docker — одноразовый `docker run --rm` образа песочницы на файл: `--network none`, `--read-only` + tmpfs `/tmp`,
  `--cap-drop ALL`, `no-new-privileges`, не root, лимиты профиля, проект ro в `/project`, css ro в
  `/style/pandoc.css`, результат во временную папку хоста `/out` → tmp рядом с целью → rename; внутри `timeout`,
  снаружи +30 с и `docker rm -f` по имени. Выбран вместо служебной песочницы (NEXT.md §1 A/B/C): не нужны
  `max_containers: 2`, экспортёр и остановка при выходе; закрывает чтение файлов хоста через `file://`/вложения
  weasyprint. HTML теперь самодостаточный (`--embed-resources`, стили и картинки внутри), картинки ищутся от
  папки `.md` (`--resource-path`). `pandoc check` показывает режим, docker, версии в образе. `bin/chat.php`:
  `pandocOptions()` берёт образ/лимиты из `docker.json`. Описания (`tool.json`, `docker.json`, HINT) больше не
  обещают хост. Проверено: новый `test/pandoc_docker.php` (35 ok, подставной docker), `test/pandoc_tool.php`
  (режим host), `make offline` (6 тестов), режим host с настоящим pandoc 3.1 (html: картинка и css встроены).
  Реальную сборку образа и docker-режим проверяет пользователь.
- **NEXT.md.** Новый файл в корне: план следующей итерации — перенос `pandoc.convert` с хоста внутрь контейнера (шаг 1, Dockerfile, уже сделан): варианты архитектуры (отдельный `SandboxManager` vs реестр песочниц `SandboxTools`, чем читать бинарный PDF, как не обрезать файл, что делать с `max_containers: 1` и `--no-sandbox`), список файлов/констант к правке (config.php, docker.json, PandocTools, SandboxTools, bin/chat.php, storage/tool.json, test/pandoc_tool.php, MEMORY.md, README.md), инварианты 3/4/9 и инвариант 1 (описание инструмента статично), порядок шагов и проверки. Проверено: diff/перечитывание фактов по коду (номера строк указаны как ориентир).
- **pandoc внутрь песочницы (шаг 1: Dockerfile).** `docker/php/Dockerfile`: в тот же `apt-get` добавлены
  `pandoc weasyprint fonts-urw-base35 fonts-liberation` (из Debian: trixie — pandoc 3.1.11 / weasyprint 62.3,
  bookworm — 2.17 / 57.2), отдельный `RUN`-самопроверка `pandoc --version` + `pandoc --list-formats | grep -qx html5`
  + `weasyprint --version` (падает на сборке, а не в диалоге) и комментарий о том, как убрать PDF-движок
  (`pandoc.pdf_engine = ''`). Код пока не менялся: `PandocTools`/`pandoc check` всё ещё работают по хосту —
  перенос вызова в контейнер следующий шаг. Проверено: `diff` со старым файлом, версии пакетов по packages.debian.org
  (реальной сборки образа в песочнице не делал — нет root/apt в контейнере).

- **Сворачивание диалога (step13).** Новые `src/Agent/ChatArchive.php` (архив сессии: у каждого сообщения
  постоянный номер `#N`, оригинал хранится после сжатия/сворачивания, поиск подстрокой) и
  `src/Agent/ChatFolder.php` (партия старых ходов → сводка: итог от модели + заметки `note` дословно +
  строки «Ход» `#id …`). `BaseAgent`: все добавления через `push()`, откат `rollback()`, `fold()` при заполнении
  > `chat_fold_at` (0.6) до ~`chat_fold_to` (0.3), последние `chat_keep_turns` (2) хода не трогаются;
  сводка — отдельное `user`-сообщение сразу после системного (кеш начала контекста не ломается);
  `onNotice()` → `[context] свёрнуто …` в чате. Инструменты `read_chat_message(id, offset)` и `search_chat(query)`
  (обработчики `agent.read_message`/`agent.search_chat`). Пометка сжатия теперь называет `read_chat_message(id=N)`.
  `config.php`: `chat_fold_at/to/keep_turns/llm`. Проверено: `test/chat_folding.php` (26 ok), прежние офлайн-тесты
  зелёные, прогон с имитацией сервера модели (8 вопросов, контекст 4000 → две партии, итог пишет модель).

- SOCKS5-прокси для запросов к модели (`src/Llm/Client.php`, `src/Llm/ModelRegistry.php`,
  `config.php`, `src/Cli/LlmCommand.php`, README §Модели): строка `socks5://[user:pass@]host:port`,
  `socks5h://...` или `host:port`; только SOCKS5 (другие схемы → `LlmException`). `CURLOPT_PROXY` /
  `CURLOPT_PROXYTYPE` / `CURLOPT_NOPROXY` / `CURLOPT_PROXYUSERPWD` ставятся в `handle()`; запросы к
  локальным адресам (127.0.0.1/localhost/::1) через прокси не гонятся (`usesProxy()`), чтобы не ломать
  Strata/Ollama на хосте. Приоритет: `LOCAI_PROXY` > `proxy` модели в `llm.json` > `proxy` в `config.php`
  (новый ключ, `''` = напрямую); в `llm.json` `proxy` проверяется на строку; `llm list` показывает прокси;
  текст ошибки curl теперь упоминает прокси. Проверено: `php -l` по src/bin/bootstrap/config (ошибок нет);
  поведение с реальным прокси проверяет пользователь.

- **Проверка `pandoc_convert` на хосте + ревизия очереди (переписан `NEXT.md`).** Хост (подтвердил пользователь): `php bin/chat.php pandoc check` зелёный — pandoc 3.1.13, weasyprint 66.0, css `storage/pandoc.css`, formats pdf+html. Реальные конвертации инструмента: `README.md → README.pdf` (109.8 КБ) и `NEXT.md → NEXT.html` (9.4 КБ); в HTML есть `<link rel="stylesheet" href="/home/fox/ai/ask/storage/pandoc.css">` — `--css` доезжает, но путь **абсолютный** и стили подключаются ссылкой (HTML не самодостаточен вне машины; для PDF не важно) — правку сознательно не делали, зафиксировано как наблюдение. Артефакты пробной конвертации `README.pdf`/`NEXT.html` удалены пользователем вручную (агент файлы не удаляет). Проверено в песочнице (pandoc там нет): `make lint` → lint: OK, `make offline` → 4 теста зелёные (project_memory, sandbox_network, context_compaction, pandoc_tool 84/0). Ревизия кода: `PandocTools::__construct()` уже читает `max_input_bytes`/`max_output_bytes` из `$opts` (строки 63-64) — их не хватает только в секции `pandoc` в `config.php`; `PandocTools::convert()` private (строка 151), поэтому CLI-подкоманды `pandoc convert` нет (`PandocCommand::run()` знает только `check`); `INPUT_EXT = [md, markdown]` (строка 36) — `.txt`/`.html` как источник отсекаются (в тесте есть проверка «не-.md как источник отклонён», менять вместе с этим). NEXT.md переписан: статус хост-проверок, закрытые вопросы, очередь N1-N7, заметки по безопасности. Файлов проекта в этот заход не менялось (кроме `NEXT.md`).- **Конвертация документов: `pandoc_convert` (pandoc на хосте).** Новый `src/Tools/PandocTools.php` (обработчик `pandoc.convert`), `src/Cli/PandocCommand.php` (`php bin/chat.php pandoc check`), `storage/pandoc.css`, секция `pandoc` в `config.php` (bin/css/pdf_engine/timeout 60/max_files 10), инструмент в `storage/tool.json` (16 → 17), подключение в `bin/chat.php` (подкоманда `pandoc` + регистрация в цепочке инструментов, только если pandoc есть на хосте). Форматы строго pdf/html, вход только `.md`/`.markdown`, пути внутри корня, `.git` запрещён, запись через временный файл + rename, чужие файлы не перезаписываются (кроме `overwrite=1`), без pandoc инструмент модели не предлагается, без PDF-движка описание честно обещает только html. Офлайн-тест `test/pandoc_tool.php` (84 проверки, на подставных `bin/pandoc`/`bin/weasyprint`, без сети и Docker) добавлен в `make offline`. Правки этого захода: в `PandocTools::resolveInputs()` сообщение «не файл» теперь называет допустимые расширения (`— не файл (нужен .md или .markdown)`); в тесте — вывод `pandoc 9.99` на `--version` у подставного pandoc, границы слова для запрещённых форматов (`\bdoc\b` вместо подстроки: раньше ложно срабатывало на слове «pandoc»), проверка регистра формата по логу argv (`--to=html5`), сбойный вызов с корректным `output=docs/report.html` (с `output=…pdf` он отсекался раньше по расширению и до фейкового pandoc не доходил), `@unlink(docs/guide.html)` перед проверкой исчезнувшего pandoc. Проверено: `php -l` (src/bin/test + bootstrap/config), `php test/pandoc_tool.php` → ALL OK (84 ok, 0 FAIL), `make offline` (4 теста), `php bin/chat.php --no-sandbox --no-tools hi`. Открытый вопрос NEXT.md про `putenv` закрыт дампом: `Support\Process` наследует окружение, менять его не нужно.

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
