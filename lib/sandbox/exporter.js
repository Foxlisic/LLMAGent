// @ts-check
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { trim, rtrim } from '../support/text.js';
import { SandboxError } from './errors.js';

/**
 * Перенос файлов из песочницы в проект: только добавление и замена, никогда не удаление.
 *
 *  - все пути назначения проверяются до первой записи: только внутри проекта, без «..»,
 *    не через симлинки, не поверх папок;
 *  - лимиты числа файлов и объёма из профиля;
 *  - запись атомарная (временный файл + rename), права существующего файла сохраняются;
 *  - одинаковые файлы не перезаписываются.
 *
 * @typedef {{added: string[], replaced: string[], unchanged: string[], bytes: number, excluded: string[]}} ExportResult
 */
export class ProjectExporter {
    /**
     * @param {import('./manager.js').SandboxManager} manager
     * @param {string} projectRoot
     */
    constructor(manager, projectRoot) {
        let real;
        try {
            real = fs.realpathSync(projectRoot);
        } catch {
            real = null;
        }
        if (real === null || !fs.statSync(real).isDirectory()) {
            throw new SandboxError(`Папка проекта не найдена: ${projectRoot}`);
        }
        this.manager = manager;
        this.root = real;
    }

    /**
     * @param {string} id
     * @param {string} src файл или папка в песочнице (относительно workspace)
     * @param {?string} dest куда в проекте (относительно корня); null — тот же путь
     * @returns {Promise<ExportResult>}
     */
    async export(id, src, dest) {
        const info = await this.manager.describe(id);
        if (info === null) {
            throw new SandboxError(`Песочницы ${id} нет`);
        }
        const profile = this.manager.profile(info.profile);
        const maxFiles = Math.trunc(Number(profile.export_max_files ?? 300));
        const maxBytes = Math.trunc(Number(profile.export_max_bytes ?? 10_485_760));
        /** @type {string[]} */
        const exclude = profile.export_exclude ?? ['.git', 'node_modules', 'vendor'];

        src = normalize(stripWorkspace(src, info.workspace), 'путь в песочнице');
        dest = dest === null || dest === undefined || trim(dest) === '' ? src : normalize(dest, 'путь в проекте');

        const files = await this.manager.listFiles(id, src, exclude);
        if (files.length === 0) {
            throw new SandboxError(`В ${src} нет файлов для переноса (исключаются: ${exclude.join(', ')})`);
        }
        if (files.length > maxFiles) {
            throw new SandboxError(`Слишком много файлов: ${files.length} (лимит ${maxFiles}) — перенеси папку поуже`);
        }
        const total = files.reduce((sum, f) => sum + f.size, 0);
        if (total > maxBytes) {
            throw new SandboxError(`Слишком большой объём: ${total} байт (лимит ${maxBytes})`);
        }

        // План: куда пишется каждый файл. Все проверки путей — до первой записи
        /** @type {Map<string, string>} */
        const plan = new Map();
        for (const f of files) {
            const target = targetPath(src, /** @type {string} */ (dest), f.path);
            this._checkTarget(target);
            plan.set(f.path, target);
        }

        /** @type {ExportResult} */
        const result = { added: [], replaced: [], unchanged: [], bytes: 0, excluded: exclude };
        for (const [from, to] of plan) {
            const content = await this.manager.readFile(id, from, maxBytes + 1);
            const status = this._write(to, content);
            result[status].push(to);
            if (status !== 'unchanged') {
                result.bytes += content.length;
            }
        }
        return result;
    }

    /**
     * Проверка, что запись в rel останется внутри проекта и не пойдёт через симлинк.
     * @param {string} rel
     */
    _checkTarget(rel) {
        normalize(rel, 'путь в проекте');
        let cur = this.root;
        const parts = rel.split('/');
        const file = /** @type {string} */ (parts.pop());
        for (const part of parts) {
            cur += '/' + part;
            const st = lstat(cur);
            if (st?.isSymbolicLink()) {
                throw new SandboxError(`Папка ${part} в пути ${rel} — симлинк, запись через него запрещена`);
            }
            if (st !== null && !st.isDirectory()) {
                throw new SandboxError(`В проекте ${part} — файл, а нужна папка (путь ${rel})`);
            }
        }
        const target = lstat(cur + '/' + file);
        if (target?.isSymbolicLink()) {
            throw new SandboxError(`${rel} в проекте — симлинк, заменять его нельзя`);
        }
        if (target?.isDirectory()) {
            throw new SandboxError(`${rel} в проекте — папка, а переносится файл`);
        }
    }

    /**
     * @param {string} rel
     * @param {Buffer} content
     * @returns {'added'|'replaced'|'unchanged'}
     */
    _write(rel, content) {
        this._checkTarget(rel); // ещё раз прямо перед записью
        const target = this.root + '/' + rel;
        try {
            fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o775 });
        } catch {
            throw new SandboxError(`Не удалось создать папку для ${rel}`);
        }
        const exists = lstat(target)?.isFile() ?? false;
        if (exists && sha1(fs.readFileSync(target)) === sha1(content)) {
            return 'unchanged';
        }
        const tmp = `${target}.locai-${crypto.randomBytes(4).toString('hex')}.tmp`;
        try {
            fs.writeFileSync(tmp, content);
        } catch {
            throw new SandboxError(`Не удалось записать ${rel}`);
        }
        try {
            if (exists) {
                fs.chmodSync(tmp, fs.statSync(target).mode & 0o777);
            }
            fs.renameSync(tmp, target);
        } catch {
            fs.rmSync(tmp, { force: true });
            throw new SandboxError(`Не удалось заменить ${rel}`);
        }
        return exists ? 'replaced' : 'added';
    }
}

/**
 * Путь назначения файла file (из песочницы) при переносе src → dest.
 * @param {string} src
 * @param {string} dest
 * @param {string} file
 */
function targetPath(src, dest, file) {
    let rel;
    if (src === '.') {
        rel = file;
    } else if (file === src) {
        return dest; // перенос одного файла
    } else {
        rel = file.slice(src.length + 1);
    }
    return dest === '.' ? rel : dest + '/' + rel;
}

/**
 * /tmp/workspace/x → x (модель может указать абсолютный путь внутри контейнера).
 * @param {string} p
 * @param {string} workspace
 */
export function stripWorkspace(p, workspace) {
    p = trim(p);
    const ws = rtrim(workspace, '/');
    if (p === ws) {
        return '.';
    }
    if (p.startsWith(ws + '/')) {
        return p.slice(ws.length + 1);
    }
    if (p.startsWith('/')) {
        throw new SandboxError(`Переносить можно только из ${ws}: ${p}`);
    }
    return p;
}

/**
 * a/./b// → a/b; «..», абсолютные пути и нулевые байты запрещены; '' → '.'.
 * @param {string} p
 * @param {string} what
 */
export function normalize(p, what) {
    p = trim(p);
    if (p.startsWith('/') || p.includes('\0') || p.includes('\\')) {
        throw new SandboxError(`Недопустимый ${what}: ${p}`);
    }
    const parts = [];
    for (const part of p.split('/')) {
        if (part === '' || part === '.') {
            continue;
        }
        if (part === '..') {
            throw new SandboxError(`Недопустимый ${what} (выход за пределы через ..): ${p}`);
        }
        parts.push(part);
    }
    return parts.length === 0 ? '.' : parts.join('/');
}

/** @param {string} p */
function lstat(p) {
    try {
        return fs.lstatSync(p);
    } catch {
        return null;
    }
}

/** @param {Buffer} b */
function sha1(b) {
    return crypto.createHash('sha1').update(b).digest('hex');
}
