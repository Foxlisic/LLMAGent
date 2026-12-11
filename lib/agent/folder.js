// @ts-check
import { WS, len, sub, trim } from '../support/text.js';

/**
 * Сворачивание ранних ходов диалога в одно сообщение-сводку.
 *
 * Когда контекст переваливает за долю `at` от лимита, старые ходы (ход = сообщение пользователя
 * и всё до следующего) целиком убираются из истории — партией, пока не останется около `to`.
 * Вместо них в начале истории одно сообщение:
 *   - итог от модели (цель, что сделано, решения, открытые вопросы) — обновляется при каждой партии;
 *   - все заметки note из свёрнутых ходов — дословно;
 *   - ход: по строке на сообщение с номером #N — что было (вопрос, ответ, инструмент и размер результата).
 * Полный текст любого #N остаётся в ChatArchive: read_chat_message / search_chat.
 *
 * Последние `keepTurns` ходов (включая текущий) не сворачиваются никогда, поэтому пара
 * «вызов инструмента — результат» не разрывается. Сворачивание идёт партиями, а не по одному
 * сообщению: сводка стоит в начале истории, и каждое её изменение заставляет сервер заново
 * обработать всё после неё — редкие крупные партии дешевле частых мелких.
 *
 * Тот же класс сворачивает и шаги внутри текущего хода (forSteps()): шаг — сообщение модели с вызовами
 * инструментов и их результаты; вопрос хода и последние `keepSteps` шагов остаются. Сводка шагов
 * дописывается к тексту вопроса хода (BaseAgent.messages), чтобы роли в истории чередовались.
 */
export const MARKER = '[Сводка начала диалога';
export const STEPS_MARKER = '[Свёрнутые шаги этого хода';
const INDEX_MAX_LINES = 60;
const NOTES_MAX_CHARS = 3000;
const SUMMARY_MAX_CHARS = 2500;
const TRANSCRIPT_MAX_CHARS = 16000;

export const SUMMARIZE_PROMPT = 'Ты сжимаешь раннюю часть диалога ИИ-агента с пользователем, чтобы агент мог продолжать работу\n'
    + 'без неё. Напиши сводку по-русски, не длиннее 15 строк:\n'
    + '- цель и задачи пользователя;\n'
    + '- что сделано: какие файлы прочитаны или изменены и зачем, какие команды запускались, итоги;\n'
    + '- принятые решения и выясненные факты (конкретно: имена, пути, значения);\n'
    + '- что осталось открытым.\n'
    + 'Ссылайся на номера сообщений #N, где искать подробности. Не пересказывай содержимое файлов,\n'
    + 'не выдумывай того, чего нет в тексте. Если дана предыдущая сводка — объедини её с новыми\n'
    + 'сообщениями в одну сводку.';

export class ChatFolder {
    /**
     * @param {number} [at]
     * @param {number} [to]
     * @param {number} [keepTurns]
     * @param {boolean} [useLlm]
     */
    constructor(at = 0.7, to = 0.4, keepTurns = 1, useLlm = true, keepSteps = 4) {
        this._at = at;
        this._keepTurns = Math.max(1, keepTurns);
        this._keepSteps = Math.max(1, keepSteps);
        this._to = Math.min(to, at);
        this._useLlm = useLlm;
        /** сводка шагов текущего хода, а не начала диалога */
        this._steps = false;
        /** промпт сводки (свой — из свойств в окне) */
        this.prompt = SUMMARIZE_PROMPT;
        this.reset();
    }

    /** Пустая сводка шагов хода с теми же настройками и промптом */
    forSteps() {
        const f = new ChatFolder(this._at, this._to, this._keepTurns, this._useLlm, this._keepSteps);
        f._steps = true;
        f.prompt = this.prompt;
        return f;
    }

    keepSteps() {
        return this._keepSteps;
    }

    /** номера первого и последнего свёрнутого сообщения ([0, 0] — ещё ничего) */
    range() {
        return [this._firstId, this._lastId];
    }

