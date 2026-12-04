// @ts-check
import { ProjectExporter } from '../sandbox/exporter.js';
import { SandboxManager } from '../sandbox/manager.js';
import { escapeShellArg } from '../support/shell.js';
import { len, rtrim, sub, trim } from '../support/text.js';
import { ToolFailure } from './failure.js';

/**
 * Инструменты песочницы для модели: sandbox.start / exec / stop / put_file / run / export.
 *
 * Модель управляет только теми песочницами, которые запустила сама (в этом сеансе агента).
 * shutdown() останавливает их при выходе — CLI вызывает его при любом завершении, GUI — при закрытии.
 *
 * @typedef {import('../sandbox/manager.js').SandboxInfo} SandboxInfo
 * @typedef {(msg: string) => void} Log
 */
export const HINT = 'Песочница (sandbox_*): Docker-контейнер с PHP CLI, composer, sqlite, Node.js (npm) и rg, где копия проекта лежит '
    + 'в /tmp/workspace. Там можно создавать и править файлы и выполнять любые команды — проект на диске '
    + 'от этого не меняется. Чтобы просто выполнить кусок кода — sandbox_run. Для работы в несколько шагов: '
    + 'sandbox_start, файлы — sandbox_put_file, команды — sandbox_exec, в конце sandbox_stop. '
    + 'Если сеть песочницы none, интернета нет: composer require/install, npm install/ci, curl, apt и т.п. не сработают — '
    + 'если команда упала из-за сети, сразу сообщи об этом пользователю, не ищи обходных путей. '
    + 'node_modules в песочницу не копируется: Node-проекту сначала нужен npm ci, а для него — сеть bridge. '
    + 'Напрямую файлы проекта не меняются: правь их в песочнице, проверяй, затем переноси в проект через '
    + 'sandbox_export (только добавление и замена файлов). Удалять файлы проекта нельзя — если что-то '
    + 'нужно удалить, перечисли эти файлы пользователю в ответе. '
    + 'Береги токены: файлы не переписывай целиком без нужды — точечные правки делай командами в песочнице '
    + '(sed, php-скрипт, patch), копируй и переименовывай через cp/mv; sandbox_put_file — только для новых '
    + 'файлов или полной переделки. Готовые файлы переноси через sandbox_export, а не печатай их в ответе.';

/** Сколько символов stderr показывать модели максимум (stdout обычно важнее объёмом) */
const STDERR_CHARS = 2000;

export class SandboxTools {
    /**
     * @param {SandboxManager} manager
     * @param {string} projectRoot
     * @param {?Log} [log]
     * @param {number} [owner] pid владельца песочниц (по нему находятся осиротевшие)
     */
    constructor(manager, projectRoot, log = null, owner = process.pid) {
        this.manager = manager;
        this.projectRoot = projectRoot;
        this._log = log ?? (() => {});
        this._owner = owner;
        /** @type {Set<string>} id песочниц этого сеанса */
        this._started = new Set();
        /** @type {?string} профиль по умолчанию для сеанса (свойства в окне); null — default_profile из docker.json */
        this._profile = null;
    }

    /**
     * Профиль docker.json по умолчанию для sandbox_start этого сеанса (модель может указать другой явно)
     * @param {?string} name
     */
    useProfile(name) {
        if (name !== null) this.manager.profile(name); // нет такого — ошибка сразу, а не при первом запуске
        this._profile = name;
        return this;
    }

    /** @param {import('./runner.js').ToolRunner} runner */
    register(runner) {
        runner.addHandler('sandbox.start', (v) => this._start(v), HINT, 'sandbox');
        runner.addHandler('sandbox.exec', (v, max) => this._exec(v, max), HINT, 'sandbox');
        runner.addHandler('sandbox.stop', (v) => this._stop(v), HINT, 'sandbox');
        runner.addHandler('sandbox.put_file', (v) => this._putFile(v), HINT, 'sandbox');
        runner.addHandler('sandbox.run', (v, max) => this._run(v, max), HINT, 'sandbox');
        runner.addHandler('sandbox.export', (v) => this._export(v), HINT, 'sandbox');
        // Описание sandbox_start строится по docker.json: модель не должна обещать себе сеть, которую запретили
        runner.describeHandler('sandbox.start', this._startDescription(), { network: this._networkDescription() });
    }

    /** Что модель видит о запуске песочницы: какие сети реально разрешены профилем */
    _startDescription() {
        const net = this.manager.networkOptions(this._profile);
        const network = net.allowed.length > 1
            ? `Сети: ${net.allowed.join(', ')} (по умолчанию ${net.default}).`
            : `Сеть только ${net.allowed[0]} — без интернета.`;
        return 'Запустить песочницу (Docker: PHP CLI, composer, sqlite, Node.js/npm) с копией проекта в /tmp/workspace '
            + '— чтобы выполнять и проверять код. Одна песочница за раз; если уже запущена — вернёт её id. '
            + network;
    }

