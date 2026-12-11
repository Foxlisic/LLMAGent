# doc/ — подробный журнал шагов

Здесь по файлу на каждый шаг (итерацию) — и переноса на Node.js, и улучшений. Это развёрнутая версия
записи в `JOURNAL.md`: что и зачем изменилось, какие решения приняты, как проверено и как проверить самому.
`JOURNAL.md` остаётся коротким (одна запись на шаг со ссылкой сюда), `doc/` — чтобы через месяц понять,
почему сделано именно так.

## Имена

`stepNN-кратко.md` — тот же номер и слаг, что у патча (`locai_basemodel_stepNN-кратко.patch`).
Шаги до 19 (PHP-версия) описаны только в `JOURNAL.md`.

| Шаг | Файл | Суть |
|---|---|---|
| 19 | [step19-node-llm.md](step19-node-llm.md) | Перенос на Node.js, итерация 1: слой модели, CLI-диалог |
| 20 | [step20-node-tools.md](step20-node-tools.md) | Итерация 2: настройки в `storage/config.json`, инструменты, команда `tools`, сверка с PHP |
| 21 | [step21-fix-locale-test.md](step21-fix-locale-test.md) | Тест инструментов не зависит от языка системы |
| 22 | [step22-node-agent.md](step22-node-agent.md) | Итерация 3: агент — цикл с инструментами, контекст, память, `doc_*`, `memory_update` |
| 23 | [step23-node-sandbox.md](step23-node-sandbox.md) | Итерация 4: песочница — `SandboxManager`, перенос в проект, `sandbox_*`, команда `sandbox` |
| 24 | [step24-node-pandoc.md](step24-node-pandoc.md) | Итерация 5: `pandoc_convert`, `pandoc check`; `max_containers` 2 |
| 25 | [step25-node-tests.md](step25-node-tests.md) | Итерация 6, часть 1: тесты агента на модели — `TestRunner`, команда `test` |
| 26 | [step26-sandbox-node.md](step26-sandbox-node.md) | Итерация 6, часть 2: Node.js 22 + npm в образе песочницы |
| 27 | [step27-sandbox-rg-memory.md](step27-sandbox-rg-memory.md) | Песочница: ripgrep в образе, память 1g; тесты search без rg пропускаются |
| 28 | [step28-remove-php.md](step28-remove-php.md) | Итерация 7: PHP-версия удалена; сверка с PHP → эталоны `spec/golden/`; Makefile и документация под Node; таймаут песочницы 120/600 с |
| 29 | [step29-steps-context-reasoning.md](step29-steps-context-reasoning.md) | N1–N3: без лимита шагов по умолчанию; модель видит занятый контекст; уровень рассуждений на модель (`--reasoning`, `/think`) |
| 30 | [step30-gui.md](step30-gui.md) | Окно StrataChat перенесено в ask (`gui/`), отвечает агент; общий сеанс `lib/app/session.js` для CLI и GUI |
| 31 | [step31-gui-ui.md](step31-gui-ui.md) | Окно: Agent Ask / Нейроагент, БД в `storage/db/`, кнопки под полем ввода, шрифт +25%, без анимаций, Markdown ≤ 3 раз/с, подсветка кода |
| 32 | [step32-gui-steps.md](step32-gui-steps.md) | Окно: шаги агента отдельным блоком с краткой записью (`label`/`brief` в `tool.json`), карточки с аргументами и результатом, статистика ответа, БД v2; шрифт +20%, лента шире на 20% |
| 33 | [step33-gui-chats.md](step33-gui-chats.md) | Окно: несколько чатов и папки — создать, переименовать в строке, архив, удалить (с подтверждением), перетаскивание между папками и общей областью, переключение во время ответа, БД v3 |
| 34 | [step34-gui-scroll-layout.md](step34-gui-scroll-layout.md) | Окно: прокрутка во время ответа (ползунок не отбрасывает вниз, прокрутка не чаще кадра), `gui_markdown_ms` в config.json, у ответа — шаги, размышления, статистика, текст |
| 35 | [step35-gui-projects.md](step35-gui-projects.md) | Окно: проекты (папки одного уровня, чаты без папки), свойства проекта / папки / чата — рабочий каталог, модель, профиль песочницы, промпт, инструменты — с наследованием при создании; БД v4 |
| 36 | [step36-gui-nav-reasoning.md](step36-gui-nav-reasoning.md) | Окно: проекты и чаты под пунктами «Проекты» и «Чаты» меню панели; уровень рассуждений в свойствах и в меню модели под полем ввода |
| 37 | [step37-gui-prompt-parts.md](step37-gui-prompt-parts.md) | Свойства: все части системного промпта (память, правила инструментов, подсказки) и промпт сжатия — каждая своим полем |
| 38 | [step38-gui-images.md](step38-gui-images.md) | Картинки на вход: пересборка в PNG, распознавание моделью из свойств, отметка в вопросе и вместо картинки в истории; БД v5 |
| 39 | [step39-gui-image-compaction.md](step39-gui-image-compaction.md) | Сжатие картинок: картинка живёт `chat_image_turns` ходов (и меньше при нехватке контекста), потом — отметка; `read_image(id)` |
| 40 | [step40-gui-answer-images.md](step40-gui-answer-images.md) | Картинки в ответе: `show_image` из песочницы или проекта, `![…](image:N)` в тексте, иначе внизу; экспорт истории в `storage/sessions/<id>.json` |
| 41 | [step41-gui-profiles.md](step41-gui-profiles.md) | Персонализация → Профили: клонирование, вкладки (общие, промпты, инструменты), отличия от storage/*.json в storage/profiles/<имя>/ |
| 42 | [step42-gui-profile-apply.md](step42-gui-profile-apply.md) | Профиль в свойствах («Применить» с подтверждением), storage/prompts.json, подменю «Персонализация», авто-высота полей, Enter с подтверждением |
| 43 | [step43-agents-mindmap.md](step43-agents-mindmap.md) | Свои агенты `agents/` (консоль: `/agents`, `agents NAME`), агент mindmap → OVERVIEW.md; разделитель на странице профилей |
| 44 | [step44-gui-automation.md](step44-gui-automation.md) | «Автоматизация» в окне: запуски агентов (окно создания, кнопки агента), mindmap в окне; Markdown в сообщениях пользователя |
| 45 | [step45-gui-chat-root.md](step45-gui-chat-root.md) | Рабочая папка чата справа в шапке (серым), щелчок — выбор другой папки |
| 46 | [step46-lens-out.md](step46-lens-out.md) | `tools/lens` вынесен из LocAI в отдельный проект lens |
| 47 | [step47-context-fold-panel.md](step47-context-fold-panel.md) | Сжатие по порогу (0.7 → 0.4): до порога результаты целиком; шаги текущего хода сворачиваются в сводку у вопроса; панель контекста в окне |

## Шаблон

```markdown
# Шаг NN — название

**Патч:** locai_basemodel_stepNN-....patch · **Основа:** коммит/архив · **Дата:** ГГГГ-ММ-ДД

## Зачем
Задача и откуда она (запрос, пункт ISSUE.md).

## Что изменилось
По файлам: новый / изменён — что именно и почему.

## Решения
Что выбрали из нескольких вариантов и почему; что сознательно не делали.

## Проверка
Что прогнано (команды, число тестов), что не проверено и почему.

## Как проверить самому
Команды по порядку.

## Что дальше
Следующий шаг, открытые вопросы.
```
