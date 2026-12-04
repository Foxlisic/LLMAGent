// @ts-check
// Логика чата окна: история из БД → агент (тот же, что в консоли: инструменты, песочница, память) →
// поток в окно + сохранение в БД. Шаги агента ([tool], [sandbox], [context]) идут в «Размышления» ответа.
// Без Electron — его подключает main.js (emit = рассылка в окна), поэтому сервис тестируется в Node.

import { ROOT, loadConfig } from '../../config.js';
import { createSession } from '../../lib/app/session.js';
import { Client, LlmError, ModelRegistry } from '../../lib/llm/index.js';

const FLUSH_INTERVAL_MS = 500; // как часто сохранять в БД частичный ответ

/**
 * @typedef {import('./db.js').Store} Store
 * @typedef {import('./db.js').MessageRow} MessageRow
 * @typedef {import('../../lib/app/session.js').Session} Session
 * @typedef {(channel: string, payload: object) => void} Emit
 * @typedef {object} ChatOptions
 * @property {() => Record<string, any>} [settings] настройки агента (по умолчанию — storage/ ask + выбранная модель)
 * @property {string} [baseDir]  корень LocAI (Dockerfile песочницы)
 * @property {?string} [root]    корень проекта для инструментов; null — tools_root из config.json или текущая папка
 */

/** Настройки как у консоли: storage/config.json + модель, выбранная в llm.json */
function defaultSettings() {
    const config = loadConfig();
    return new ModelRegistry(config.llm_file, config.config_file).apply(config);
}

export class ChatService {
    /**
     * @param {Store} store
     * @param {Emit} emit — отправка событий в окно
     * @param {ChatOptions} [opts]
     */
    constructor(store, emit, opts = {}) {
        this.store = store;
        this.emit = emit;
        /** @type {Map<number, AbortController>} */
        this.active = new Map();
        /** @type {Set<Promise<void>>} генерации в работе (ждём их при выходе) */
        this.running = new Set();
        /** @type {Map<number, Promise<Session>>} сеанс агента на чат — создаётся при первом вопросе */
        this.sessions = new Map();
        /** @type {Map<number, (kind: string, text: string) => void>} куда пишут шаги агента текущего ответа */
        this.sinks = new Map();
        this._settings = opts.settings ?? defaultSettings;
        this._baseDir = opts.baseDir ?? ROOT;
        this._root = opts.root ?? null;
        /** @type {?Record<string, any>} */
        this._config = null;
        /** @type {?Client} */
        this._client = null;
    }

    /** @param {number} chatId */
    history(chatId) {
        return {
            chat: this.store.getChat(chatId),
            messages: this.store.listMessages(chatId),
        };
    }

    /**
     * Сохраняет сообщение пользователя, создаёт пустой ответ ассистента
     * и запускает генерацию в фоне. Возвращает оба сообщения сразу.
     * @param {number} chatId
     * @param {unknown} text
     */
    send(chatId, text) {
        const question = String(text ?? '').trim();
        if (!question) throw new Error('Пустое сообщение');
        if (this.active.has(chatId)) throw new Error('Ответ ещё генерируется');

        const userMessage = this.store.addMessage(chatId, 'user', question);
        const assistantMessage = this.store.addMessage(chatId, 'assistant', '', { status: 'streaming', model: this._config?.model ?? null });

        const controller = new AbortController();
        this.active.set(chatId, controller);

        const job = this.generate(chatId, question, userMessage.id, assistantMessage.id, controller)
            .finally(() => {
                // только свой: следующий вопрос мог уже начаться (chat:done освобождает чат раньше)
                if (this.active.get(chatId) === controller) this.active.delete(chatId);
                this.running.delete(job);
            });
        this.running.add(job);

        return { userMessage, assistantMessage };
    }