    /** Описание параметра network: ровно список из storage/docker.json → network_allowed */
    _networkDescription() {
        const net = this.manager.networkOptions(this._profile);
        const list = net.allowed.map((n) => `${n} — ${SandboxManager.networkLabel(n)}`).join('; ');
        return net.allowed.length > 1
            ? `Сеть: ${list}; по умолчанию ${net.default}`
            : `Сеть: ${list}. Другие сети профилем запрещены (storage/docker.json → network_allowed), указать другую нельзя`;
    }

    /** Удалить осиротевшие песочницы (агент упал, не остановив их). Ошибки Docker — молча: песочница может и не понадобиться */
    async cleanup() {
        let removed;
        try {
            removed = await this.manager.cleanup();
        } catch {
            return;
        }
        if (removed.length > 0) {
            this._log('Удалены осиротевшие песочницы: ' + removed.join(', '));
        }
    }

    /** @param {Record<string, string>} v */
    async _start(v) {
        const [info, reused] = await this._ensure(v);
        if (reused) {
            return `Песочница ${info.id} уже запущена (PHP ${info.php}, сеть: ${info.network}) — используй её. `
                + 'Чтобы запустить с другими параметрами, сначала останови её.';
        }
        const network = info.network === 'none' ? ' Сети нет: composer require/install, npm install/ci, curl, apt работать не будут.' : '';
        const warnings = (info.warnings ?? []).length === 0 ? '' : '\nВнимание: ' + (info.warnings ?? []).join('\n');
        return `Песочница ${info.id} запущена: PHP ${info.php}, сеть: ${info.network}.${network} `
            + `Копия проекта — в ${info.workspace} (рабочая папка команд). `
            + `Выполняй команды через sandbox_exec(id="${info.id}", command="...").${warnings}`;
    }

    /**
     * Живая песочница сеанса или новая.
     * @param {Record<string, string>} v
     * @returns {Promise<[SandboxInfo, boolean]>} [описание, true — уже была]
     */
    async _ensure(v) {
        for (const id of [...this._started]) {
            const info = await this.manager.describe(id);
            if (info !== null && info.status === 'running') {
                return [info, true];
            }
            this._started.delete(id);
        }
        const info = await this.manager.start(
            { profile: v.profile ?? this._profile, php: v.php ?? null, network: v.network ?? null, owner: this._owner },
            this.projectRoot,
            this._log,
        );
        this._started.add(info.id);
        this._log(`Песочница ${info.id} запущена`);
        return [info, false];
    }

    /** @param {Record<string, string>} v */
    async _putFile(v) {
        const id = this._resolveId(v.id ?? null);
        const path = String(v.path ?? '');
        const bytes = await this.manager.putFile(id, path, String(v.content ?? ''));
        return `Файл ${path} записан в песочнице ${id} (${bytes} байт).`;
    }

    /**
     * Перенести файл/папку из песочницы в проект: только добавление и замена.
     * @param {Record<string, string>} v
     */
    async _export(v) {
        const id = this._resolveId(v.id ?? null);
        const src = String(v.path ?? '');
        const r = await new ProjectExporter(this.manager, this.projectRoot).export(id, src, v.dest ?? null);

        const changed = r.added.length + r.replaced.length;
        this._log(`В проект перенесено: +${r.added.length}, ~${r.replaced.length} (${src})`);

        const lines = [`Перенесено в проект: добавлено ${r.added.length}, заменено ${r.replaced.length}, `
            + `без изменений ${r.unchanged.length} (${bytes(r.bytes)}).`];
        let list = [...r.added.map((p) => `+ ${p}`), ...r.replaced.map((p) => `~ ${p}`)];
        if (list.length > 50) {
            list = [...list.slice(0, 50), `… и ещё ${list.length - 50}`];
        }
        lines.push(...list);
        if (changed === 0) {
            lines.push('Файлы в проекте уже совпадают с песочницей.');
        }
        lines.push(`Не переносились: ${r.excluded.join(', ')}. Удаление не выполняется: `
            + 'если какие-то файлы проекта больше не нужны, перечисли их пользователю в ответе.');
        return lines.join('\n');
    }

    /**
     * Выполнить код одним вызовом: если песочница сеанса уже есть — в ней,
     * иначе во временной, которая сразу останавливается.
     * @param {Record<string, string>} v
     * @param {number} maxChars
     */
    async _run(v, maxChars) {
        const file = String(v.filename ?? 'run.php');
        const command = String(v.command ?? 'php ' + escapeShellArg(file));

        const [info, reused] = await this._ensure(v);
        const id = info.id;
        let result;
        try {
            await this.manager.putFile(id, file, String(v.code ?? ''));
            result = await this._exec({ id, command, ...(v.timeout !== undefined ? { timeout: v.timeout } : {}) }, maxChars);
        } finally {
            if (!reused) {
                await this.manager.stop(id);
                this._started.delete(id);
                this._log(`Песочница ${id} остановлена (разовый запуск)`);
            }
        }
        const where = reused
            ? `Выполнено в песочнице ${id} (файл ${file} остался в ней).`
            : 'Выполнено во временной песочнице, она уже остановлена.';
        return `${where} Команда: ${command}\n${result}`;
    }

