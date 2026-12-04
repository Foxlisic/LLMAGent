// @ts-check
import { ToolFailure } from '../tools/failure.js';
import { WS, len, ltrim, trim } from './text.js';

/**
 * Разделы .md-файла: заголовки вне блоков кода (``` / ~~~), границы раздела, поиск по заголовку.
 * Общий разбор для doc_outline/doc_section (чтение) и memory_update (правка).
 *
 * @typedef {{level: number, title: string, start: number, end: number, chars: number}} Section
 *   start/end — номера строк с 1; end — строка перед следующим заголовком того же или более высокого уровня
 */

const FENCE_RE = new RegExp(`^${WS}{0,3}(\`\`\`|~~~)`);
const HEADING_RE = new RegExp(`^${WS}{0,3}(#{1,6})${WS}+(.+?)${WS}*#*${WS}*$`, 'u');

/**
 * Строки без \r (битый UTF-8 уже заменён при чтении файла).
 * @param {string} content
 */
export function lines(content) {
    return content.replaceAll('\r\n', '\n').split('\n');
}

/**
 * @param {string[]} ls
 * @returns {Section[]}
 */
export function sections(ls) {
    /** @type {Section[]} */
    const out = [];
    /** @type {?string} */
    let fence = null;
    ls.forEach((l, i) => {
        const f = FENCE_RE.exec(l);
        if (f) {
            fence = fence === null ? f[1] : (fence === f[1] ? null : fence);
            return;
        }
        const m = fence === null ? HEADING_RE.exec(l) : null;
        if (m) {
            out.push({ level: m[1].length, title: m[2], start: i + 1, end: ls.length, chars: 0 });
        }
    });
    out.forEach((s, k) => {
        for (let j = k + 1; j < out.length; j++) {
            if (out[j].level <= s.level) {
                s.end = out[j].start - 1;
                break;
            }
        }
        s.chars = len(ls.slice(s.start - 1, s.end).join('\n'));
    });
    return out;
}

/**
 * Раздел по тексту заголовка: точное совпадение (без #, регистра и лишних пробелов),
 * иначе единственное частичное. Несколько или ни одного — ToolFailure со списком разделов.
 * @param {Section[]} ss
 * @param {string} heading
 * @param {string} path
 */
export function find(ss, heading, path) {
    const want = norm(heading);
    for (const s of ss) {
        if (norm(s.title) === want) {
            return s;
        }
    }
    const partial = ss.filter((s) => norm(s.title).includes(want));
    if (partial.length === 1) {
        return partial[0];
    }
    const list = (/** @type {Section[]} */ x) => x.slice(0, 30).map((s) => `L${s.start} ${s.title}`).join('; ');
    if (partial.length > 0) {
        throw new ToolFailure('Подходит несколько разделов — уточни heading или укажи line: ' + list(partial));
    }
    throw new ToolFailure(`Раздела «${heading}» в ${path} нет. Разделы: ${ss.length === 0 ? 'нет заголовков' : list(ss)}`);
}

/**
 * Раздел, начинающийся на строке, иначе самый вложенный, который её содержит.
 * @param {Section[]} ss
 * @param {number} line
 * @returns {?Section}
 */
export function atLine(ss, line) {
    /** @type {?Section} */
    let found = null;
    for (const s of ss) {
        if (s.start === line) {
            return s;
        }
        if (s.start <= line && line <= s.end) {
            found = s;
        }
    }
    return found;
}

/** @param {string} s */
export function norm(s) {
    return trim(ltrim(s, '# \t').replace(new RegExp(`${WS}+`, 'gu'), ' ')).toLowerCase();
}
