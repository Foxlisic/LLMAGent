# Шаг 26 — итерация 6, часть 2: Node.js в образе песочницы

**Патч:** `locai_basemodel_step26-sandbox-node.patch` · **Основа:** архив `ask-20261204-0931-5c8f69e` · **Дата:** 2026-12-04

## Зачем

План переноса, пункт 6: модель должна проверять JS-проекты — в первую очередь сам LocAI — прямо в
песочнице: `npm ci`, `npm run check` (tsc + `node --test`). До шага в образе был только PHP.

## Что изменилось

### `docker/php/Dockerfile`

- Новая первая стадия `FROM node:${NODE_VERSION}-bookworm-slim AS node` (`ARG NODE_VERSION=22`); из неё в
  образ песочницы копируются `node` и `node_modules/npm`, ссылки `npm`/`npx` — как в официальном образе.
  Так же, как composer (`COPY --from=composer:2`): без apt-репозиториев NodeSource и ключей.
- Проверка на сборке: `node --version`, `npm --version`, мажорная версия ≥ 22 — сборка падает, а не диалог.
- `libstdc++6` явно в списке apt (node от неё зависит; в образе она и так была через ICU).
- `NPM_CONFIG_UPDATE_NOTIFIER/FUND/AUDIT=false` — npm не ходит в сеть сверх нужного и не шумит в выводе.

### Что видит модель (одинаково в PHP и Node — `src/Tools/SandboxTools.php`, `lib/tools/sandbox-tools.js`)

- Подсказка: «Docker-контейнер с PHP CLI, composer, sqlite и Node.js (npm)»; без сети не сработают и
  `npm install/ci`; новая фраза: «node_modules в песочницу не копируется: Node-проекту сначала нужен npm ci, а
  для него — сеть bridge».
- Описание `sandbox_start` — «PHP CLI, composer, sqlite, Node.js/npm»; ответ `sandbox_start` без сети
  упоминает `npm install/ci`; строка `[sandbox]` про сеть bridge — `composer/npm/apt/curl`.
- `storage/tool.json` — `sandbox_exec`: «php, composer, sqlite3, node/npm»; `storage/docker.json` — описание
  профиля.

### Документация

README (состав образа, шаг переноса), MEMORY.md (строка про песочницу: Node, 2 контейнера), ISSUE.md
(пункт 6 закрыт), JOURNAL.md.

### Тесты (`spec/`, всего 132)

- `sandbox.test.js` — новый тест: в Dockerfile две стадии, последняя — php, Node 22 копируется и
  проверяется; подсказка и описания `sandbox_start`/`sandbox_exec` говорят про Node, npm и `npm ci` с сетью.
- Сверка с PHP (`sandbox-parity.test.js`) подтверждает, что новые тексты совпадают в обеих версиях.

## Решения

- **Node в том же образе, а не отдельный профиль `node`.** Отдельный профиль потребовал бы параметра
  профиля у `sandbox_start`, второго образа и правил выбора для модели; а проекту вроде LocAI нужны и PHP
  (сверка), и Node одновременно. Один образ: модель ничего не выбирает, `sandbox_start` прежний.
- **`node_modules` по-прежнему не копируется** (`copy_exclude`): он большой и собран под хост. Вместо этого
  `npm ci` в песочнице — нужна сеть `bridge`, модель об этом знает из подсказки.
- Тексты для модели в PHP поменяны вместе с Node — иначе разошлась бы сверка; новой функциональности в PHP
  нет.

## Проверка

`npm run check` — tsc без ошибок, 132 теста; `make offline` — 7 PHP-тестов. **Сборка образа не проверялась**
(в среде разработки нет Docker).

Возможные места, которые стоит посмотреть на настоящем Docker: `npm run check` внутри песочницы при лимитах
профиля (512m памяти, 128 процессов) — `node --test` запускает файлы тестов параллельно по числу ядер хоста;
если упрётся в память (код 137) — поднять `memory` в `docker.json` или запускать
`node --test --test-concurrency=2 "spec/**/*.test.js"`.

## Как проверить самому

```bash
git apply locai_basemodel_step26-sandbox-node.patch && make node-check
node cli/locai.js sandbox build                     # пересборка образа (нужен интернет)
node cli/locai.js sandbox start --network=bridge    # id
node cli/locai.js sandbox exec ID "node --version && npm --version"
node cli/locai.js sandbox exec ID "npm ci && npm run check"
node cli/locai.js sandbox stop ID
```

## Что дальше

Итерация 7: сверка на настоящей модели (тесты агента в обеих версиях), README/MEMORY/INTERNALS под Node,
удаление PHP. После неё — отложенные N1–N3 из `ISSUE.md`.
