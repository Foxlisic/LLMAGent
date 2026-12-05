# agents/ — свои агенты

Агент — папка `agents/<имя>/` (латиница в нижнем регистре, цифры, `-`, `_`):

```
agents/mindmap/
  agent.json   {"title": "…", "description": "…", "version": "0.1.0"}
  index.js     export default class — сам агент
  …            свои модули (scan.js, prompts.js)
```

Запуск — из консоли: `node cli/locai.js agents` (список), `node cli/locai.js agents NAME|N` или `/agents` в диалоге.
Позже — из окна.

## Класс агента

```js
export default class MyAgent {
    constructor(ctx) { this.ctx = ctx; }     // контекст хоста — ниже
    async welcome() { … return true; }       // спросить, что нужно; false — отмена
    async run() { … }                        // работа
    async shutdown() { … }                   // необязательно: всегда после run (и при ошибке)
}
```

Контекст `ctx` (`lib/agents/registry.js`, `AgentContext`):

- `info` — `{name, title, description, version, dir}`;
- `io.ask(question, def)`, `io.yes(question, def)` — вопросы пользователю; `io.say(text)` — сообщение;
  `io.log(kind, text)` — служебная строка;
- `createSession(opts)` — сеанс агента LocAI (`lib/app/session.js`): `root`, `tools`, `memory`, `sandbox`,
  `toolsOff`, `prompt`, `prompts`… — модель, инструменты, песочница, сжатие контекста — как у чата;
- `onDelta` — печать потока ответа (размышления и текст), `signal` — прерывание (Ctrl+C);
- `config`, `client`, `baseDir` — настройки, клиент модели, корень LocAI.

Агент сам решает, что писать на диск: модель в сеансе получает только инструменты, которые ей оставили.

## mindmap

Картирование проекта: спрашивает папку, делает обзор без модели (`scan.js`: языки, дерево, файлы сборки,
кандидаты в точки входа, роутинг, слои), затем сеанс только с инструментами чтения: «исследование» (точки входа,
цепочки вызовов) и «запись» — текст `OVERVIEW.md`, который агент записывает в корень проекта.
