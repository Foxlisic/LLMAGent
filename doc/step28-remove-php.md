# Шаг 28 — итерация 7: удаление PHP-версии агента

**Патч:** `locai_basemodel_step28-remove-php.patch` · **Основа:** состояние после step27 (архив `ask-20261204-0931-5c8f69e` + step26 + step27) · **Дата:** 2026-12-04

## Зачем

Node-версия умеет всё, что PHP (шаги 19–27), пользователь проверил её на настоящей модели и в песочнице.
Решение: PHP-версию агента убрать, оставить Node. PHP остаётся только **внутри песочницы** — модель по-прежнему
запускает там и `php`, и `node`/`npm` (один образ `docker/php`). Заодно — длительность команд в песочнице:
`npm ci && npm run check` не укладывался в 30 с (код 124).

## Что изменилось

### Удалено

`bin/chat.php`, `src/` (все классы), `test/*.php`, `bootstrap.php`, `config.php`; тесты сверки с PHP
(`spec/parity.test.js`, `agent-parity`, `sandbox-parity`, `pandoc-parity`), `spec/helpers/php.js`, проверка
ключей `config.php` в `spec/config.test.js`, проверка «PHP-очистка не трогает Node-песочницы».

### Сверка с PHP → эталоны (`spec/golden/`)

Пока обе версии жили вместе, Node сверялся с PHP байт в байт. Чтобы эта защита не пропала, результаты
записаны эталонами **до удаления PHP** (в тот же прогон старая сверка прошла: эталоны = вывод PHP с учётом
известных отличий):

- `spec/helpers/golden.js` — `golden(name, value)`: сравнение с `spec/golden/<name>.json` по частям (ошибка
  указывает, что разошлось); `UPDATE_GOLDEN=1` — записать.
- `tools-golden.test.js` (описание инструментов, ответы `read_file`/`head_file`/`tail_file` и ошибки —
  без `rg`/`ls`/`wc`/`file`, их вывод зависит от системы), `agent-golden.test.js` (системный промпт с
  памятью из фиксированного файла, описания, оценка контекста, обрезка памяти, сжатие, сводка, архив,
  `doc_*`/`memory_update` и файлы после правок), `sandbox-golden.test.js` (ответы `sandbox_*`, строки
  `[sandbox]`, все вызовы docker с compose, итоговые файлы), `pandoc-golden.test.js` (host и docker),
  `test-runner.test.js` (результаты, ход прогона, запросы к модели; случай с `list_dir` заменён на `head_file`
  — вывод `ls` зависит от системы).
- Нормализуются пути, случайные id, uid/gid, время.
- Эталоны стабильны при повторных прогонах и при `LC_ALL=C`.

### Тексты для модели — под Node (эталоны обновлены, diff — только эти места)

- `pandoc_convert`: `php bin/chat.php pandoc check` → `node cli/locai.js pandoc check`,
  `php bin/chat.php sandbox build` → `node cli/locai.js sandbox build`, `config.php → pandoc.pdf_engine` /
  `pandoc.mode` → `storage/config.json → pandoc_pdf_engine` / `pandoc_mode`.
- `sandbox_exec`/`sandbox_run`: «по умолчанию 120, максимум 600» (было 30/120).

### Песочница

`storage/docker.json`: `exec_timeout` 120 (было 30), `exec_timeout_max` 600 (было 120). Подсказка CLI:
`sandbox exec ID "команда" [--timeout=СЕК]`.

### Makefile

Все цели — через `node cli/locai.js`. Новые: `install` (`npm ci`), `check` (`npm run check`), `golden`
(обновить эталоны), `pandoc-check`, переменная `TIMEOUT=` для `sandbox-exec`. Убраны `lint`, `offline`,
`node-*` (теперь это обычные цели). `all` = `check` + `test`.

### Документация

- `README.md` — переписан под Node: быстрый старт, состав (`lib/`, `cli/`), Makefile, настройки
  (`storage/config.json`, `config`), модели, инструменты, pandoc, сжатие и сворачивание, свой агент на JS,
  память, песочница (PHP + Node в одном образе), тесты агента, тесты кода и эталоны.
- `MEMORY.md` — карта файлов, поток, ошибки, проверка — под Node.
- `INTERNALS.md` — константы с путями к JS-файлам, раздел «Node port» → «Code rules» (раскладка, строки,
  эталоны, тестовые двойники), список проверок под Node.
- `ISSUE.md` — перенос отмечен как завершённый; N1–N3 — раздел «Next»; B2, B4, B10, B11 (про PHP) → Rejected;
  пути в B7, B8, B12 — на JS; новая B15 — лимиты песочницы и `node --test`.
- Комментарии в коде без ссылок на удалённые PHP-файлы.

## Решения

- **Эталоны вместо удаления сверки.** Тексты для модели (системный промпт, описания, подсказки, ответы)
  влияют на её поведение и на кеш Strata — случайная правка должна быть видна. Намеренная — `make golden` и
  diff эталонов в коммите.
- `processAlive()` по-прежнему признаёт владельцем и `php` — чтобы `cleanup()` не трогал песочницы, если где-то
  ещё работает старая PHP-версия (вреда нет).
- Профиль песочницы остаётся `php` (имя образа `locai/php-sandbox`) — переименование потребовало бы пересборки
  и правки настроек у пользователя без пользы.

## Проверка

`npm run check` — tsc без ошибок, 131 тест (то же при `LC_ALL=C`); эталоны записаны, когда старая сверка с PHP
проходила (10 из 10), и стабильны при повторных прогонах; патч проверен на чистой копии основы.

## Как проверить самому

```bash
git apply locai_basemodel_step28-remove-php.patch && make install && make check
make help
make chat Q="Привет"
make pandoc-check
make sandbox-up NET=bridge && make sandbox-exec ID=... CMD="php -v && node -v && npm ci && npm run check"
make test NAMES="chat_basic"
```

## Что дальше

`ISSUE.md` § Next: N1 (лимит шагов по умолчанию 0), N2 (остаток контекста для модели), N3 (уровень рассуждений
на модель).