    /** заметки note из свёрнутого (строки «#N текст») */
    notes() {
        return [...this._notes];
    }

    at() {
        return this._at;
    }

    to() {
        return this._to;
    }

    keepTurns() {
        return this._keepTurns;
    }

    useLlm() {
        return this._useLlm;
    }

    hasSummary() {
        return this._lastId > 0;
    }

    reset() {
        this._summary = '';
        /** @type {string[]} */
        this._index = [];
        /** @type {string[]} */
        this._notes = [];
        this._firstId = 0;
        this._lastId = 0;
        this._droppedLines = 0;
    }

    /**
     * Начала ходов: индексы сообщений пользователя в истории. Служебные сообщения с картинками (read_image,
     * synthetic) — часть хода, а не новый ход.
     * @param {Record<string, any>[]} history
     */
    static turnStarts(history) {
        const starts = [];
        history.forEach((m, i) => {
            if ((m.role ?? '') === 'user' && !m.synthetic) {
                starts.push(i);
            }
        });
        return starts;
    }

    /**
     * Начала шагов хода: индексы сообщений модели с вызовами инструментов после from (вопроса хода)
     * и до следующего вопроса.
     * @param {Record<string, any>[]} history
     * @param {number} from
     */
    static stepStarts(history, from) {
        const starts = [];
        for (let i = from + 1; i < history.length; i++) {
            const m = history[i];
            if ((m.role ?? '') === 'user' && !m.synthetic) {
                break;
            }
            if ((m.role ?? '') === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
                starts.push(i);
            }
        }
        return starts;
    }

    /**
     * Принять свёрнутую партию: обновить ход, заметки и итог.
     * summarize(prompt) → текст — вызов модели; null — итог не обновлять (только ход и заметки).
     * @param {Record<string, any>[]} batch сообщения истории (в контексте — возможно, уже сжатые)
     * @param {number[]} ids их номера в архиве
     * @param {import('./archive.js').ChatArchive} archive
     * @param {?((prompt: string) => Promise<string>|string)} summarize
     * @returns {Promise<?string>} ошибка при обращении к модели за итогом (ход и заметки всё равно обновлены)
     */
    async absorb(batch, ids, archive, summarize) {
        if (batch.length === 0) {
            return null;
        }
        this._firstId = this._firstId || Number(ids[0]);
        this._lastId = Number(ids[ids.length - 1]);

        /** @type {Map<string, [string, string]>} */
        const calls = new Map();
        for (const id of ids) {
            for (const c of archive.get(id)?.tool_calls ?? []) {
                calls.set(String(c.id ?? ''), [String(c.function?.name ?? '?'), String(c.function?.arguments ?? '')]);
            }
        }

        const transcript = [];
        for (const [k, id] of ids.entries()) {
            const m = archive.get(id) ?? {};
            const role = String(m.role ?? '');
            const content = String(m.content ?? '');

            if (role === 'user') {
                this._index.push(`#${id} user: «` + oneLine(content, 140) + '»');
                // к вопросу хода дописана сводка его свёрнутых шагов: она — только в истории, не в архиве
                const own = batch[k];
                if (Array.isArray(own?.foldedNotes)) {
                    this._notes.push(...own.foldedNotes);
                    transcript.push(`#${id} Пользователь: ` + cut(content, 1000));
                    transcript.push(`#${id} (свёрнутые шаги этого хода): ` + cut(String(own.content ?? '').slice(content.length), 3000));
                } else {
                    transcript.push(`#${id} Пользователь: ` + cut(content, 1000));
                }
            } else if (role === 'assistant') {
                if (trim(content) !== '') {
                    this._index.push(`#${id} ответ: «` + oneLine(content, 140) + '»');
                    transcript.push(`#${id} Агент: ` + cut(content, 1000));
                }
                for (const c of m.tool_calls ?? []) {
                    const name = String(c.function?.name ?? '');
                    const args = String(c.function?.arguments ?? '');
                    if (name === 'note') {
                        let text = args;
                        try {
                            const d = JSON.parse(args);
                            if (d && typeof d === 'object' && d.text !== undefined && d.text !== null) {
                                text = String(d.text);
                            }
                        } catch {
                            // не JSON — заметкой считаем аргументы как есть
                        }
                        this._notes.push(`#${id} ` + oneLine(text, 600));
                        transcript.push(`#${id} Агент записал заметку: ` + cut(text, 600));
                    } else {
                        transcript.push(`#${id} Агент вызвал ${name} ` + cut(args, 300));
                    }
                }
            } else if (role === 'tool') {
                const [name, args] = calls.get(String(m.tool_call_id ?? '')) ?? ['?', ''];
                if (name === 'note') {
                    continue; // заметка уже в списке заметок
                }
                const result = content.startsWith('Ошибка:')
                    ? 'ошибка: ' + oneLine(content.slice('Ошибка:'.length), 100)
                    : len(content) + ' симв.';
                this._index.push(`#${id} ${name} ` + oneLine(args, 90) + ` → ${result}`);
                transcript.push(`#${id} Результат ${name}: ` + cut(content, 300));
            }
        }

        // Ограничения: старые строки хода и заметки уходят первыми (их всё равно найдёт search_chat)
        if (this._index.length > INDEX_MAX_LINES) {
            this._droppedLines += this._index.length - INDEX_MAX_LINES;
            this._index = this._index.slice(-INDEX_MAX_LINES);
        }
        while (this._notes.length > 0 && len(this._notes.join('\n')) > NOTES_MAX_CHARS) {
            this._notes.shift();
        }

        if (summarize === null) {
            return null;
        }
        let text = transcript.join('\n');
        if (len(text) > TRANSCRIPT_MAX_CHARS) {
            text = '…' + sub(text, -TRANSCRIPT_MAX_CHARS);
        }
        const prompt = this.prompt + '\n\n'
            + (this._summary !== '' ? `Предыдущая сводка:\n${this._summary}\n\n` : '')
            + `Новые сообщения:\n${text}`;
        let summary;
        try {
            summary = trim(String(await summarize(prompt)));
        } catch (e) {
            return e instanceof Error ? e.message : String(e);
        }
        if (summary !== '') {
            this._summary = len(summary) > SUMMARY_MAX_CHARS ? sub(summary, 0, SUMMARY_MAX_CHARS) + '…' : summary;
        }
        return null;
    }

