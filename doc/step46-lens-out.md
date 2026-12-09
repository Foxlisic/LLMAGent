# Шаг 46 — lens вынесен из LocAI в отдельный проект

**Патч:** locai_basemodel_step46-lens-out.patch · **Основа:** step45 · **Дата:** 2026-12-09

## Зачем
`tools/lens/lens.js` (raytracing стеклянного шара) — автономный скрипт, к агенту отношения не имеет; дальше
развивается отдельно.

## Что изменилось
- Удалены `tools/lens/lens.js`, `spec/lens.test.js`; цель `lens` в `Makefile`; `tools/**/*.js` в `jsconfig.json`;
  строка `tools/lens/lens.js` в MEMORY; B18 в ISSUE.
- Отдельный проект — архив `lens-20261209.tgz`: `lens.js` (вывод по умолчанию `out/lens.png`), `test/lens.test.js`
  (11 тестов), `package.json` (`npm test`, `npm run check` — tsc + тесты), `Makefile` (`make lens`, `test`, `check`),
  `README.md`, `jsconfig.json`, `.gitignore`.

## Проверка
LocAI: `npm run check` — 189 тестов. lens: `npm run check` — tsc без ошибок, 11 тестов; `make lens` пишет PNG.
