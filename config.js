// @ts-check
// Настройки агента (Node.js) живут в storage/config.json; здесь — их схема (тип, значение по умолчанию,
// пояснение: в JSON нет комментариев) и загрузчик.
//
// Модели (адреса, ключи, параметры) — в storage/llm.json; выбранная — поле "model" в storage/config.json
// (его читает и пишет ModelRegistry, `llm use NAME`). Переменные LOCAI_BASE_URL / LOCAI_MODEL /
// LOCAI_API_KEY / LOCAI_PROXY переопределяют поля выбранной модели, LOCAI_TOOLS_ROOT — корень инструментов.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Корень проекта агента (где лежат storage/, docker/) */
export const ROOT = path.dirname(fileURLToPath(import.meta.url));
const storage = (/** @type {string} */ name) => path.join(ROOT, 'storage', name);

/** Файл настроек по умолчанию */
export const SETTINGS_FILE = storage('config.json');

/**
 * @typedef {'number'|'integer'|'boolean'|'string'|'?string'|'string[]'|'path'} SettingType
 *   path — строка-путь; относительный считается от корня проекта агента (ROOT)
 * @typedef {{type: SettingType, default: any, help: string, enum?: string[], min?: number, max?: number}} Setting
 */

/**
 * Схема настроек. Порядок — как в storage/config.json и в выводе `node cli/locai.js config`.
 * @type {Record<string, Setting>}
 */
export const SETTINGS = {
    connect_timeout: { type: 'number', default: 5, min: 0, help: 'секунд на соединение с моделью (llm.json может задать свой)' },
    timeout: { type: 'number', default: 600, min: 0, help: 'секунд на весь запрос к модели (генерация на MoE с выгрузкой в RAM бывает долгой)' },
    context_tokens: { type: 'integer', default: 128000, min: 1, help: 'окно модели по умолчанию (context_tokens в llm.json важнее)' },
    context_fill: { type: 'number', default: 0.8, min: 0, max: 1, help: 'доля окна, после которой инструменты больше не вызываются' },
    proxy: { type: 'string', default: '', help: "SOCKS5 для запросов к модели: 'socks5h://[user:pass@]host:port' или 'host:port'; '' — напрямую. proxy модели в llm.json важнее, LOCAI_PROXY — важнее всех" },

    tools_root: { type: '?string', default: null, help: 'корень, внутри которого инструменты видят файлы; null — LOCAI_TOOLS_ROOT или текущая папка (флаг --root важнее)' },
    tool_timeout: { type: 'number', default: 20, min: 1, help: 'секунд на один вызов инструмента' },
    max_tool_steps: { type: 'integer', default: 0, min: 0, help: 'раундов вызовов инструментов на один вопрос; 0 — без лимита (тогда останавливает только лимит контекста context_fill)' },
    context_notice: { type: 'boolean', default: true, help: 'после результатов инструментов сообщать модели, сколько процентов контекста занято (до лимита context_fill) — чтобы она планировала работу' },
    compact_tool_chars: { type: 'integer', default: 2000, min: 0, help: 'результаты инструментов длиннее (символов) убираются из истории пометкой: когда контекст дошёл до chat_fold_at (кроме последних chat_keep_steps шагов); при chat_fold_at = 0 — сразу после того, как модель их увидела; 0 — не сжимать' },
    chat_fold_at: { type: 'number', default: 0.7, min: 0, max: 1, help: 'доля лимита контекста, после которой контекст освобождается: большие результаты пометками, ранние ходы и шаги текущего хода — в сводку; до неё модель видит всё целиком; 0 — выключено' },
    chat_fold_to: { type: 'number', default: 0.4, min: 0, max: 1, help: 'до какой доли лимита освобождать' },
    chat_keep_turns: { type: 'integer', default: 1, min: 1, help: 'последних ходов (с текущим), которые не сворачиваются целиком' },
    chat_keep_steps: { type: 'integer', default: 4, min: 1, help: 'последних шагов текущего хода (вызов инструментов + результаты), которые не сжимаются и не сворачиваются' },
    chat_image_turns: { type: 'integer', default: 3, min: 1, help: 'окно: сколько ходов (с тем, где прислали) картинка остаётся в диалоге, дальше — её текстовая отметка; при нехватке контекста — раньше; перечитать — read_image' },
    chat_fold_llm: { type: 'boolean', default: true, help: 'итог сводки пишет модель (один запрос на партию); false — только заметки и ход по номерам #N' },
    allowed_commands: { type: 'string[]', default: ['rg', 'cat', 'head', 'tail', 'wc', 'ls', 'file'], help: 'программы, которые можно объявлять инструментами (только чтение)' },

    memory_file: { type: 'string', default: 'MEMORY.md', help: 'память проекта в корне — дописывается к системному промпту' },
    memory_max_bytes: { type: 'integer', default: 32768, min: 0, help: 'байт памяти в системном промпте; 0 — не подгружать' },
    memory_edit_files: { type: 'string[]', default: ['MEMORY.md', 'ISSUE.md', 'JOURNAL.md', 'INTERNALS.md'], help: 'что модель может править инструментом memory_update (только в корне проекта)' },

    pandoc_mode: { type: 'string', default: 'docker', enum: ['docker', 'host'], help: 'pandoc_convert: docker — одноразовый контейнер из образа песочницы (проект только на чтение, без сети); host — pandoc из PATH хоста (без изоляции)' },
    pandoc_bin: { type: 'string', default: 'pandoc', help: 'имя программы pandoc (в образе или на хосте)' },
    pandoc_css: { type: 'path', default: 'storage/pandoc.css', help: "стили для PDF/HTML; '' — оформление pandoc по умолчанию" },
    pandoc_pdf_engine: { type: 'string', default: 'weasyprint', help: "движок PDF; '' — движок по умолчанию у pandoc" },
    pandoc_timeout: { type: 'integer', default: 60, min: 1, help: 'секунд на один файл' },
    pandoc_max_files: { type: 'integer', default: 10, min: 1, help: 'файлов за один вызов' },

    gui_debug_export: { type: 'boolean', default: false, help: 'окно, отладка: после каждого ответа писать историю чата, как её видит модель, в storage/sessions/<id чата>.json (вручную — «Экспорт истории» в меню чата)' },
    gui_markdown_ms: { type: 'integer', default: 200, min: 0, help: 'окно: перерисовка Markdown ответа не чаще раза в столько мс (200 = 5 раз в секунду; меньше — живее, но больше CPU; 0 — на каждый кусок). Читается при открытии окна' },
    gui_maximized: { type: 'boolean', default: true, help: 'окно: при открытии сразу развернуть на весь экран (false — обычное окно 1440×800; развернуть/свернуть — кнопка в заголовке)' },
};