    /** Сообщение-сводка для начала истории или null, если сворачивать ещё не приходилось */
    message() {
        const content = this.text();
        return content === null ? null : { role: 'user', content };
    }

    /** Текст сводки или null, если сворачивать ещё не приходилось */
    text() {
        if (!this.hasSummary()) {
            return null;
        }
        const parts = [
            (this._steps ? STEPS_MARKER : MARKER) + `: сообщения #${this._firstId}–#${this._lastId} убраны из контекста`
            + (this._steps ? ', последние шаги — ниже как есть' : '') + '. '
            + 'Полный текст любого — read_chat_message(id), поиск по ним — search_chat(query).]',
        ];
        parts.push('Итог:\n' + (this._summary !== '' ? this._summary : '(итог не составлен — см. ход ниже)'));
        if (this._notes.length > 0) {
            parts.push('Заметки (note):\n- ' + this._notes.join('\n- '));
        }
        const index = [...this._index];
        if (this._droppedLines > 0) {
            index.unshift(`… ещё ${this._droppedLines} ранних строк — ищи через search_chat`);
        }
        parts.push('Ход (#номер — что было):\n' + index.join('\n'));
        return parts.join('\n\n');
    }
}

/**
 * @param {string} s
 * @param {number} max
 */
function oneLine(s, max) {
    s = trim(s.replace(new RegExp(`${WS}+`, 'gu'), ' '));
    return len(s) > max ? sub(s, 0, max) + '…' : s;
}

/**
 * @param {string} s
 * @param {number} max
 */
function cut(s, max) {
    s = trim(s);
    return len(s) > max ? sub(s, 0, max) + '…' : s;
}
