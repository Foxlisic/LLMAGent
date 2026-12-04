// @ts-check
import { WS, charIndex, sub, trim } from '../support/text.js';

/**
 * Архив сообщений сеанса: каждое сообщение истории получает постоянный номер #N и хранится
 * в исходном виде — до сжатия (ContextCompactor) и сворачивания (ChatFolder).
 *
 * Из контекста модели сообщение может исчезнуть, но по номеру его всегда можно достать
 * (read_chat_message) или найти (search_chat). Архив живёт в памяти процесса.
 *
 * @typedef {Record<string, any>} Message
 */
export class ChatArchive {
    constructor() {
        /** @type {Map<number, Message>} номер → исходное сообщение */
        this._messages = new Map();
        this._next = 1;
    }

    /**
     * Добавить сообщение, вернуть его номер.
     * @param {Message} message
     */
    add(message) {
        const id = this._next++;
        this._messages.set(id, structuredClone(message));
        return id;
    }

    /** @param {number} id */
    get(id) {
        return this._messages.get(id) ?? null;
    }

    /**
     * Убрать сообщения с номерами >= fromId (откат неудачного вопроса).
     * @param {number} fromId
     */
    truncate(fromId) {
        for (const id of [...this._messages.keys()]) {
            if (id >= fromId) {
                this._messages.delete(id);
            }
        }
        this._next = Math.min(this._next, fromId);
    }

    clear() {
        this._messages.clear();
        this._next = 1;
    }

    count() {
        return this._messages.size;
    }

    /**
     * Имя инструмента по id вызова (для подписей результатов).
     * @param {string} callId
     */
    toolName(callId) {
        for (const m of this._messages.values()) {
            for (const c of m.tool_calls ?? []) {
                if (String(c.id ?? '') === callId) {
                    return String(c.function?.name ?? '');
                }
            }
        }
        return null;
    }

    /**
     * Сообщение целиком как текст: роль, вызовы инструментов, содержимое.
     * @param {number} id
     */
    render(id) {
        const m = this.get(id);
        if (m === null) {
            return null;
        }
        const role = String(m.role ?? '?');
        if (role === 'tool') {
            const name = this.toolName(String(m.tool_call_id ?? '')) ?? '?';
            return `#${id} результат ${name}:\n` + String(m.content ?? '');
        }
        let out = `#${id} ${role}:`;
        const content = String(m.content ?? '');
        if (content !== '') {
            out += '\n' + content;
        }
        for (const c of m.tool_calls ?? []) {
            out += '\n→ ' + (c.function?.name ?? '?') + ' ' + (c.function?.arguments ?? '');
        }
        return out;
    }

    /**
     * Поиск подстроки (без учёта регистра) по всем сообщениям.
     * @param {string} query
     * @param {number} [limit]
     * @returns {Map<number, string>} номер → фрагмент вокруг совпадения
     */
    search(query, limit = 15) {
        query = trim(query);
        /** @type {Map<number, string>} */
        const hits = new Map();
        if (query === '') {
            return hits;
        }
        const q = query.toLowerCase();
        for (const id of this._messages.keys()) {
            const text = String(this.render(id));
            const unit = text.toLowerCase().indexOf(q);
            if (unit === -1) {
                continue;
            }
            const pos = charIndex(text, unit);
            const start = Math.max(0, pos - 70);
            const snippet = sub(text, start, 180).replace(new RegExp(`${WS}+`, 'gu'), ' ');
            hits.set(id, (start > 0 ? '…' : '') + trim(snippet) + '…');
            if (hits.size >= limit) {
                break;
            }
        }
        return hits;
    }
}
