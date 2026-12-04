// @ts-check
import fs from 'node:fs';
import * as md from '../support/markdown.js';
import { rtrim } from '../support/text.js';
import { ToolFailure } from './failure.js';

/**
 * Чтение документации по частям: doc.outline — оглавление .md-файла, doc.section — один раздел.
 *
 * Зачем: README/MEMORY/спецификации на десятки килобайт модель читала целиком, и они оставались
 * в контексте. Теперь она смотрит оглавление (несколько сотен символов) и берёт только нужный раздел.
 *
 * Путь приходит уже проверенным ToolRunner (параметр типа path: внутри корня, существует).
 * Заголовки внутри блоков кода (``` / ~~~) не считаются заголовками.
 */
export const HINT = 'Справочные .md-файлы (README, MEMORY, JOURNAL, документацию) не читай целиком: '
    + 'сначала doc_outline — оглавление с номерами строк и размерами разделов, затем doc_section — '
    + 'только нужный раздел.';

/** Больше этого файлы не разбираем (это уже не документация) */
const MAX_FILE_BYTES = 5_242_880;

export class DocTools {
    /** @param {string} root */
    constructor(root) {
        this.root = root;
    }

    /** @param {import('./runner.js').ToolRunner} runner */
    register(runner) {
        runner.addHandler('doc.outline', (v) => this.outline(String(v.path)), HINT, 'docs');
        runner.addHandler('doc.section', (v) => this.section(
            String(v.path),
            v.heading !== undefined ? String(v.heading) : null,
            v.line !== undefined ? Number(v.line) : null,
        ), HINT, 'docs');
    }

    /** @param {string} path */
    outline(path) {
        const [lines, sections] = this._parse(path);
        const total = lines.length;
        if (sections.length === 0) {
            return `${path}: ${total} строк, заголовков нет — читай по частям через search, head_file, tail_file.`;
        }
        const out = [`${path}: ${total} строк, ${sections.length} разделов. Раздел целиком (с подразделами) — doc_section(path, heading) или doc_section(path, line).`];
        for (const s of sections) {
            out.push(`${'  '.repeat(s.level - 1)}L${s.start}-${s.end} ${'#'.repeat(s.level)} ${s.title} (${size(s.chars)})`);
        }
        return out.join('\n');
    }

    /**
     * @param {string} path
     * @param {?string} heading
     * @param {?number} line
     */
    section(path, heading, line) {
        const [lines, sections] = this._parse(path);
        if (sections.length === 0) {
            throw new ToolFailure(`В ${path} нет заголовков — читай через search, head_file, tail_file`);
        }
        let found;
        if (line !== null) {
            found = md.atLine(sections, line);
            if (found === null) {
                throw new ToolFailure(`Строка ${line} не попадает ни в один раздел ${path} (строк: ${lines.length})`);
            }
        } else if (heading !== null && heading.trim() !== '') {
            found = md.find(sections, heading, path);
        } else {
            throw new ToolFailure('Укажи heading (текст заголовка) или line (номер строки из doc_outline)');
        }
        const text = lines.slice(found.start - 1, found.end).join('\n');
        return `${path} L${found.start}-${found.end}:\n` + rtrim(text);
    }

    /**
     * @param {string} path
     * @returns {[string[], md.Section[]]}
     */
    _parse(path) {
        const full = this.root + '/' + path;
        let stat;
        try {
            stat = fs.statSync(full);
        } catch {
            stat = null;
        }
        if (stat === null || !stat.isFile()) {
            throw new ToolFailure(`${path} — не файл`);
        }
        if (stat.size > MAX_FILE_BYTES) {
            throw new ToolFailure(`${path} слишком большой для разбора — используй search`);
        }
        const lines = md.lines(fs.readFileSync(full, 'utf8'));
        return [lines, md.sections(lines)];
    }
}

/** @param {number} chars */
function size(chars) {
    return chars >= 1000 ? `${Math.round((chars / 1000) * 10) / 10}K симв.` : `${chars} симв.`;
}
