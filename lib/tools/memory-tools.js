// @ts-check
import crypto from 'node:crypto';
import fs from 'node:fs';
import * as md from '../support/markdown.js';
import { len, rtrim, trim } from '../support/text.js';
import { ToolFailure } from './failure.js';

/**
 * memory.update — правка служебных .md проекта по разделам: MEMORY.md (память), ISSUE.md (очередь
 * задач и замечаний), JOURNAL.md (журнал), INTERNALS.md (подробности для правок кода).
 * Список файлов — storage/config.json → memory_edit_files.
 *
 * Это единственное место, где модель пишет в проект напрямую, без песочницы (кроме pandoc_convert):
 *  - только файлы из списка, только в корне проекта, не символьные ссылки;
 *  - правка одного раздела: replace (тело раздела), append (в конец), prepend (сразу после заголовка),
 *    create (новый раздел: в конец файла или перед указанным разделом);
 *  - MEMORY.md не больше memory_max_bytes — память целиком уходит в системный промпт;
 *  - запись через временный файл + rename, права существующего файла сохраняются.
 *
 * Системный промпт в этом сеансе не меняется (иначе сервер пересчитает весь контекст): новая память
 * действует со следующего сеанса, об этом сказано в ответе инструмента.
 */
export const HINT = 'Память проекта (MEMORY.md) — только актуальное и важное для каждой задачи: карта, '
    + 'ключевые лимиты, инварианты. Меняй её memory_update по разделам, коротко; подробности — в INTERNALS.md, '
    + 'найденные проблемы и идеи — в ISSUE.md, запись о сделанном — в JOURNAL.md (тоже memory_update). '
    + 'Сначала doc_outline файла.';

export const MODES = ['replace', 'append', 'prepend', 'create'];
/** Лимит для файлов, кроме памяти */
const OTHER_MAX_BYTES = 262_144;
const CONTENT_MAX_CHARS = 16_000;

export class MemoryTools {
    /**
     * @param {string} root
     * @param {string[]} [files] разрешённые имена файлов в корне (первый — по умолчанию)
     * @param {string} [memoryFile]
     * @param {number} [memoryMaxBytes]
     */
    constructor(root, files = ['MEMORY.md', 'ISSUE.md', 'JOURNAL.md', 'INTERNALS.md'], memoryFile = 'MEMORY.md', memoryMaxBytes = 32768) {
        let real;
        try {
            real = fs.realpathSync(root);
        } catch {
            real = null;
        }
        if (real === null || !fs.statSync(real).isDirectory()) {
            throw new Error(`Корень проекта не найден: ${root}`);
        }
        this.root = rtrim(real, '/');
        this.files = files.map(String).filter((f) => f !== '' && !/[/\\\0]|\.\./.test(f));
        this.memoryFile = memoryFile;
        this.memoryMaxBytes = memoryMaxBytes;
    }

    /** @param {import('./runner.js').ToolRunner} runner */
    register(runner) {
        if (this.files.length === 0) {
            return;
        }
        runner.addHandler('memory.update', (v) => this.update(v), HINT, 'memory');
        runner.describeHandler('memory.update', null, {
            file: `Файл: ${this.files.join(', ')} (по умолчанию ${this.files[0]})`,
        });
    }

    /** @param {Record<string, string>} v */
    update(v) {
        const file = trim(String(v.file ?? '')) || this.files[0];
        if (!this.files.includes(file)) {
            throw new ToolFailure(`Править можно только: ${this.files.join(', ')} (не ${file})`);
        }
        const mode = trim(String(v.mode ?? 'replace')).toLowerCase();
        if (!MODES.includes(mode)) {
            throw new ToolFailure('mode: ' + MODES.join(' | '));
        }
        const content = String(v.content ?? '').replaceAll('\r\n', '\n');
        if (len(content) > CONTENT_MAX_CHARS) {
            throw new ToolFailure(`content длиннее ${CONTENT_MAX_CHARS} символов — правь по разделам`);
        }
        const heading = trim(String(v.heading ?? ''));
        const line = v.line !== undefined && v.line !== '' ? Math.trunc(Number(v.line)) : null;

        const path = this.root + '/' + file;
        let lstat = null;
        try {
            lstat = fs.lstatSync(path);
        } catch {
            lstat = null;
        }
        if (lstat?.isSymbolicLink()) {
            throw new ToolFailure(`${file} — символьная ссылка, править её нельзя`);
        }
        const exists = lstat?.isFile() ?? false;
        if (!exists && lstat !== null) {
            throw new ToolFailure(`${file} — не файл`);
        }
        if (!exists && mode !== 'create') {
            throw new ToolFailure(`${file} ещё нет — создай его разделом: mode=create, content начинается с заголовка`);
        }

        const before = exists ? fs.readFileSync(path, 'utf8') : '';
        let lines = exists ? md.lines(before) : [];
        const sections = md.sections(lines);
        const fresh = md.lines(rtrim(content, '\n'));
        if (trim(content) === '' && mode !== 'replace') {
            throw new ToolFailure('Пустой content — нечего записывать');
        }

        let what;
        if (mode === 'create') {
            [lines, what] = this._create(lines, sections, fresh, heading, line, file);
        } else {
            const section = this._target(sections, heading, line, file);
            [lines, what] = this._edit(lines, section, fresh, mode);
        }

        const after = rtrim(lines.join('\n'), '\n') + '\n';
        const afterBytes = Buffer.byteLength(after);
        const beforeBytes = Buffer.byteLength(before);
        const limit = file === this.memoryFile ? this.memoryMaxBytes : OTHER_MAX_BYTES;
        if (limit > 0 && afterBytes > limit) {
            throw new ToolFailure(`${file} станет ${afterBytes} байт — больше лимита ${limit}. `
                + 'Сократи текст, перенеси подробности в ISSUE.md или README.md.');
        }
        if (after === before) {
            return `${file}: без изменений (${what} уже такой).`;
        }
        this._write(path, after);
        const note = file === this.memoryFile
            ? ' Новая память попадёт в системный промпт со следующего сеанса; в этом сеансе продолжай с тем, что знаешь.'
            : '';
        return `${file}: ${what} (${beforeBytes} → ${afterBytes} байт).${note}`;
    }