/**
 * Поля config.json, которые не настройки агента: выбранная модель (ModelRegistry); в профилях окна ещё
 * распознавание картинок (vision_model) и уровень рассуждений (reasoning) — см. lib/app/profiles.js
 */
export const RESERVED = ['model', 'vision_model', 'reasoning'];

/**
 * @typedef {{value: any, source: 'config.json'|'по умолчанию'|'окружение'|'текущая папка'}} Resolved
 */

/**
 * Значения настроек и откуда они взялись.
 * @param {string} [file]
 * @param {Record<string, string|undefined>} [env]
 * @returns {Record<string, Resolved>}
 * @throws {Error} файл не JSON-объект, неизвестный ключ, неверный тип
 */
export function resolveSettings(file = SETTINGS_FILE, env = process.env) {
    /** @type {Record<string, any>} */
    let data = {};
    if (fs.existsSync(file)) {
        try {
            data = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch (e) {
            throw new Error(`${file}: неверный JSON (${/** @type {Error} */ (e).message})`);
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw new Error(`${file}: ожидается JSON-объект {"настройка": значение}`);
        }
    }
    const errors = [];
    for (const key of Object.keys(data)) {
        if (!Object.hasOwn(SETTINGS, key) && !RESERVED.includes(key)) {
            errors.push(`неизвестная настройка «${key}»`);
        }
    }
    /** @type {Record<string, Resolved>} */
    const out = {};
    for (const [key, s] of Object.entries(SETTINGS)) {
        const has = Object.hasOwn(data, key);
        const value = has ? data[key] : s.default;
        const problem = checkType(value, s);
        if (problem !== null) {
            errors.push(`«${key}»: ${problem}`);
            continue;
        }
        out[key] = { value: s.type === 'path' && value !== '' ? path.resolve(ROOT, value) : value, source: has ? 'config.json' : 'по умолчанию' };
    }
    if (errors.length > 0) {
        throw new Error(`${file}: ${errors.join('; ')}. Список настроек: node cli/locai.js config`);
    }
    if (out.tools_root.value === null) {
        out.tools_root = env.LOCAI_TOOLS_ROOT
            ? { value: env.LOCAI_TOOLS_ROOT, source: 'окружение' }
            : { value: process.cwd(), source: 'текущая папка' };
    }
    return out;
}

/**
 * Настройки агента: значения из storage/config.json поверх значений по умолчанию + пути к файлам
 * данных. Возвращает свежий объект — вызывающий может его менять (ModelRegistry.apply, флаги CLI).
 * Настройки pandoc_* собраны во вложенный объект pandoc, gui_* — в gui.
 * @param {object} [opt]
 * @param {string} [opt.file]
 * @param {Record<string, string|undefined>} [opt.env]
 */
export function loadConfig({ file = SETTINGS_FILE, env = process.env } = {}) {
    const v = Object.fromEntries(Object.entries(resolveSettings(file, env)).map(([k, r]) => [k, r.value]));
    return {
        llm_file: storage('llm.json'),
        prompts_file: storage('prompts.json'),
        config_file: file,
        connect_timeout: /** @type {number} */ (v.connect_timeout),
        timeout: /** @type {number} */ (v.timeout),
        context_tokens: /** @type {number} */ (v.context_tokens),
        context_fill: /** @type {number} */ (v.context_fill),
        proxy: /** @type {string} */ (v.proxy),

        tools_file: storage('tool.json'),
        tools_root: /** @type {string} */ (v.tools_root),
        tool_timeout: /** @type {number} */ (v.tool_timeout),
        max_tool_steps: /** @type {number} */ (v.max_tool_steps),
        context_notice: /** @type {boolean} */ (v.context_notice),
        compact_tool_chars: /** @type {number} */ (v.compact_tool_chars),
        chat_fold_at: /** @type {number} */ (v.chat_fold_at),
        chat_fold_to: /** @type {number} */ (v.chat_fold_to),
        chat_keep_turns: /** @type {number} */ (v.chat_keep_turns),
        chat_keep_steps: /** @type {number} */ (v.chat_keep_steps),
        chat_image_turns: /** @type {number} */ (v.chat_image_turns),
        chat_fold_llm: /** @type {boolean} */ (v.chat_fold_llm),
        allowed_commands: /** @type {string[]} */ (v.allowed_commands),

        memory_file: /** @type {string} */ (v.memory_file),
        memory_max_bytes: /** @type {number} */ (v.memory_max_bytes),
        memory_edit_files: /** @type {string[]} */ (v.memory_edit_files),

        docker_file: storage('docker.json'),
        sandbox_dir: storage('sandboxes'),
        tests_file: storage('tests.json'),
        test_results_dir: storage('test-results'),

        pandoc: {
            mode: /** @type {string} */ (v.pandoc_mode),
            bin: /** @type {string} */ (v.pandoc_bin),
            css: /** @type {string} */ (v.pandoc_css),
            pdf_engine: /** @type {string} */ (v.pandoc_pdf_engine),
            timeout: /** @type {number} */ (v.pandoc_timeout),
            max_files: /** @type {number} */ (v.pandoc_max_files),
        },

        gui: {
            debug_export: /** @type {boolean} */ (v.gui_debug_export),
            markdown_ms: /** @type {number} */ (v.gui_markdown_ms),
            maximized: /** @type {boolean} */ (v.gui_maximized),
        },
    };
}

/**
 * @param {any} v
 * @param {Setting} s
 * @returns {?string} описание ошибки или null
 */
function checkType(v, s) {
    const typeName = { number: 'число', integer: 'целое число', boolean: 'true/false', string: 'строка', '?string': 'строка или null', 'string[]': 'массив строк', path: 'строка-путь' }[s.type];
    let ok;
    switch (s.type) {
        case 'number':
            ok = typeof v === 'number' && Number.isFinite(v);
            break;
        case 'integer':
            ok = Number.isSafeInteger(v);
            break;
        case 'boolean':
            ok = typeof v === 'boolean';
            break;
        case '?string':
            ok = v === null || typeof v === 'string';
            break;
        case 'string[]':
            ok = Array.isArray(v) && v.every((x) => typeof x === 'string');
            break;
        default:
            ok = typeof v === 'string';
    }
    if (!ok) {
        return `ожидается ${typeName}, а не ${JSON.stringify(v)}`;
    }
    if (s.enum && !s.enum.includes(v)) {
        return `одно из: ${s.enum.join(', ')}`;
    }
    if (typeof v === 'number' && ((s.min !== undefined && v < s.min) || (s.max !== undefined && v > s.max))) {
        return `от ${s.min ?? '−∞'} до ${s.max ?? '∞'}`;
    }
    return null;
}
