# Шаг 19 — перенос на Node.js, итерация 1: слой модели и CLI

**Патч:** `locai_basemodel_step19-node-llm.patch` · **Основа:** `94531cb` + шаги 17–18 · **Дата:** 2026-12-04

## Зачем

Агенту нужен GUI (Electron, LocAI/StrataChat), а консоль остаётся. Решено перенести агента с PHP на
Node.js целиком, с общим ядром для CLI и GUI. Требования: ES-модули, без шага сборки, всё важное — под
тестами, внешняя зависимость допустима для SOCKS5-прокси. Первая итерация — то, без чего нет ничего
остального: обращение к модели.

## Что изменилось

- `package.json` — `"type": "module"`, Node ≥ 22 (Electron 45 несёт Node 22), зависимость
  `socks-proxy-agent`; скрипты `test`, `typecheck`, `check`, `chat`. `package-lock.json` — в репозитории.
- `jsconfig.json` + dev-зависимости `typescript`, `@types/node` — проверка типов по JSDoc (`// @ts-check`)
  без компиляции: `npm run typecheck`.
- `config.js` — те же ключи, что `config.php` (тест следит за расхождением).
- `lib/llm/` — общее ядро, ничего не печатает:
  - `client.js` — `Client`: `/v1/models`, `chat()`, `stream()`. `node:http(s)` вместо `fetch`: у встроенного
    `fetch` (undici) нет SOCKS. Поток SSE разбирается построчно (`parseSseLine`, `consumeChunk`), вызовы
    инструментов склеиваются по `index`; `res.setEncoding('utf8')` склеивает многобайтовые символы на
    границах кусков. Таймаут соединения — на сокете, таймаут запроса — на весь запрос. Отмена:
    `{signal}` (AbortSignal) — ответ с `finishReason: 'stopped'`, будущая кнопка «Стоп».
  - `proxy.js` — разбор `socks5://[user:pass@]host:port`, правило «удалённый прокси не для локального
    сервера модели», `mask()` — пароль никогда не попадает в вывод (в PHP он виден — пункт B10).
  - `response.js`, `errors.js` (`LlmError`), `model-registry.js` (`llm.json`, выбранная модель, переменные
    `LOCAI_*`; окружение передаётся параметром — для тестов), `index.js`.
- `cli/locai.js` — `llm [use NAME]`, `--models`, один вопрос, диалог (`/help`, `/reset`, `/exit`,
  `--no-think`); Ctrl+C во время ответа прерывает ответ, в приглашении — выход. Системный промпт тот же,
  что у `ChatAgent` в PHP. На `tools`/`sandbox`/`test`/`pandoc` — сообщение «пока только в PHP».
  `cli/output.js` — разбор аргументов, вывод размышлений, строка статистики.
- `spec/` — тесты на `node:test`: имитация сервера модели (`helpers/mock-llm.js`, сценарии ответов),
  свой SOCKS5-сервер с логином (`helpers/socks5.js`) — проверяет, что запрос реально идёт через прокси и
  имя резолвит прокси.
- `Makefile` — `node-install`, `node-check`, `node-chat`; `.gitignore` — `node_modules/`.
- Документы: README § Node.js, план в `ISSUE.md` § Перенос на Node.js, правила в `INTERNALS.md` § Node port.

## Решения

- **JS + JSDoc, не TypeScript** — нет сборки, как и в PHP; типы всё равно проверяются.
- **Раскладка** `lib/` (ядро, без консоли и Electron) / `cli/` / `spec/` — конечная, PHP-папки `src/`,
  `bin/`, `test/` удалятся в конце переноса без переездов.
- **1:1 с PHP сначала** — поведение меняется отдельными шагами; тексты для модели копируются байт в байт
  (иначе на Strata пропадёт кеш начала контекста).
- PHP-версия остаётся рабочей до конца переноса; новых функций в PHP на это время нет.

## Проверка

`npm run check` — tsc и 43 теста; `make offline` — PHP-тесты не тронуты. С настоящей Strata не
проверялось (в среде разработки её нет).

## Как проверить самому

```bash
make node-install && make node-check
node cli/locai.js llm
make node-chat Q="привет"     # живой ответ модели; Ctrl+C посреди ответа — ответ прерывается
```

## Что дальше

Итерация 2: реестр инструментов, запуск команд, команда `tools`.