    /**
     * @param {md.Section[]} sections
     * @param {string} heading
     * @param {?number} line
     * @param {string} file
     */
    _target(sections, heading, line, file) {
        if (line !== null) {
            const s = md.atLine(sections, line);
            if (s === null) {
                throw new ToolFailure(`Строка ${line} не попадает ни в один раздел ${file}`);
            }
            return s;
        }
        if (heading === '') {
            throw new ToolFailure('Укажи heading (заголовок раздела) или line (строка из doc_outline)');
        }
        return md.find(sections, heading, file);
    }

    /**
     * replace / append / prepend внутри раздела. Заголовки уровня раздела и выше в content запрещены —
     * они сломали бы соседние разделы (для нового раздела — create).
     * @param {string[]} lines
     * @param {md.Section} s
     * @param {string[]} fresh
     * @param {string} mode
     * @returns {[string[], string]}
     */
    _edit(lines, s, fresh, mode) {
        // модель часто повторяет заголовок раздела в начале content — он уже есть
        if (fresh.length > 0 && /^[ \t\n\v\f\r]{0,3}#{1,6}[ \t\n\v\f\r]/.test(fresh[0]) && md.norm(fresh[0]) === md.norm(s.title)) {
            fresh = fresh.slice(1);
            while (fresh.length > 0 && trim(fresh[0]) === '') {
                fresh = fresh.slice(1);
            }
        }
        for (const subSection of md.sections(fresh)) {
            if (subSection.level <= s.level) {
                throw new ToolFailure(`В content заголовок «${subSection.title}» уровня ${subSection.level} — не выше подраздела `
                    + `«${s.title}» (уровень ${s.level + 1}+). Новый раздел — mode=create.`);
            }
        }

        const head = s.start; // индекс строки сразу после заголовка
        const end = s.end; // последняя строка раздела (номер с 1) = индекс следующей строки
        const body = lines.slice(head, end);
        let tailBlank = 0; // пустые строки-разделители перед следующим разделом
        for (let i = body.length - 1; i >= 0 && trim(body[i]) === ''; i--) {
            tailBlank++;
        }
        let core = body.slice(0, body.length - tailBlank);
        let lead = 0;
        while (lead < core.length && trim(core[lead]) === '') {
            lead++;
        }
        core = core.slice(lead);

        core = mode === 'replace' ? fresh
            : mode === 'append' ? (core.length === 0 ? fresh : [...core, ...fresh])
                : (core.length === 0 ? fresh : [...fresh, ...core]);
        const isLast = end >= lines.length;
        let newBody = core.length > 0 ? ['', ...core, ''] : [''];
        if (isLast) {
            newBody = newBody.slice(0, -1);
        }
        const out = [...lines];
        out.splice(head, end - head, ...newBody);

        const verb = { replace: 'раздел заменён', append: 'дописано в конец раздела', prepend: 'дописано в начало раздела' }[mode];
        return [out, `«${s.title}» — ${verb}`];
    }

    /**
     * Новый раздел: content начинается с заголовка; вставка перед разделом heading/line или в конец файла.
     * @param {string[]} lines
     * @param {md.Section[]} sections
     * @param {string[]} fresh
     * @param {string} heading
     * @param {?number} line
     * @param {string} file
     * @returns {[string[], string]}
     */
    _create(lines, sections, fresh, heading, line, file) {
        const own = md.sections(fresh);
        if (own.length === 0 || own[0].start !== 1) {
            throw new ToolFailure('mode=create: content должен начинаться с заголовка нового раздела (например «## 10. Название»)');
        }
        for (const s of sections) {
            if (s.level === own[0].level && md.norm(s.title) === md.norm(own[0].title)) {
                throw new ToolFailure(`Раздел «${s.title}» уже есть (L${s.start}) — правь его mode=replace/append`);
            }
        }
        const out = [...lines];
        while (out.length > 0 && trim(out[out.length - 1]) === '') {
            out.pop();
        }
        if (heading === '' && line === null) {
            return [out.length === 0 ? fresh : [...out, '', ...fresh], `новый раздел «${own[0].title}» в конце файла`];
        }
        const before = this._target(sections, heading, line, file);
        out.splice(before.start - 1, 0, ...fresh, '');
        return [out, `новый раздел «${own[0].title}» перед «${before.title}»`];
    }

    /**
     * @param {string} path
     * @param {string} text
     */
    _write(path, text) {
        const tmp = `${path}.locai-${crypto.randomBytes(4).toString('hex')}.tmp`;
        try {
            fs.writeFileSync(tmp, text);
            if (fs.existsSync(path)) {
                fs.chmodSync(tmp, fs.statSync(path).mode & 0o777);
            }
            fs.renameSync(tmp, path);
        } catch {
            fs.rmSync(tmp, { force: true });
            throw new ToolFailure('Не удалось сохранить ' + path.split('/').pop());
        }
    }
}