    /**
     * @param {number} chatId
     * @param {string} question
     * @param {number} userId
     * @param {number} messageId
     * @param {AbortController} controller
     */
    async generate(chatId, question, userId, messageId, controller) {
        const state = { content: '', reasoning: '', status: 'streaming', /** @type {?string} */ error: null };

        let lastFlush = Date.now();
        const flush = () => {
            lastFlush = Date.now();
            try {
                this.store.updateMessage(messageId, state);
            } catch (err) {
                // БД может быть уже закрыта при выходе из приложения
                console.error('Не удалось сохранить сообщение:', err instanceof Error ? err.message : err);
            }
        };

        // Текст ответа после шага с инструментами — с новой строки, а не слитно с текстом до него
        let breakBeforeText = false;
        /** @type {(content: string, reasoning: string) => void} */
        const push = (content, reasoning) => {
            if (content !== '' && breakBeforeText) {
                content = (state.content !== '' ? '\n\n' : '') + content;
                breakBeforeText = false;
            }
            state.content += content;
            state.reasoning += reasoning;
            this.emit('chat:delta', { chatId, messageId, content, reasoning });
            if (Date.now() - lastFlush > FLUSH_INTERVAL_MS) flush();
        };
        // Шаги агента — строками в «Размышления»: [tool] read_file {...} → 120 симв.
        this.sinks.set(chatId, (kind, text) => {
            breakBeforeText = true;
            const lead = state.reasoning !== '' && !state.reasoning.endsWith('\n') ? '\n' : '';
            push('', `${lead}[${kind}] ${text}\n`);
        });

        try {
            const session = await this.session(chatId, [userId, messageId]);
            const response = await session.agent.ask(question, push, { signal: controller.signal });
            state.status = controller.signal.aborted || response.finishReason === 'stopped' ? 'stopped' : 'done';
        } catch (err) {
            if (controller.signal.aborted) {
                state.status = 'stopped';
            } else {
                state.status = 'error';
                state.error = describeError(err);
            }
        } finally {
            this.sinks.delete(chatId);
        }

        flush();
        // чат свободен до события: окно по chat:done сразу даёт отправить следующий вопрос
        this.active.delete(chatId);
        this.emit('chat:done', { chatId, messageId, status: state.status, error: state.error });
    }

    /**
     * Сеанс агента чата: при первом вопросе — новый, с перепиской из БД (кроме только что добавленных сообщений).
     * @param {number} chatId
     * @param {number[]} exclude
     * @returns {Promise<Session>}
     */
    session(chatId, exclude) {
        let pending = this.sessions.get(chatId);
        if (pending === undefined) {
            pending = (async () => {
                if (this._config === null || this._client === null) {
                    this._config = this._settings();
                    this._client = new Client(this._config);
                }
                const config = this._config;
                const session = await createSession(config, this._client, {
                    root: this._root ?? config.tools_root ?? process.cwd(),
                    baseDir: this._baseDir,
                    log: (kind, text) => this.sinks.get(chatId)?.(kind, text),
                });
                session.agent.restoreHistory(restorable(this.store.listMessages(chatId), exclude));
                return session;
            })();
            // не удалось (настройки, модель) — следующий вопрос попробует заново
            pending.catch(() => this.sessions.delete(chatId));
            this.sessions.set(chatId, pending);
        }
        return pending;
    }

    /** @param {number} chatId */
    stop(chatId) {
        this.active.get(chatId)?.abort();
    }

    stopAll() {
        for (const controller of this.active.values()) controller.abort();
    }

    /** Выход: прервать ответы, дождаться их сохранения, остановить песочницы сеансов */
    async shutdown() {
        this.stopAll();
        await Promise.allSettled([...this.running]);
        const sessions = await Promise.allSettled([...this.sessions.values()]);
        await Promise.allSettled(sessions.map((s) => (s.status === 'fulfilled' ? s.value.shutdown() : null)));
    }
}

/**
 * Переписка для агента: пары «вопрос → ответ» с непустым ответом (ошибочные и пустые — пропускаются).
 * @param {MessageRow[]} messages
 * @param {number[]} exclude
 * @returns {{role: string, content: string}[]}
 */
export function restorable(messages, exclude) {
    const list = messages.filter((m) => !exclude.includes(m.id));
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        const next = list[i + 1];
        if (m.role === 'user' && next?.role === 'assistant' && next.content !== '' && next.status !== 'error') {
            out.push({ role: 'user', content: m.content }, { role: 'assistant', content: next.content });
            i++;
        }
    }
    return out;
}

/**
 * Текст ошибки для окна
 * @param {unknown} err
 */
function describeError(err) {
    if (err instanceof LlmError) return err.message;
    if (err instanceof Error) return err.message;
    return String(err);
}
