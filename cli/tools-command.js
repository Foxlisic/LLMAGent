// @ts-check
import { DEFAULT_MAX_OUTPUT, TYPES, ToolRegistry, placeholders } from '../lib/tools/registry.js';
import { InputClosed, Prompter } from './prompter.js';

/**
 * Управление storage/tool.json из консоли:
 *   tools list | add | edit NAME | remove NAME | enable NAME | disable NAME
 */
export class ToolsCommand {
    /**
     * @param {ToolRegistry} registry
     * @param {object} [io]
     * @param {NodeJS.ReadableStream} [io.input]
     * @param {NodeJS.WritableStream & {isTTY?: boolean}} [io.output]
     */
    constructor(registry, { input = process.stdin, output = process.stdout } = {}) {
        this.registry = registry;
        this.input = input;
        this.out = output;
        this.tty = Boolean(output.isTTY);
    }

    /**
     * @param {string[]} args
     * @returns {Promise<number>} код выхода
     */
    async run(args) {
        const action = args[0] ?? 'list';
        const name = args[1] ?? null;
        try {
            switch (action) {
                case 'list':
                    return this.list();
                case 'add':
                    return await this.edit(null);
                case 'edit':
                    return name !== null ? await this.edit(name) : this.usage();
                case 'remove':
                    return name !== null ? await this.remove(name) : this.usage();
                case 'enable':
                case 'disable':
                    return name !== null ? this.toggle(name, action === 'enable') : this.usage();
                default:
                    return this.usage();
            }
        } catch (e) {
            if (e instanceof InputClosed) {
                this.out.write(e.message + '\n');
                return 1;
            }
            throw e;
        }
    }

    usage() {
        this._w('node cli/locai.js tools list           список инструментов (зелёные — активные, серые — отключённые)\n'
            + 'node cli/locai.js tools add            добавить (вопрос-ответ)\n'
            + 'node cli/locai.js tools edit NAME      изменить\n'
            + 'node cli/locai.js tools remove NAME    удалить\n'
            + 'node cli/locai.js tools enable NAME    включить\n'
            + 'node cli/locai.js tools disable NAME   отключить (остаётся в списке, модели не предлагается)\n');
        return 1;
    }

    list() {
        const tools = this.registry.all();
        if (tools.length === 0) {
            this._w('Инструментов нет. Добавить: node cli/locai.js tools add\n');
            return 0;
        }
        for (const t of tools) {
            const on = ToolRegistry.isEnabled(t);
            this._w('\n' + this._color(t.name + (on ? '' : ' (отключён)'), on ? '32' : '90') + '\n'); // зелёный / серый
            this._w(`  ${t.description}\n`);
            if (t.label !== undefined || t.brief !== undefined) {
                this._w(`  в окне:   [${t.label ?? t.name}] ${t.brief ?? ''}\n`);
            }
            this._w(t.handler !== undefined
                ? `  обработчик: ${t.handler} (встроенный)\n`
                : `  команда:  ${joinCommand(t.command ?? [])}\n`);
            for (const [p, def] of Object.entries(t.params ?? {})) {
                let flags = def.required ? 'обязательный' : 'необязательный';
                if (def.default !== undefined && def.default !== null) {
                    flags += `, по умолчанию ${def.default}`;
                }
                this._w(`  {${p}}: ${def.type}, ${flags} — ${def.description ?? ''}\n`);
            }
            let limits = `вывод до ${t.max_output_chars ?? DEFAULT_MAX_OUTPUT} симв.`;
            if (t.max_file_bytes) {
                limits += `, файл до ${t.max_file_bytes} байт`;
            }
            this._w(`  лимиты:   ${limits}\n`);
        }
        this._w(`\nРазрешённые программы: ${this.registry.allowedCommands().join(', ')}\n`);
        return 0;
    }