    /**
     * @param {Record<string, string>} v
     * @param {number} maxChars
     */
    async _exec(v, maxChars) {
        const id = this._resolveId(v.id ?? null);
        const command = String(v.command ?? '');
        const timeout = v.timeout !== undefined ? Math.max(1, Math.trunc(Number(v.timeout)) || 0) : null;

        const r = await this.manager.exec(id, command, timeout, maxChars * 4 + 4096);

        const parts = [`Код выхода: ${r.code}`];
        if (r.timedOut) {
            parts[0] += ' (превышено время выполнения — команда остановлена)';
        } else if (r.killed) {
            parts[0] += ' (процесс убит — вероятно, не хватило памяти)';
        } else if (r.cut) {
            parts[0] += ' (вывод слишком длинный — команда остановлена, показано начало)';
        }
        let err = trim(r.err);
        if (err !== '') {
            if (len(err) > STDERR_CHARS) {
                err = '…' + sub(err, -STDERR_CHARS);
            }
            parts.push(`--- stderr ---\n${err}`);
        }
        const out = rtrim(r.out);
        parts.push(out !== '' ? `--- stdout ---\n${out}` : '(stdout пуст)');
        return parts.join('\n');
    }

    /** @param {Record<string, string>} v */
    async _stop(v) {
        const id = this._resolveId(v.id ?? null);
        await this.manager.stop(id);
        this._started.delete(id);
        this._log(`Песочница ${id} остановлена`);
        return `Песочница ${id} остановлена, изменения в ней удалены.`;
    }

    /** @returns {Promise<string[]>} id запущенных и ещё работающих песочниц сеанса */
    async activeIds() {
        const out = [];
        for (const id of this._started) {
            if ((await this.manager.describe(id))?.status === 'running') {
                out.push(id);
            }
        }
        return out;
    }

    /** Остановить все песочницы сеанса (при выходе агента) */
    async shutdown() {
        for (const id of [...this._started]) {
            try {
                await this.manager.stop(id);
                this._log(`Песочница ${id} остановлена (выход)`);
            } catch (e) {
                this._log(`Не удалось остановить песочницу ${id}: ` + (e instanceof Error ? e.message : String(e)));
            }
        }
        this._started.clear();
    }

    /**
     * id из параметра или единственная песочница сеанса.
     * @param {?string} id
     */
    /**
     * Файл из песочницы сеанса (байты): для show_image. Путь — от рабочей папки песочницы или абсолютный внутри неё.
     * @param {string} path
     * @param {number} maxBytes
     * @param {?string} [id]
     */
    async readFile(path, maxBytes, id = null) {
        const sid = this._resolveId(id);
        const info = await this.manager.describe(sid);
        const ws = String(info?.workspace ?? '/tmp/workspace').replace(/\/+$/, '');
        let rel = path.trim();
        if (rel === ws || rel.startsWith(ws + '/')) rel = rel.slice(ws.length + 1);
        rel = rel.replace(/^\.\//, '');
        if (rel === '' || rel.startsWith('/') || rel.split('/').includes('..')) {
            throw new ToolFailure(`Путь ${path}: нужен путь внутри ${ws}`);
        }
        try {
            return await this.manager.readFile(sid, rel, maxBytes);
        } catch (e) {
            throw new ToolFailure(e instanceof Error ? e.message : String(e));
        }
    }

    /** Запущена ли песочница этого сеанса */
    running() {
        return this._started.size > 0;
    }

    _resolveId(id) {
        if (id !== null && id !== '') {
            if (!this._started.has(id)) {
                throw new ToolFailure(`Песочница ${id} не из этого сеанса. Твои: ${this._listStarted()}`);
            }
            return id;
        }
        if (this._started.size === 0) {
            throw new ToolFailure('Песочница не запущена — сначала вызови sandbox_start');
        }
        if (this._started.size === 1) {
            return [...this._started][0];
        }
        throw new ToolFailure('Запущено несколько песочниц — укажи id: ' + this._listStarted());
    }

    _listStarted() {
        return this._started.size === 0 ? 'нет' : [...this._started].join(', ');
    }
}

/** @param {number} n */
function bytes(n) {
    return n >= 1024 ? `${Math.round((n / 1024) * 10) / 10} КБ` : `${n} Б`;
}
