# Шаг 27 — песочница: ripgrep и 1 ГБ памяти

**Патч:** `locai_basemodel_step27-sandbox-rg-memory.patch` · **Основа:** состояние после step26 (архив `ask-20261204-0931-5c8f69e` + step26) · **Дата:** 2026-12-04

## Зачем

Первый прогон `npm run check` самого LocAI внутри песочницы (после step26) упал на двух тестах `search`:
«Программа «rg» не установлена» — в образе не было ripgrep, а инструмент `search` — это `rg`. Заодно
память профиля поднята до 1 ГБ: `npm run check` (tsc + параллельные `node --test`) в 512 МБ тесно.

## Что изменилось

- `docker/php/Dockerfile` — `ripgrep` в apt-списке, `rg --version` в проверке на сборке.
- `storage/docker.json` — `memory`: `1g` (было `512m`; без swap, как и раньше); описание профиля с ripgrep.
  Тот же лимит получают одноразовые контейнеры `pandoc_convert` (берут его из профиля).
- Что видит модель (одинаково в PHP и Node): подсказка — «PHP CLI, composer, sqlite, Node.js (npm) и rg»;
  `sandbox_exec` в `storage/tool.json` — «php, composer, sqlite3, node/npm, rg».
- `spec/tool-runner.test.js` — проверки `search` вынесены в отдельный тест и, как и «Ничего не найдено»,
  пропускаются, если `rg` нет в системе (старый образ песочницы, голая машина), а не падают.
- `spec/sandbox.test.js` — Dockerfile ставит и проверяет ripgrep; подсказка и описание упоминают rg.
- README, INTERNALS, MEMORY — память 1g, rg в составе образа.

## Проверка

`npm run check` — 133 теста; тот же набор с PATH без `rg` — 131 прошёл, 2 пропущено, 0 упало; `make offline` —
7 PHP-тестов. Сборка образа здесь не проверялась (нет Docker).

## Как проверить самому

```bash
git apply locai_basemodel_step27-sandbox-rg-memory.patch && make node-check
node cli/locai.js sandbox build
node cli/locai.js sandbox start --network=bridge
node cli/locai.js sandbox exec ID "rg --version && npm ci && npm run check"
```
