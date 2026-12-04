// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import { commandExists, run } from '../support/process.js';
import { ToolFailure } from './failure.js';
import { DEFAULT_MAX_OUTPUT, ToolRegistry } from './registry.js';

/**
 * @typedef {import('./registry.js').Tool} Tool
 * @typedef {import('./registry.js').ApiTool} ApiTool
 * @typedef {(values: Record<string, string>, maxChars: number) => (string|Promise<string>)} HandlerFn
 *   встроенный обработчик; ошибка (Error) → текст для модели
 * @typedef {{fn: HandlerFn, hint: ?string, hintKey?: ?string, description: ?string, params: Record<string, string>}} Handler
 */

const PLACEHOLDER_RE = /^\{([a-z][a-z0-9_]*)\}$/;
const ERR_BYTES = 4096;

/**
 * Выполняет вызовы инструментов от модели.
 * Всегда возвращает текст для модели — ошибки тоже, чтобы она могла выбрать другой инструмент.
 *
 * Защита:
 *  - пути только внутри корня проекта;
 *  - команда запускается без shell (argv), stdin = /dev/null;
 *  - таймаут, лимит вывода, лимит размера файла.
 */
export class ToolRunner {
    /**
     * @param {ToolRegistry} registry
     * @param {string} root
     * @param {number} [timeout] секунд на вызов команды
     */
    constructor(registry, root, timeout = 20) {
        let real;
        try {
            real = fs.realpathSync(root);
        } catch {
            real = null;
        }
        if (real === null || !fs.statSync(real).isDirectory()) {
            throw new Error(`Корень проекта не найден: ${root}`);
        }
        this._registry = registry;
        this._root = real;
        this.timeout = timeout;
        /** @type {Map<string, Handler>} обработчики инструментов с полем handler */
        this._handlers = new Map();
        /** @type {Set<string>} выключены для этого сеанса (свойства проекта / чата в окне) */
        this._disabled = new Set();
        /** @type {Record<string, string>} свои тексты подсказок по ключу (setPrompts) */
        this._prompts = {};
    }

    /**
     * Выключить инструменты для этого сеанса: модель их не видит, вызов — ошибка. tool.json не меняется.
     * @param {Iterable<string>} names
     */
    disable(names) {
        for (const n of names) this._disabled.add(n);
        return this;
    }

    registry() {
        return this._registry;
    }

    root() {
        return this._root;
    }

    /**
     * Встроенный обработчик для инструментов с "handler": name.
     * hint — пояснение для системного промпта (добавляется, если инструмент активен).
     * @param {string} name
     * @param {HandlerFn} fn
     * @param {?string} [hint]
     * @param {?string} [hintKey] ключ подсказки в lib/agent/prompts.js — её можно заменить своей (setPrompts)
     */
    addHandler(name, fn, hint = null, hintKey = null) {
        this._handlers.set(name, { fn, hint, hintKey, description: null, params: {} });
    }

    /**
     * Свои тексты подсказок вместо встроенных (свойства проекта / чата в окне): ключ → текст
     * @param {Record<string, string>} prompts
     */
    setPrompts(prompts) {
        this._prompts = { ...prompts };
        return this;
    }

    /**
     * Уточнить то, что модель видит об инструменте: его описание и описания параметров
     * (возможности зависят от настроек, например какие сети разрешены песочнице).
     * Вызывать один раз при регистрации: описание инструментов не должно меняться между запросами.
     * @param {string} handler
     * @param {?string} [description]
     * @param {Record<string, string>} [params] описания параметров (подменяются только существующие)
     */
    describeHandler(handler, description = null, params = {}) {
        const h = this._handlers.get(handler);
        if (!h) {
            return; // обработчик не подключён — инструмент и так не предлагается модели
        }
        h.description = description;
        h.params = params;
    }

    /**
     * Описание доступных инструментов для API: активные, и у которых есть обработчик (если он нужен).
     * @returns {ApiTool[]}
     */
    apiTools() {
        const names = new Set(this.names());
        /** @type {ApiTool[]} */
        const tools = [];
        for (const t of this._registry.apiTools()) {
            if (!names.has(t.function.name)) {
                continue;
            }
            const handler = this._registry.get(t.function.name)?.handler;
            const info = handler === undefined ? undefined : this._handlers.get(handler);
            if (info) {
                if (info.description !== null) {
                    t.function.description = info.description;
                }
                for (const [param, text] of Object.entries(info.params)) {
                    if (Object.hasOwn(t.function.parameters.properties, param)) {
                        t.function.parameters.properties[param].description = text;
                    }
                }
            }
            tools.push(t);
        }
        return tools;
    }

    /** @returns {string[]} имена инструментов, которые модель может вызвать */
    names() {
        return this._registry.names().filter((n) => {
            if (this._disabled.has(n)) return false;
            const handler = this._registry.get(n)?.handler;
            return handler === undefined || this._handlers.has(handler);
        });
    }

