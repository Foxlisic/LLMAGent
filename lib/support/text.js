// @ts-check
// Строки как в PHP-версии: длина и подстроки — в символах (кодовых точках, как mb_*), а не в 16-битных
// единицах JS (эмодзи — один символ); trim и \s — только ASCII-пробелы (как trim() и PCRE без UCP).
// Так оценка контекста и обрезки остались прежними после переноса с PHP (тексты закреплены spec/golden/).

/** Пробельные символы PHP trim() */
const PHP_TRIM = ' \t\n\r\0\x0B';
/** \s в PCRE (без UCP): пробел, \t, \n, \v, \f, \r */
export const WS = '[ \\t\\n\\v\\f\\r]';

/**
 * mb_strlen
 * @param {string} s
 */
export function len(s) {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c < 0xd800 || c > 0xdbff || i + 1 >= s.length) {
            n++;
        } else {
            const d = s.charCodeAt(i + 1);
            n++;
            if (d >= 0xdc00 && d <= 0xdfff) {
                i++;
            }
        }
    }
    return n;
}

/**
 * mb_substr: start и length в символах; отрицательный start — с конца.
 * @param {string} s
 * @param {number} start
 * @param {?number} [length]
 */
export function sub(s, start, length = null) {
    if (isAscii(s)) {
        const from = start < 0 ? Math.max(0, s.length + start) : start;
        return length === null ? s.slice(from) : s.slice(from, from + Math.max(0, length));
    }
    const chars = Array.from(s);
    const from = start < 0 ? Math.max(0, chars.length + start) : start;
    return (length === null ? chars.slice(from) : chars.slice(from, from + Math.max(0, length))).join('');
}

/**
 * Позиция в символах по позиции в единицах JS.
 * @param {string} s
 * @param {number} unitIndex
 */
export function charIndex(s, unitIndex) {
    return len(s.slice(0, unitIndex));
}

/**
 * trim() из PHP
 * @param {string} s
 * @param {string} [chars]
 */
export function trim(s, chars = PHP_TRIM) {
    return rtrim(ltrim(s, chars), chars);
}

/**
 * @param {string} s
 * @param {string} [chars]
 */
export function ltrim(s, chars = PHP_TRIM) {
    let i = 0;
    while (i < s.length && chars.includes(s[i])) {
        i++;
    }
    return s.slice(i);
}

/**
 * @param {string} s
 * @param {string} [chars]
 */
export function rtrim(s, chars = PHP_TRIM) {
    let i = s.length;
    while (i > 0 && chars.includes(s[i - 1])) {
        i--;
    }
    return s.slice(0, i);
}

/**
 * Длина JSON так, как её считает PHP json_encode(..., JSON_UNESCAPED_UNICODE): там «/» экранируется
 * («\/»), а U+2028/U+2029 — как  . Нужна, чтобы оценка контекста совпадала с PHP.
 * @param {unknown} value
 */
export function phpJsonLength(value) {
    const json = JSON.stringify(value) ?? '';
    let extra = 0;
    for (let i = 0; i < json.length; i++) {
        const c = json.charCodeAt(i);
        if (c === 0x2f) {
            extra += 1;
        } else if (c === 0x2028 || c === 0x2029) {
            extra += 5;
        }
    }
    return len(json) + extra;
}

/** @param {string} s */
function isAscii(s) {
    // eslint-disable-next-line no-control-regex
    return /^[\x00-\x7f]*$/.test(s);
}
