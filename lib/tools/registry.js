// @ts-check
import fs from 'node:fs';

/**
 * Список инструментов из storage/tool.json: чтение, проверка, сохранение,
 * описание для API (поле tools в /v1/chat/completions).
 *
 * Формат инструмента:
 *   name             — имя для модели: латиница, цифры, _
 *   description      — что делает (модель выбирает инструмент по описанию)
 *   label, brief     — (необязательно) для людей, модели не уходят: название по-русски и шаблон краткой
 *                      записи вызова, например "{pattern}"[ в "{path}"] — см. brief.js
 *   disabled         — 1: инструмент сохранён, но модели не предлагается; 0 (или нет поля) — активен
 *   command          — argv команды; элемент "{param}" заменяется значением параметра.
 *                      Запускается без shell, поэтому ; | > и т.п. не работают
 *   handler          — вместо command: встроенный обработчик (см. HANDLERS), например sandbox.exec
 *   params           — {имя: {type: string|integer|path, description, required, default}}
 *   max_output_chars — сколько символов вывода отдавать модели (остальное обрезается)
 *   max_file_bytes   — (необязательно) не запускать, если файл в path-параметре больше
 *
 * @typedef {{type: string, description?: string, required?: boolean, default?: string|number}} ParamDef
 * @typedef {{name: string, description: string, label?: string, brief?: string, disabled?: number|boolean, command?: string[], handler?: string,
 *            params?: Record<string, ParamDef>, max_output_chars?: number, max_file_bytes?: number}} Tool
 * @typedef {{type: 'function', function: {name: string, description: string,
 *            parameters: {type: 'object', properties: Record<string, {type: string, description: string}>, required: string[]}}}} ApiTool
 */

export const TYPES = ['string', 'integer', 'path'];
/** Встроенные обработчики: регистрируются в ToolRunner.addHandler() */
export const HANDLERS = ['sandbox.start', 'sandbox.exec', 'sandbox.stop', 'sandbox.put_file', 'sandbox.run', 'sandbox.export',
    'agent.note', 'agent.read_message', 'agent.search_chat', 'doc.outline', 'doc.section', 'pandoc.convert', 'memory.update',
    'image.read', 'image.show'];
export const DEFAULT_MAX_OUTPUT = 8000;

const NAME_RE = /^[a-z][a-z0-9_]{1,40}$/;
const PLACEHOLDER_RE = /^\{([a-z][a-z0-9_]*)\}$/;

export class ToolRegistry {
    /**
     * @param {string} file
     * @param {string[]} allowedCommands какие программы можно запускать (только чтение)
     */
    constructor(file, allowedCommands) {
        this.file = file;
        this._allowed = [...allowedCommands];
        /** @type {Map<string, Tool>} name → инструмент (порядок как в файле) */
        this.tools = new Map();
        this._load();
    }

    /** @returns {Tool[]} все инструменты, включая отключённые */
    all() {
        return [...this.tools.values()];
    }

    /** @param {string} name */
    get(name) {
        return this.tools.get(name) ?? null;
    }

    /** @param {Tool} tool */
    static isEnabled(tool) {
        return !tool.disabled;
    }

    /** @returns {string[]} имена активных инструментов */
    names() {
        return this.all().filter(ToolRegistry.isEnabled).map((t) => t.name);
    }

    /**
     * Включить/выключить. false — такого инструмента нет.
     * @param {string} name
     * @param {boolean} enabled
     */
    setEnabled(name, enabled) {
        const tool = this.tools.get(name);
        if (!tool) {
            return false;
        }
        tool.disabled = enabled ? 0 : 1;
        this._persist();
        return true;
    }

    allowedCommands() {
        return [...this._allowed];
    }

    /**
     * Добавить или заменить инструмент. oldName — при переименовании.
     * @param {Tool} tool
     * @param {?string} [oldName]
     * @throws {Error} если инструмент некорректен (все ошибки через перевод строки)
     */
    save(tool, oldName = null) {
        const errors = this.validate(tool, oldName);
        if (errors.length > 0) {
            throw new Error(errors.join('\n'));
        }
        if (oldName !== null && oldName !== tool.name) {
            this.tools.delete(oldName); // как в PHP: переименованный уходит в конец списка
        }
        this.tools.set(tool.name, tool);
        this._persist();
    }

    /** @param {string} name */
    remove(name) {
        if (!this.tools.delete(name)) {
            return false;
        }
        this._persist();
        return true;
    }

