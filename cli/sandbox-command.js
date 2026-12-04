// @ts-check
import { ProjectExporter } from '../lib/sandbox/exporter.js';
import { SandboxError } from '../lib/sandbox/errors.js';

/**
 * Управление песочницами из консоли:
 *   sandbox build | start | exec ID "команда" | put ID PATH < файл | export ID PATH | list | stop ID|all | cleanup
 */
export class SandboxCommand {
    /**
     * @param {import('../lib/sandbox/manager.js').SandboxManager} sandbox
     * @param {Record<string, string|true>} flags --profile, --php, --network, --root, --timeout, --dest
     * @param {string} defaultRoot
     * @param {{out?: NodeJS.WritableStream, err?: NodeJS.WritableStream, input?: NodeJS.ReadableStream}} [io]
     */
    constructor(sandbox, flags, defaultRoot, { out = process.stdout, err = process.stderr, input = process.stdin } = {}) {
        this.sandbox = sandbox;
        this.flags = flags;
        this.defaultRoot = defaultRoot;
        this.out = out;
        this.err = err;
        this.input = input;
    }

    /** @param {string[]} args */
    async run(args) {
        switch (args[0] ?? 'list') {
            case 'build':
                return this._build();
            case 'start':
                return this._start();
            case 'exec':
                return args[1] !== undefined && args[2] !== undefined ? this._exec(args[1], args.slice(2).join(' ')) : this._usage();
            case 'put':
                return args[1] !== undefined && args[2] !== undefined ? this._put(args[1], args[2]) : this._usage();
            case 'export':
                return args[1] !== undefined && args[2] !== undefined ? this._export(args[1], args[2]) : this._usage();
            case 'list':
                return this._list();
            case 'cleanup':
                return this._cleanup();
            case 'stop':
                return args[1] !== undefined ? this._stop(args[1]) : this._usage();
            default:
                return this._usage();
        }
    }

    _usage() {
        this._w('node cli/locai.js sandbox build [--php=8.3]                    собрать образ\n'
            + 'node cli/locai.js sandbox start [--php=] [--network=] [--root=]  запустить, проект копируется в /tmp/workspace\n'
            + 'node cli/locai.js sandbox exec ID "команда" [--timeout=СЕК]      выполнить команду внутри\n'
            + 'node cli/locai.js sandbox put ID PATH < файл                    записать файл внутрь (путь от /tmp/workspace)\n'
            + 'node cli/locai.js sandbox export ID PATH [--dest=DIR]           перенести файл/папку в проект (без удаления)\n'
            + 'node cli/locai.js sandbox list                                  запущенные песочницы\n'
            + 'node cli/locai.js sandbox stop ID|all                           остановить и удалить\n'
            + 'node cli/locai.js sandbox cleanup                               удалить осиротевшие (агент упал)\n');
        const net = this.sandbox.networkOptions(this._flag('profile'));
        this._w(`  сети:      ${net.default} по умолчанию; разрешено: ${net.allowed.join(', ')} (storage/docker.json → network_allowed)\n`);
        return 1;
    }

    async _build() {
        const image = await this.sandbox.build(this._flag('profile'), this._flag('php'));
        this._w(`Готово: ${image}\n`);
        return 0;
    }

    async _start() {
        const info = await this.sandbox.start(
            { profile: this._flag('profile'), php: this._flag('php'), network: this._flag('network') },
            this._flag('root') ?? this.defaultRoot,
            (msg) => this._w(msg + '\n'),
        );
        this._w(`\nПесочница ${info.id} запущена\n`);
        this._printInfo(info);
        this._w(`\nДальше: node cli/locai.js sandbox exec ${info.id} "php -v"\n`);
        return 0;
    }

    /**
     * @param {string} id
     * @param {string} command
     */
    async _exec(id, command) {
        const timeout = this._flag('timeout');
        const r = await this.sandbox.exec(id, command, timeout !== null ? Math.trunc(Number(timeout)) : null);
        this.out.write(r.out);
        if (r.err !== '') {
            this.err.write(r.err);
        }
        if (r.timedOut) {
            this.err.write('\n[превышено время выполнения]\n');
        }
        if (r.killed) {
            this.err.write('\n[процесс убит — вероятно, не хватило памяти]\n');
        }
        if (r.cut) {
            this.err.write('\n[вывод обрезан]\n');
        }
        this.err.write(`[код выхода: ${r.code}]\n`);
        return r.code === 0 ? 0 : 1;
    }

    /**
     * @param {string} id
     * @param {string} path
     */
    async _put(id, path) {
        /** @type {Buffer[]} */
        const chunks = [];
        for await (const c of this.input) {
            chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
        }
        const bytes = await this.sandbox.putFile(id, path, Buffer.concat(chunks));
        this._w(`Записано: ${path} (${bytes} байт)\n`);
        return 0;
    }

    /**
     * @param {string} id
     * @param {string} path
     */
    async _export(id, path) {
        const info = await this.sandbox.describe(id);
        if (info === null) {
            throw new SandboxError(`Песочницы ${id} нет`);
        }
        const r = await new ProjectExporter(this.sandbox, info.project).export(id, path, this._flag('dest'));
        for (const p of r.added) {
            this._w(`+ ${p}\n`);
        }
        for (const p of r.replaced) {
            this._w(`~ ${p}\n`);
        }
        this._w(`В ${info.project}: добавлено ${r.added.length}, заменено ${r.replaced.length}, без изменений ${r.unchanged.length}\n`);
        return 0;
    }

    async _cleanup() {
        const removed = await this.sandbox.cleanup();
        this._w(removed.length === 0 ? 'Осиротевших песочниц нет\n' : 'Удалены: ' + removed.join(', ') + '\n');
        return 0;
    }

    async _list() {
        const all = await this.sandbox.list();
        if (all.length === 0) {
            this._w('Песочниц нет\n');
            return 0;
        }
        for (const info of all) {
            this._w(`\n${info.id}  (${info.status})\n`);
            this._printInfo(info);
        }
        return 0;
    }

    /** @param {string} id */
    async _stop(id) {
        if (id === 'all') {
            this._w(`Остановлено: ${await this.sandbox.stopAll()}\n`);
            return 0;
        }
        if (!(await this.sandbox.stop(id))) {
            this._w(`Песочницы ${id} не было\n`);
            return 1;
        }
        this._w(`Песочница ${id} остановлена\n`);
        return 0;
    }

    /** @param {import('../lib/sandbox/manager.js').SandboxInfo} info */
    _printInfo(info) {
        const age = info.started > 0 ? `${Math.round((Date.now() / 1000 - info.started) / 60)} мин` : '?';
        const owner = info.owner > 0 ? `агент, pid ${info.owner}` : 'вручную (sandbox start)';
        this._w(`  контейнер: ${info.container}\n`
            + `  владелец:  ${owner}\n`
            + `  образ:     ${info.image} (профиль ${info.profile}, PHP ${info.php})\n`
            + `  сеть:      ${info.network}\n`
            + `  проект:    ${info.project} → ${info.workspace}\n`
            + `  работает:  ${age}\n`);
    }

    /** @param {string} name */
    _flag(name) {
        const v = this.flags[name];
        return typeof v === 'string' && v !== '' ? v : null;
    }

    /** @param {string} s */
    _w(s) {
        this.out.write(s);
    }
}
