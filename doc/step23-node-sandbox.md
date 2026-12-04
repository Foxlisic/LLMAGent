# Шаг 23 — итерация 4: песочница на Node.js

**Патч:** `locai_basemodel_step23-node-sandbox.patch` · **Основа:** архив `ask-20261204-0718-2b64790` · **Дата:** 2026-12-04

## Зачем

План переноса, пункт 4: песочница в Docker — запуск, команды внутри, запись файлов, перенос результата в
проект, инструменты `sandbox_*` для агента и консольная команда `sandbox`. После шага Node-версия умеет всё,
что PHP, кроме pandoc и тестов агента.

## Что изменилось

### Ядро — `lib/sandbox/` (ничего не печатает, о ходе работы сообщает через `log`)

- `manager.js` — `SandboxManager`, 1:1 с `src/Sandbox/SandboxManager.php`: проверка `docker.json`
  (профили, сети только `none`/`bridge`, `network` входит в `network_allowed`), `start()` (сборка образа,
  если его нет; лимит `max_containers`; compose-файл JSON с метками `locai.*`; проект — только на чтение в
  `/project`, копия `tar | tar` в `/tmp/workspace`; при сбое — откат), `exec()` (`timeout -k 2` внутри,
  потолок `exec_timeout_max`; `timedOut` при 124, `killed` при 137), `putFile()`, `listFiles()`,
  `readFile()`, `stop()`, `stopAll()`, `cleanup()` (песочницы умерших владельцев), `list()`, `describe()`.
  Вспомогательные: `pick`, `copyWarnings`, `processAlive`, `checkId`.
- `exporter.js` — `ProjectExporter`: перенос из песочницы в проект только добавлением и заменой (без
  удалений), проверки до записи (симлинки, файл вместо папки и наоборот, лимиты числа и объёма, исключения
  `.git`/`node_modules`/`vendor`), сравнение по sha1 — неизменённые не трогаются, запись через временный
  файл и `rename`, права заменяемых файлов сохраняются.
- `errors.js` (`SandboxError`), `index.js`; `lib/support/shell.js` — `escapeShellArg()` как в PHP.

### Инструменты и консоль

- `lib/tools/sandbox-tools.js` — `SandboxTools`: `sandbox_start/exec/stop/put_file/run/export`, описания с
  сетями из `docker.json`, подсказка для системного промпта (байт в байт с PHP), `cleanup()` при старте,
  `shutdown()` — остановка песочниц своего сеанса при выходе.
- `cli/sandbox-command.js` — `node cli/locai.js sandbox build|start|exec|put|export|list|stop|cleanup`,
  тексты как в PHP.
- `cli/locai.js` — команда `sandbox`; в диалоге инструменты `sandbox_*` подключаются, если есть
  `docker.json` (флаг `--no-sandbox` — без них); при выходе (обычном, по ошибке, SIGTERM/SIGHUP) песочницы
  сеанса останавливаются. Сообщение «только в PHP-версии» теперь повторяет команду целиком, с флагами.

### PHP

- `src/Sandbox/SandboxManager.php::processAlive()` — владелец считается живым, если в его командной строке
  есть `php`, `node` или `electron` (было — только `php`). Иначе `php bin/chat.php` при старте удалял бы как
  осиротевшие песочницы работающего Node-сеанса. В Node — то же правило.

### Тесты (`spec/`, всего 118)

- `fixtures/fake-docker.js` + `helpers/fake-docker.js` — **подставной `docker`**: хранит контейнеры в
  папке, `exec` выполняет команду по-настоящему в «файловой системе» контейнера (пути `/tmp/…` и
  `/project` подменяются), пишет журнал вызовов (аргументы, stdin, compose-файл). Режимы сбоев:
  `FAKE_DOCKER_DOWN`, `FAKE_DOCKER_NO_IMAGE`, `FAKE_DOCKER_UP_FAIL`. Docker-демон для тестов не нужен.
- `sandbox-parity.test.js` — **сверка с PHP**: один сценарий из 17 вызовов (запуск, команды, запись,
  разовый запуск, перенос с заменой/добавлением/без изменений, ошибки путей, чужой id, остановка) в PHP и
  Node, каждый со своим подставным docker. Совпадают: описания инструментов, подсказка, ответы, строки
  `[sandbox]`, вызовы docker с аргументами, stdin и compose-файлом, итоговые файлы проекта. Сначала тест
  проверяет, что сценарий действительно успешен, — чтобы одинаковые сбои в обеих версиях не сошли за
  совпадение.
- `sandbox.test.js` — перенос `test/sandbox_network.php` (проверка сетей, compose без `privileged`/
  `cap_add`/`devices`, описание при единственной сети `none`) и то, что сценарий сверки не покрывает: Docker
  недоступен, сборка отсутствующего образа, лимит контейнеров, сбой `compose up` с откатом, таймаут и
  потолок таймаута, 137, лимиты записи, все отказы переноса, сохранение прав, осиротевшие песочницы (умер /
  жив / вручную), PHP не считает Node-владельца мёртвым, `shutdown()` только своих, консоль
  `sandbox start/put/exec/list/stop`.
- `cli.test.js` — тест «только в PHP» перенацелен на `test --list`.

## Решения

- **Один к одному с PHP**, включая тексты для модели и вызовы docker (сверка побайтно).
- **Подставной docker вместо настоящего** в тестах: проверяет всё, кроме самого Docker (сеть, лимиты
  памяти и CPU, `cap_drop`). Это проверяется вручную на машине с Docker (команды ниже) — Node-версия даёт
  Docker те же вызовы, что PHP, это подтверждает сверка.
- Владелец песочницы — pid процесса Node; поэтому поправлен `processAlive` в PHP (обе версии работают с
  одними песочницами, пока живут вместе).
- Остановка песочниц при выходе — через `onExit` в `cli/locai.js`; GUI вызовет тот же
  `SandboxTools.shutdown()`.

## Проверка

`npm run check` — tsc без ошибок, 118 тестов (сверка с PHP включена), то же при `LC_ALL=C`; `make offline` —
7 PHP-тестов. Сверка ловит изменение одного символа в подсказке; проверка `processAlive` падает при
возврате старого правила в PHP. С настоящим Docker Node-версия не запускалась (в среде разработки его нет).

## Как проверить самому

```bash
git apply locai_basemodel_step23-node-sandbox.patch && make node-check
node cli/locai.js sandbox start                     # id песочницы
node cli/locai.js sandbox exec ID "php -v && ls"
node cli/locai.js sandbox list
node cli/locai.js sandbox stop all
node cli/locai.js "запусти в песочнице php -r 'echo PHP_VERSION;' и скажи версию"   # агент с sandbox_*
```

## Что дальше

Итерация 5: pandoc — `pandoc_convert`, `pandoc check`.