    /**
     * @param {any} tool
     * @param {?string} [oldName]
     * @returns {string[]} список ошибок (пустой — всё в порядке)
     */
    validate(tool, oldName = null) {
        const errors = [];
        const name = typeof tool?.name === 'string' ? tool.name : '';
        if (!NAME_RE.test(name)) {
            errors.push(`Имя «${name}»: только латиница в нижнем регистре, цифры и _, от 2 символов`);
        } else if (name !== oldName && this.tools.has(name)) {
            errors.push(`Инструмент «${name}» уже есть`);
        }
        if (String(tool?.description ?? '').trim() === '') {
            errors.push('Нужно описание — по нему модель выбирает инструмент');
        }
        if (![0, 1, true, false].includes(tool?.disabled ?? 0)) {
            errors.push('disabled: 0 или 1');
        }
        for (const key of ['label', 'brief']) {
            if (tool?.[key] !== undefined && typeof tool[key] !== 'string') {
                errors.push(`${key}: строка`);
            }
        }
        for (const m of String(tool?.brief ?? '').matchAll(/\{([a-z0-9_]+)\}/g)) {
            if (!Object.hasOwn(tool?.params ?? {}, m[1])) {
                errors.push(`brief: нет параметра «${m[1]}»`);
            }
        }

        if (tool?.handler !== undefined) {
            if (!HANDLERS.includes(tool.handler)) {
                errors.push(`Неизвестный обработчик «${tool.handler}». Есть: ${HANDLERS.join(', ')}`);
            }
            if (tool.command !== undefined) {
                errors.push('Нужно что-то одно: command или handler');
            }
            return [...errors, ...this._validateParams(tool.params ?? {}, null), ...validateLimits(tool)];
        }

        const command = tool?.command ?? [];
        if (!Array.isArray(command) || command.length === 0) {
            errors.push('Пустая команда');
            return errors;
        }
        if (!this._allowed.includes(command[0])) {
            errors.push(`Программа «${command[0]}» не в списке разрешённых: ${this._allowed.join(', ')}`
                + ' (storage/config.json → allowed_commands)');
        }
        const params = tool.params ?? {};
        for (const p of placeholders(command)) {
            if (!Object.hasOwn(params, p)) {
                errors.push(`В команде есть {${p}}, но нет параметра «${p}»`);
            }
        }
        return [...errors, ...this._validateParams(params, command), ...validateLimits(tool)];
    }

    /**
     * @param {Record<string, any>} params
     * @param {?string[]} command null — у обработчика нет команды, проверять использование не нужно
     */
    _validateParams(params, command) {
        const errors = [];
        for (const [p, def] of Object.entries(params ?? {})) {
            if (!TYPES.includes(def?.type ?? '')) {
                errors.push(`Параметр «${p}»: тип должен быть ${TYPES.join('|')}`);
            }
            if (command !== null && !command.includes(`{${p}}`)) {
                errors.push(`Параметр «${p}» не используется в команде`);
            }
        }
        return errors;
    }

    /**
     * Описание активных инструментов для поля tools в запросе к модели.
     * @returns {ApiTool[]}
     */
    apiTools() {
        return this.all().filter(ToolRegistry.isEnabled).map((tool) => {
            /** @type {Record<string, {type: string, description: string}>} */
            const properties = {};
            const required = [];
            for (const [p, def] of Object.entries(tool.params ?? {})) {
                let description = String(def.description ?? '');
                if (def.default !== undefined && def.default !== null) {
                    description += ` (по умолчанию: ${phpString(def.default)})`;
                }
                properties[p] = { type: (def.type ?? 'string') === 'integer' ? 'integer' : 'string', description };
                if (def.required) {
                    required.push(p);
                }
            }
            return {
                type: /** @type {const} */ ('function'),
                function: {
                    name: tool.name,
                    description: tool.description,
                    parameters: { type: /** @type {const} */ ('object'), properties, required },
                },
            };
        });
    }

    _load() {
        if (!fs.existsSync(this.file)) {
            throw new Error(`Нет файла инструментов: ${this.file}`);
        }
        let data = null;
        try {
            data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        } catch {
            data = null;
        }
        if (!data || !Array.isArray(data.tools)) {
            throw new Error(`${this.file}: ожидается JSON вида {"tools": [...]}`);
        }
        for (const tool of data.tools) {
            const errors = this.validate(tool);
            if (errors.length > 0) {
                throw new Error(`${this.file}, инструмент «${tool?.name ?? '?'}»:\n${errors.join('\n')}`);
            }
            this.tools.set(tool.name, tool);
        }
    }

    /** Атомарная запись: прерванная запись не оставит битый tool.json */
    _persist() {
        const tmp = this.file + '.tmp';
        fs.writeFileSync(tmp, toJson({ tools: this.all() }) + '\n');
        fs.renameSync(tmp, this.file);
    }
}

/**
 * Имена параметров из элементов вида "{name}".
 * @param {unknown[]} command
 * @returns {string[]}
 */
export function placeholders(command) {
    const names = new Set();
    for (const arg of command) {
        const m = PLACEHOLDER_RE.exec(String(arg));
        if (m) {
            names.add(m[1]);
        }
    }
    return [...names];
}

/**
 * JSON с отступом 4, но команда — в одну строку, как в исходном tool.json (удобнее читать и сравнивать).
 * Внутри JSON-строк переводов строк нет, поэтому склейка пробелов между элементами безопасна.
 * @param {unknown} data
 */
function toJson(data) {
    const str = '"(?:[^"\\\\]|\\\\.)*"';
    const list = new RegExp(`("command": )\\[(\\s*${str}(?:,\\s*${str})*\\s*)\\]`, 'g');
    return JSON.stringify(data, null, 4).replace(list,
        (_, key, items) => `${key}[${items.trim().replace(/,\n\s*/g, ', ')}]`);
}

/** @param {any} tool */
function validateLimits(tool) {
    return Math.trunc(Number(tool.max_output_chars ?? DEFAULT_MAX_OUTPUT)) < 100 ? ['max_output_chars должен быть не меньше 100'] : [];
}

/**
 * Значение по умолчанию в тексте — как его печатает PHP (true → 1), чтобы описания совпадали байт в байт.
 * @param {unknown} v
 */
function phpString(v) {
    return v === true ? '1' : v === false ? '' : String(v);
}
