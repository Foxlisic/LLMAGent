# ISSUE.md — задачи, замечания, идеи

Очередь того, что ещё не сделано. **Не входит в системный промпт** (в отличие от `MEMORY.md`): читай
`doc_outline ISSUE.md` / `doc_section`, когда выбираешь, что делать, или нашёл проблему.

Правила записи (инструмент `memory_update file=ISSUE.md`):
- новая запись — `append` в раздел «Open»: `- **ID. Коротко.** Что не так / что сделать, где в коде (файл, функция).`
  ID — следующий свободный номер `B<N>`; одна запись — одна проблема, 1–3 строки;
- сделано — убери запись из «Open» (`replace` раздела), а в `JOURNAL.md` допиши, что и как проверено;
- решили не делать — перенеси в «Rejected» с причиной в одну строку.

## Перенос на Node.js

Решение 2026-12-04: агент переезжает на Node.js (ES-модули, JSDoc + `tsc` без сборки), одно ядро `lib/`
для CLI и GUI (Electron, LocAI/StrataChat). На время переноса новые функции в PHP не добавляются.
Каждый шаг: модуль + его тесты в `spec/` (те же проверки, что в `test/*.php`) + `npm run check`.

- [x] 1. Каркас: `package.json`, `config.js`, `lib/llm/` (клиент, поток, прокси, реестр моделей), CLI-диалог без инструментов.
- [x] 2. `lib/tools/`: реестр (`tool.json`, validate), `ToolRunner` (spawn без shell, пути, лимиты), команда `tools`;
      настройки Node — в `storage/config.json` (схема в `config.js`), команда `config`; сверка с PHP (`spec/parity.test.js`).
- [x] 3. `lib/agent/`: `BaseAgent` (цикл, контекст, лимиты), сжатие, сворачивание, архив, память; `doc_*`, `memory_update`, `note`;
      консольный диалог через агента; сверка с PHP (`spec/agent-parity.test.js`).
- [x] 4. `lib/sandbox/`: `SandboxManager`, `ProjectExporter`, инструменты `sandbox_*`, команда `sandbox`;
      сверка с PHP на подставном docker (`spec/sandbox-parity.test.js`).
- [x] 5. pandoc: `pandoc_convert`, `pandoc check`; сверка с PHP на подставных pandoc и docker (`spec/pandoc-parity.test.js`).
- [x] 6. Тесты агента (`tests.json`, команда `test`; step25, сверка с PHP: `spec/test-runner.test.js`);
      Node.js 22 + npm в образе песочницы (step26) — модель гоняет `npm ci` / `npm run check` проекта в песочнице.
- [ ] 7. Сверка с PHP (тесты агента на модели в обеих версиях), README/MEMORY/INTERNALS под Node, удаление PHP.

### После удаления PHP (решение 2026-12-04, по опыту первой настоящей работы агента)

- **N1. Лимит шагов инструментов — по умолчанию без лимита.** `max_tool_steps` = 0 → без ограничения
  (агенту на реальной задаче постоянно не хватает шагов); саму настройку оставить.
- **N2. Модель знает, сколько контекста осталось.** Сообщать модели процент свободного контекстного окна,
  чтобы она планировала работу (свернуть, сохранить заметку, закончить) до упора в лимит.
- **N3. Уровень рассуждений на модель.** Настройка в `llm.json` у каждой модели (режим/уровень reasoning),
  передаётся в запрос.

## Open

- **B2. Офлайн-тесты кода (частично).** Есть: `project_memory`, `sandbox_network`, `context_compaction`,
  `chat_folding`, `pandoc_tool`, `pandoc_docker`, `memory_tool`. Добавить: `ProjectExporter` (пути/симлинки),
  `ToolRegistry::validate()`, `ToolRunner::resolvePath()/truncate()`, `ModelRegistry::apply()` с env,
  `Client::consumeChunk()` на заготовленных чанках.
- **B4. Нет `composer.json`/PSR-4** (свой автозагрузчик) — мешает IDE и сторонним тестам; добавить без
  изменения рантайма.
- **B6. Нет `llm add`** — модель добавляется только правкой `llm.json` руками.
- **B7. Остатки `*.locai-*.tmp`** после падения между записью и `rename` (`ProjectExporter`, `PandocTools`,
  `MemoryTools`) — чистить при старте и/или добавить в `.gitignore`.
- **B8. `max_tokens` vs `max_completion_tokens`**: `Client::payload` по умолчанию шлёт `max_tokens`; новым
  моделям OpenAI нужен `max_completion_tokens` (сейчас только через `options` в `llm.json`).
- **B9. Нет `LICENSE`**; README §Свой агент коротко описывает расширение инструментами/агентами.
- **B10. Пароль прокси виден**: `user:pass` из строки прокси попадает в текст ошибок curl и в `llm list`
  (`Client`, `LlmCommand`) — маскировать как `user:***`.
- **B11. JOURNAL расходится с кодом**: запись про SOCKS5 говорит о `CURLOPT_PROXYUSERPWD`, а логин/пароль
  передаются внутри `CURLOPT_PROXY`. Опечатка в комментарии `Client.php` («проксиremote»).
- **B12. `ProjectMemory::load()` не проверяет символьную ссылку** — `MEMORY.md` может указывать за пределы
  проекта (`is_link()` → не подгружать).
- **B13. Архив диалога только в памяти процесса** (`ChatArchive`): после перезапуска `read_chat_message` не
  видит прошлых сеансов. Если понадобится — JSONL в `storage/`; RAG по эмбеддингам — только если поиска
  подстрокой не хватит.
- **B14. pandoc: контейнер на каждый файл** (~0.5–1 с холодного старта). Если на пачках заметно — один
  `docker run` на вызов инструмента.

## Rejected

(пусто)
