// @ts-check
/**
 * Краткая запись вызова инструмента для людей (окно, журнал): [Чтение оглавления] "ISSUE.md" → 303 симв.
 *
 * В storage/tool.json у инструмента (модели эти поля не уходят):
 *   label — название по-русски («Чтение оглавления»); нет — имя инструмента;
 *   brief — шаблон: {param} — значение параметра (или его default), [ … ] — необязательная часть: выпадает
 *           целиком, если в ней пустой параметр. Пример: "{pattern}"[ в "{path}"]. Нет шаблона — первый
 *           обязательный параметр в кавычках.
 *
 * @typedef {import('./registry.js').Tool} Tool
 */

const VALUE_MAX = 60;
const BRIEF_MAX = 120;

/**
 * @param {?Tool} tool описание из реестра (null — неизвестный инструмент)
 * @param {string} name имя, которое вызвала модель
 * @param {string} argsJson аргументы вызова (JSON от модели)
 * @returns {{label: string, brief: string}}
 */
export function describeCall(tool, name, argsJson) {
    /** @type {Record<string, unknown>} */
    let args = {};
    try {
        const parsed = JSON.parse(argsJson || '{}');
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            args = parsed;
        }
    } catch {
        // неверный JSON — покажем без аргументов
    }
    /** @type {Record<string, unknown>} */
    const values = {};
    for (const [p, def] of Object.entries(tool?.params ?? {})) {
        if (def.default !== undefined && def.default !== null) {
            values[p] = def.default;
        }
    }
    Object.assign(values, args);

    const template = tool?.brief ?? defaultTemplate(tool);
    return { label: tool?.label || name, brief: clip(fill(template, values), BRIEF_MAX) };
}

/**
 * Итог вызова для людей: первая строка ошибки или размер результата
 * @param {string} result
 */
export function resultSummary(result) {
    return result.startsWith('Ошибка:') ? result.split('\n')[0] : `${[...result].length} симв.`;
}

/**
 * Заполнить шаблон: [ … ] с пустым параметром выпадает, остальные {param} — значениями
 * @param {string} template
 * @param {Record<string, unknown>} values
 */
export function fill(template, values) {
    const value = (/** @type {string} */ p) => short(values[p]);
    const optional = template.replace(/\[([^\]]*)\]/g, (_, part) => {
        const names = [...part.matchAll(/\{([a-z0-9_]+)\}/g)].map((m) => m[1]);
        return names.some((p) => value(p) === '') ? '' : part;
    });
    return optional.replace(/\{([a-z0-9_]+)\}/g, (_, p) => value(p)).replace(/\s+/g, ' ').trim();
}

/** @param {?Tool} tool */
function defaultTemplate(tool) {
    const params = Object.entries(tool?.params ?? {});
    const first = params.find(([, def]) => def.required) ?? params[0];
    return first ? `["{${first[0]}}"]` : '';
}

/**
 * Значение одной строкой: переводы строк — пробелы, длинное — с «…»
 * @param {unknown} v
 */
function short(v) {
    if (v === undefined || v === null) {
        return '';
    }
    const s = (typeof v === 'string' ? v : JSON.stringify(v)).replace(/\s+/g, ' ').trim();
    return clip(s, VALUE_MAX);
}

/**
 * @param {string} s
 * @param {number} max
 */
function clip(s, max) {
    const chars = [...s];
    return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : s;
}