    /** Пояснения обработчиков для системного промпта */
    hints() {
        const hints = new Set();
        for (const n of this.names()) {
            const handler = this._registry.get(n)?.handler;
            const h = handler === undefined ? undefined : this._handlers.get(handler);
            const own = h?.hintKey ? this._prompts[h.hintKey] : undefined;
            const hint = own !== undefined ? own : h?.hint;
            if (hint !== null && hint !== undefined) {
                hints.add(hint);
            }
        }
        return [...hints].join('\n');
    }

    /**
     * @param {string} name
     * @param {string} argsJson аргументы от модели (JSON-объект)
     * @param {number} maxChars сколько символов можно отдать (лимит контекста агента)
     * @returns {Promise<string>}
     */
    async run(name, argsJson, maxChars) {
        try {
            const tool = this._registry.get(name);
            if (tool === null) {
                throw new ToolFailure(`Неизвестный инструмент «${name}»`);
            }
            if (!ToolRegistry.isEnabled(tool) || this._disabled.has(name)) {
                throw new ToolFailure(`Инструмент «${name}» отключён`);
            }
            let args;
            try {
                args = argsJson.trim() === '' ? {} : JSON.parse(argsJson);
            } catch {
                args = null;
            }
            // PHP json_decode(..., true) принимает и массив — его элементы просто не совпадут с именами
            if (args === null || typeof args !== 'object') {
                throw new ToolFailure('Аргументы должны быть JSON-объектом');
            }

            const values = this._resolveParams(tool, args);
            const limit = Math.max(Math.min(Math.trunc(Number(tool.max_output_chars ?? DEFAULT_MAX_OUTPUT)), maxChars), 100);

            if (tool.handler !== undefined) {
                return await this._callHandler(tool.handler, values, limit);
            }
            return await this._execute(this._buildArgv(tool.command ?? [], values), limit);
        } catch (e) {
            if (e instanceof ToolFailure) {
                return 'Ошибка: ' + e.message + this._otherTools(name);
            }
            throw e;
        }
    }

    /**
     * @param {string} handler
     * @param {Record<string, string>} values
     * @param {number} limit
     */
    async _callHandler(handler, values, limit) {
        const h = this._handlers.get(handler);
        if (!h) {
            throw new ToolFailure(`Инструмент сейчас недоступен (не подключён обработчик ${handler})`);
        }
        let out;
        try {
            out = String(await h.fn(values, limit));
        } catch (e) {
            if (e instanceof ToolFailure) {
                throw e;
            }
            // как в PHP: RuntimeException обработчика → текст для модели; ошибки программы — наружу
            if (e instanceof Error && !(e instanceof TypeError) && !(e instanceof ReferenceError) && !(e instanceof SyntaxError)) {
                throw new ToolFailure(e.message);
            }
            throw e;
        }
        out = out.toWellFormed();
        return out === '' ? '(пустой вывод)' : truncate(out, limit, false);
    }

    /**
     * Значения параметров: проверка обязательных, типов, путей и размера файлов.
     * @param {Tool} tool
     * @param {Record<string, unknown>} args
     */
    _resolveParams(tool, args) {
        /** @type {Record<string, string>} */
        const values = {};
        for (const [p, def] of Object.entries(tool.params ?? {})) {
            let value = Object.hasOwn(args, p) && args[p] !== null ? args[p] : (def.default ?? null);
            if (value === null || value === '') {
                if (def.required) {
                    throw new ToolFailure(`Не указан обязательный параметр «${p}»`);
                }
                continue;
            }
            if (typeof value === 'object') {
                throw new ToolFailure(`Параметр «${p}» должен быть строкой или числом`);
            }
            switch (def.type ?? 'string') {
                case 'integer': {
                    const n = toInt(value);
                    if (n === null) {
                        throw new ToolFailure(`Параметр «${p}» должен быть целым числом`);
                    }
                    values[p] = String(n);
                    break;
                }
                case 'path':
                    values[p] = this.resolvePath(phpString(value));
                    this._checkFileSize(tool, values[p]);
                    break;
                default:
                    values[p] = phpString(value);
            }
        }
        return values;
    }

    /**
     * Путь относительно корня; выход за пределы корня (в том числе через симлинк) запрещён.
     * @param {string} p
     * @returns {string} путь от корня ('.' — сам корень)
     */
    resolvePath(p) {
        p = p.trim();
        const full = p.startsWith('/') ? p : this._root + '/' + p;
        let real;
        try {
            real = fs.realpathSync(full);
        } catch {
            throw new ToolFailure(`Путь не найден: ${p}`);
        }
        if (real === this._root) {
            return '.';
        }
        if (!real.startsWith(this._root + '/')) {
            throw new ToolFailure(`Путь вне проекта: ${p}`);
        }
        return real.slice(this._root.length + 1);
    }