    /**
     * Добавление (name = null) или редактирование: Enter оставляет текущее значение.
     * @param {?string} name
     */
    async edit(name) {
        /** @type {?import('../lib/tools/registry.js').Tool} */
        let current = null;
        if (name !== null) {
            current = this.registry.get(name);
            if (current === null) {
                this._w(`Инструмента «${name}» нет\n`);
                return 1;
            }
            this._w(`Редактирование «${name}». Enter — оставить как есть.\n`);
        } else {
            this._w('Новый инструмент. Ctrl+C — отмена.\n');
        }

        const q = new Prompter(this.input, this.out);
        try {
            /** @type {import('../lib/tools/registry.js').Tool} */
            const tool = { name: '', description: '' };
            tool.name = await q.ask('Имя (латиница, цифры, _)', current?.name ?? null);
            tool.description = await q.ask('Описание для модели', current?.description ?? null);
            // подписи для окна (label, brief) — правятся в storage/tool.json; при редактировании сохраняются
            if (current?.label !== undefined) {
                tool.label = current.label;
            }
            if (current?.brief !== undefined) {
                tool.brief = current.brief;
            }
            tool.disabled = (await q.yes('Активен?', current === null || ToolRegistry.isEnabled(current))) ? 0 : 1;

            /** @type {string[]} */
            let paramNames;
            if (current?.handler !== undefined) {
                // Встроенный инструмент: команду не спрашиваем, параметры — те же, что были
                tool.handler = current.handler;
                paramNames = Object.keys(current.params ?? {});
            } else {
                this._w('Команда: программа и аргументы, параметры в фигурных скобках, например:\n'
                    + '  rg --line-number -- {pattern} {path}\n');
                for (;;) {
                    tool.command = splitCommand(await q.ask('Команда', current?.command ? joinCommand(current.command) : null));
                    if (tool.command.length > 0) {
                        break;
                    }
                }
                paramNames = placeholders(tool.command);
            }

            tool.params = {};
            let hasPath = false;
            for (const p of paramNames) {
                const old = current?.params?.[p] ?? /** @type {Partial<import('../lib/tools/registry.js').ParamDef>} */ ({});
                this._w(`Параметр {${p}}:\n`);
                let type;
                do {
                    type = await q.ask(`  тип (${TYPES.join('|')})`, old.type ?? 'string');
                } while (!TYPES.includes(type));
                /** @type {import('../lib/tools/registry.js').ParamDef} */
                const def = {
                    type,
                    description: await q.ask('  описание', old.description ?? null),
                    required: await q.yes('  обязательный?', old.required ?? true),
                };
                if (!def.required) {
                    const d = await q.ask('  значение по умолчанию (пусто — без него)', old.default !== undefined ? String(old.default) : '', true);
                    if (d !== '') {
                        def.default = d;
                    }
                }
                tool.params[p] = def;
                hasPath = hasPath || type === 'path';
            }

            tool.max_output_chars = toInt(await q.ask('Сколько символов вывода отдавать модели',
                String(current?.max_output_chars ?? DEFAULT_MAX_OUTPUT)));
            if (hasPath) {
                const max = toInt(await q.ask('Максимальный размер файла в байтах (0 — не проверять)', String(current?.max_file_bytes ?? 0)));
                if (max > 0) {
                    tool.max_file_bytes = max;
                }
            }

            const errors = this.registry.validate(tool, name);
            if (errors.length > 0) {
                this._w(`\nНе сохранено:\n  ${errors.join('\n  ')}\n`);
                return 1;
            }
            this._w('\n' + JSON.stringify(tool, null, 4) + '\n');
            if (!(await q.yes('Сохранить?', true))) {
                this._w('Отменено\n');
                return 0;
            }
            this.registry.save(tool, name);
            this._w('Сохранено\n');
            return 0;
        } finally {
            q.close();
        }
    }

    /** @param {string} name */
    async remove(name) {
        if (this.registry.get(name) === null) {
            this._w(`Инструмента «${name}» нет\n`);
            return 1;
        }
        const q = new Prompter(this.input, this.out);
        try {
            if (!(await q.yes(`Удалить «${name}»?`, false))) {
                this._w('Отменено\n');
                return 0;
            }
        } finally {
            q.close();
        }
        this.registry.remove(name);
        this._w('Удалено\n');
        return 0;
    }

    /**
     * @param {string} name
     * @param {boolean} enabled
     */
    toggle(name, enabled) {
        if (!this.registry.setEnabled(name, enabled)) {
            this._w(`Инструмента «${name}» нет\n`);
            return 1;
        }
        this._w(enabled ? `«${name}» включён\n` : `«${name}» отключён\n`);
        return 0;
    }

    /** @param {string} s */
    _w(s) {
        this.out.write(s);
    }

    /**
     * @param {string} text
     * @param {string} code
     */
    _color(text, code) {
        return this.tty ? `\x1b[${code}m${text}\x1b[0m` : text;
    }
}

/**
 * "rg -n -- {pattern} 'a b'" → ['rg', '-n', '--', '{pattern}', 'a b']
 * @param {string} line
 */
export function splitCommand(line) {
    return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/gu)].map((m) => m[3] ?? m[2] ?? m[1] ?? '');
}

/** @param {string[]} argv */
export function joinCommand(argv) {
    return argv.map((a) => (a === '' || /[\s"']/u.test(a) ? `'${a}'` : a)).join(' ');
}

/**
 * (int) в PHP для ввода пользователя: ведущее целое, иначе 0.
 * @param {string} s
 */
function toInt(s) {
    const n = parseInt(s, 10);
    return Number.isNaN(n) ? 0 : n;
}
