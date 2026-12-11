// @ts-check
import { len, sub, trim } from '../support/text.js';

/**
 * Сжатие истории диалога: большие результаты инструментов видны модели один шаг, потом убираются.
 *
 * Модель видит результат инструмента в запросе сразу после вызова. Как только она на него ответила
 * (в истории после результата появилось её сообщение), полный текст больше не нужен: нужное она
 * сохранила заметкой (инструмент note) или использовала. Тогда:
 *  - результат длиннее maxChars заменяется короткой пометкой: что это было, сколько весило,
 *    первая строка и как перечитать нужное место точечно;
 *  - длинные строковые аргументы её уже выполненных вызовов (содержимое sandbox_put_file, код
 *    sandbox_run) заменяются пометкой — файл уже записан, текст в контексте не нужен.
 * Аргументы note не трогаются никогда: заметки — это и есть то, что модель решила запомнить.
 *
 * Сжатое повторно не сжимается (узнаётся по префиксу), поэтому вызывать можно перед каждым запросом.
 * Последний ответ модели и всё после него не трогается: свежие результаты она ещё не видела.
 * keepFrom — ещё и всё с этого индекса не трогается (последние шаги хода, когда сжатие идёт по порогу).
 * История не меняется на месте — возвращается новая (изменённые сообщения — копии).
 */
export const STUB_PREFIX = '[Убрано из контекста';
/** Аргументы короче этого не сжимаются: пути, команды, короткие параметры нужны модели для ориентира */
export const ARG_MAX_CHARS = 300;
/** Инструменты, чьи аргументы не сжимаются */
export const KEEP_ARGS = ['note'];

/**
 * @param {Record<string, any>[]} history сообщения без системного промпта
 * @param {number} maxChars
 * @param {number[]} [ids] номера сообщений в архиве (параллельно history) — для ссылки read_chat_message
 * @param {number} [keepFrom] индекс, с которого история не трогается (по умолчанию — только последний ответ модели)
 * @returns {[Record<string, any>[], number, number]} [новая история, убрано символов, сжато элементов]
 */
export function compact(history, maxChars, ids = [], keepFrom = Infinity) {
    if (maxChars <= 0) {
        return [history, 0, 0];
    }
    let lastAssistant = -1;
    history.forEach((m, i) => {
        if ((m.role ?? '') === 'assistant') {
            lastAssistant = i;
        }
    });
    if (lastAssistant === -1) {
        return [history, 0, 0];
    }

    // id вызова → [имя инструмента, аргументы] — для понятной пометки
    /** @type {Map<string, [string, string]>} */
    const calls = new Map();
    for (const m of history) {
        for (const c of m.tool_calls ?? []) {
            calls.set(String(c.id ?? ''), [String(c.function?.name ?? '?'), String(c.function?.arguments ?? '')]);
        }
    }

    const out = [...history];
    let removed = 0;
    let count = 0;
    const end = Math.min(lastAssistant, keepFrom);
    for (let i = 0; i < end; i++) {
        const m = history[i];
        const role = m.role ?? '';

        if (role === 'tool') {
            const content = String(m.content ?? '');
            const n = len(content);
            if (n <= maxChars || content.startsWith(STUB_PREFIX)) {
                continue;
            }
            const [name, args] = calls.get(String(m.tool_call_id ?? '')) ?? ['?', ''];
            const s = stub(name, args, content, n, ids[i] !== undefined ? Number(ids[i]) : null);
            out[i] = { ...m, content: s };
            removed += n - len(s);
            count++;
            continue;
        }

        if (role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
            /** @type {any[]|null} */
            let newCalls = null;
            m.tool_calls.forEach((/** @type {any} */ c, /** @type {number} */ k) => {
                const name = String(c.function?.name ?? '');
                const args = c.function?.arguments ?? '';
                if (KEEP_ARGS.includes(name) || typeof args !== 'string' || len(args) <= ARG_MAX_CHARS) {
                    return;
                }
                let decoded;
                try {
                    decoded = JSON.parse(args);
                } catch {
                    return;
                }
                if (!decoded || typeof decoded !== 'object') {
                    return;
                }
                let changed = false;
                for (const [key, value] of Object.entries(decoded)) {
                    if (typeof value === 'string' && len(value) > ARG_MAX_CHARS && !value.startsWith(STUB_PREFIX)) {
                        decoded[key] = STUB_PREFIX + ': ' + len(value) + ' симв., уже выполнено]';
                        changed = true;
                    }
                }
                if (changed) {
                    const fresh = phpJson(decoded);
                    newCalls ??= [...m.tool_calls];
                    newCalls[k] = { ...c, function: { ...c.function, arguments: fresh } };
                    removed += len(args) - len(fresh);
                    count++;
                }
            });
            if (newCalls !== null) {
                out[i] = { ...m, tool_calls: newCalls };
            }
        }
    }
    return [out, removed, count];
}

/**
 * @param {string} name
 * @param {string} args
 * @param {string} content
 * @param {number} n
 * @param {?number} id
 */
function stub(name, args, content, n, id) {
    const argsShort = len(args) > 160 ? sub(args, 0, 160) + '…' : args;
    // strtok пропускает ведущие разделители: первая непустая строка
    let first = trim(content.split('\n').find((l) => l !== '') ?? '');
    if (len(first) > 160) {
        first = sub(first, 0, 160) + '…';
    }
    const full = id !== null ? ` Полный текст: read_chat_message(id=${id}).` : '';
    return STUB_PREFIX + (id !== null ? ` #${id}` : '') + `: результат ${name} ${argsShort} — ${n} симв., ты его уже видел. `
        + `Начало: «${first}». Нужное из него должно быть в твоих заметках (note); если чего-то не хватает — `
        + `перечитай точечно (doc_section, search, head_file), а не целиком.${full}]`;
}

/**
 * json_encode(..., JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) для объекта аргументов.
 * Отличие от JSON.stringify только в пустом массиве-объекте PHP — здесь не встречается.
 * @param {unknown} v
 */
function phpJson(v) {
    return JSON.stringify(v);
}