    /**
     * @param {Tool} tool
     * @param {string} rel
     */
    _checkFileSize(tool, rel) {
        const max = Math.trunc(Number(tool.max_file_bytes ?? 0));
        if (max <= 0) {
            return;
        }
        const stat = fs.statSync(path.join(this._root, rel));
        if (stat.isDirectory()) {
            throw new ToolFailure(`${rel} — это папка, а не файл`);
        }
        if (stat.size > max) {
            throw new ToolFailure(`Файл ${rel} слишком большой: ${bytes(stat.size)} при лимите ${bytes(max)}. `
                + 'Целиком его открыть нельзя — '
                + `найди нужные места другим инструментом (например, поиском с path=${rel}).`);
        }
    }

    /**
     * @param {string[]} command
     * @param {Record<string, string>} values
     */
    _buildArgv(command, values) {
        const argv = [];
        for (const arg of command) {
            const m = PLACEHOLDER_RE.exec(String(arg));
            if (m) {
                if (Object.hasOwn(values, m[1])) {
                    argv.push(values[m[1]]);
                }
                continue; // необязательный параметр без значения — аргумент пропускаем
            }
            argv.push(String(arg));
        }
        if (!commandExists(argv[0])) {
            throw new ToolFailure(`Программа «${argv[0]}» не установлена`);
        }
        return argv;
    }

    /**
     * @param {string[]} argv
     * @param {number} maxChars
     */
    async _execute(argv, maxChars) {
        let res;
        try {
            // UTF-8: до 4 байт на символ
            res = await run(argv, { cwd: this._root, timeout: this.timeout, maxBytes: maxChars * 4 + 4096 });
        } catch {
            throw new ToolFailure('Не удалось запустить ' + argv[0]);
        }
        const { code, outBytes, timedOut, cut } = res;

        if (timedOut && outBytes.length === 0) {
            throw new ToolFailure(`Команда не уложилась в ${this.timeout} с — сузь запрос`);
        }
        if (outBytes.subarray(0, 8192).includes(0)) {
            throw new ToolFailure('Похоже на бинарный файл — такие не читаем');
        }
        if (!cut && !timedOut && code !== 0) {
            const err = Buffer.from(res.err, 'utf8').subarray(0, ERR_BYTES).toString('utf8').trim();
            if (outBytes.length === 0 && err === '') {
                return 'Ничего не найдено.'; // напр. rg: код 1 — нет совпадений
            }
            if (outBytes.length === 0) {
                throw new ToolFailure(`код ${code}: ${[...err].slice(0, 500).join('')}`);
            }
        }
        const out = res.out;
        if (out === '') {
            return '(пустой вывод)';
        }
        return truncate(out, maxChars, cut || timedOut);
    }

    /** @param {string} failed */
    _otherTools(failed) {
        const others = this.names().filter((n) => n !== failed);
        return others.length === 0 ? '' : `\nДругие инструменты: ${others.join(', ')}.`;
    }
}

/**
 * Обрезает по границе строки и честно сообщает модели об этом. Длина — в символах (кодовых точках),
 * как mb_strlen в PHP: эмодзи — один символ.
 * @param {string} out
 * @param {number} maxChars
 * @param {boolean} cut вывод был обрезан ещё при чтении
 */
export function truncate(out, maxChars, cut) {
    const chars = [...out];
    const total = chars.length;
    if (!cut && total <= maxChars) {
        return out;
    }
    let part = chars.slice(0, maxChars);
    const nl = part.lastIndexOf('\n');
    if (nl !== -1 && nl > maxChars / 2) {
        part = part.slice(0, nl);
    }
    const text = part.join('');
    const lines = text.split('\n').length;
    const more = cut ? 'вывод был длиннее' : `всего ${total} символов`;
    return `${text}\n\n[Обрезано: показано ${lines} строк, ${more}. Сузь запрос — точнее шаблон или путь.]`;
}

/**
 * Целое как FILTER_VALIDATE_INT в PHP: число без дробной части или строка вида [+-]цифры без ведущих нулей
 * (пробелы по краям допустимы); null — не целое.
 * @param {unknown} v
 */
export function toInt(v) {
    if (typeof v === 'number') {
        return Number.isSafeInteger(v) ? v : null;
    }
    if (typeof v === 'boolean') {
        return v ? 1 : null; // PHP: (string) true === '1', (string) false === '' → не число
    }
    const m = /^\s*([+-]?)(0|[1-9]\d*)\s*$/.exec(String(v));
    if (!m) {
        return null;
    }
    const n = Number(m[1] + m[2]);
    return Number.isSafeInteger(n) ? (Object.is(n, -0) ? 0 : n) : null;
}

/**
 * Значение аргумента строкой — как (string) в PHP: true → '1', false → ''.
 * @param {unknown} v
 */
function phpString(v) {
    return v === true ? '1' : v === false ? '' : String(v);
}

/** @param {number} n */
function bytes(n) {
    return n >= 1024 ? `${Math.round((n / 1024) * 10) / 10} КБ` : `${n} Б`;
}
