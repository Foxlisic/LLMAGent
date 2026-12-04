// @ts-check
import fs from 'node:fs';
import { len, rtrim, trim } from '../support/text.js';

/**
 * Память проекта — MEMORY.md: самодокументация (карта файлов, константы, инварианты). Очередь задач — ISSUE.md.
 *
 * Читается при старте агента и дописывается к системному промпту, чтобы контекст не терялся
 * после перезапуска: модель сразу знает проект и не тратит шаги на его обход.
 *
 * Блок постоянен между запросами и идёт сразу после базового промпта — начало контекста
 * по-прежнему первое, переиспользование его сервером (REUSED у Strata) не рвётся.
 * Размер ограничен, чтобы память не съела окно модели: лишнее обрезается по границе строки,
 * и модель видит пометку, что остальное — в файле.
 */
export const FILE = 'MEMORY.md';
export const MAX_BYTES = 32768;
/** Грубая оценка токенов: символов на токен (как в BaseAgent) */
const CHARS_PER_TOKEN = 3.0;

export const HEADER = 'Память проекта (файл MEMORY.md в корне) — контекст о проекте: карта файлов, '
    + 'ключевые константы, инварианты безопасности. Учитывай её в ответах и в правках. '
    + 'Не в памяти (читай doc_outline/doc_section по необходимости): README.md — руководство, '
    + 'INTERNALS.md — все константы и детали песочницы, ISSUE.md — открытые задачи, JOURNAL.md — история. '
    + 'Перед работой над кодом проекта (правка, улучшение, поиск ошибки) открой раздел «Open» в ISSUE.md '
    + '(doc_outline → doc_section): нет ли там уже этой задачи или связанной проблемы, учти её; '
    + 'сделал пункт — убери его из «Open» и запиши в JOURNAL.md.';

export const FOOTER = 'После правок файлов проекта: memory_update — строка в JOURNAL.md (что сделано и как проверено), '
    + 'найденные проблемы и идеи — в ISSUE.md, MEMORY.md — только если изменились карта, константы или инварианты. '
    + 'Код возвращай в проект через sandbox_export.';

export class ProjectMemory {
    /**
     * @param {string} path путь к файлу в проекте
     * @param {string} text текст, который уходит в системный промпт (возможно, обрезанный)
     * @param {number} bytes размер файла в байтах (до обрезки)
     * @param {boolean} truncated
     */
    constructor(path, text, bytes, truncated) {
        this.path = path;
        this.text = text;
        this.bytes = bytes;
        this.truncated = truncated;
        Object.freeze(this);
    }

    /**
     * Прочитать память проекта из корня.
     * null — файла нет, имя недопустимо, файл пустой, недоступен или лимит выставлен в 0.
     * @param {string} root корень проекта (там же, где работают инструменты)
     * @param {string} [filename] имя файла памяти, только имя без пути
     * @param {?number} [maxBytes] лимит текста в байтах (memory_max_bytes)
     */
    static load(root, filename = FILE, maxBytes = null) {
        if (root === '' || filename.includes('/') || filename.includes('\\') || filename.includes('..') || trim(filename) === '') {
            return null;
        }
        const limit = Math.max(0, maxBytes ?? MAX_BYTES);
        if (limit === 0) {
            return null;
        }
        const path = rtrim(root, '/\\') + '/' + filename;
        let full;
        try {
            if (!fs.statSync(path).isFile()) {
                return null;
            }
            full = fs.readFileSync(path);
        } catch {
            return null;
        }
        const asText = full.toString('utf8');
        if (trim(asText) === '') {
            return null;
        }
        const bytes = full.length;
        const truncated = bytes > limit;
        let text = asText;
        if (truncated) {
            // как mb_strcut: режем по байтам, не ломая многобайтовые символы
            let end = limit;
            while (end > 0 && (full[end] & 0xc0) === 0x80) {
                end--;
            }
            let cut = full.subarray(0, end);
            const nl = cut.lastIndexOf(0x0a);
            if (nl !== -1) {
                cut = cut.subarray(0, nl); // по границе строки
            }
            text = rtrim(cut.toString('utf8')) + `\n\n[Память обрезана по лимиту ${human(limit)}`
                + `; остальное — в файле ${filename}: читай его инструментами.]`;
        }
        return new ProjectMemory(path, text, bytes, truncated);
    }

    /**
     * Дописать память к системному промпту (постоянный блок, идёт сразу за базовым промптом).
     * @param {string} system
     * @param {string} [header] свой текст перед MEMORY.md (свойства в окне)
     * @param {string} [footer] свой текст после
     */
    appendTo(system, header = HEADER, footer = FOOTER) {
        const block = system === '' ? header : system + '\n\n' + header;
        return block + '\n\n' + this.text + '\n\n' + footer;
    }

    /** Одна строка для консоли: что загружено и сколько это стоит в контексте */
    describe() {
        const tokens = Math.ceil(len(this.text) / CHARS_PER_TOKEN);
        const line = `${this.path} — ${this.bytes} Б, ~${tokens} токенов в системном промпте`;
        return this.truncated ? line + ' (обрезано по лимиту)' : line;
    }
}

/** @param {number} bytes */
function human(bytes) {
    return bytes >= 1024 ? `${Math.round((bytes / 1024) * 10) / 10} КБ` : `${bytes} Б`;
}
