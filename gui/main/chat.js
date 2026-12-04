// @ts-check
// Логика чата окна: история из БД → агент (тот же, что в консоли: инструменты, песочница, память) →
// поток в окно + сохранение в БД. Шаги агента (инструменты, песочница, контекст) — отдельным списком steps
// ответа (событие chat:step), итог ответа — статистикой stats (время, токены, контекст).
// Без Electron — его подключает main.js (emit = рассылка в окна), поэтому сервис тестируется в Node.

import { ROOT, SETTINGS, loadConfig } from '../../config.js';
import { createSession } from '../../lib/app/session.js';
import { Client, LlmError, ModelRegistry } from '../../lib/llm/index.js';
import { DEFAULT_CHAT_TITLE } from './db.js';

const FLUSH_INTERVAL_MS = 500; // как часто сохранять в БД частичный ответ
const RESULT_PREVIEW = 1000;   // символов результата инструмента в карточке шага
const AUTO_TITLE_MAX = 60;     // название нового чата — начало первого вопроса

/**
 * @typedef {import('./db.js').Store} Store
 * @typedef {import('./db.js').MessageRow} MessageRow
 * @typedef {import('../../lib/app/session.js').Session} Session
 * @typedef {(channel: string, payload: object) => void} Emit
 * @typedef {import('../../lib/app/session.js').ToolEvent} ToolEvent
 * @typedef {{id: string, kind: 'tool', name: string, label: string, brief: string, status: 'running'|'ok'|'error',
 *   summary: string, args: string, result: string, truncated: boolean}} ToolStep
 * @typedef {{id: string, kind: 'sandbox'|'context', text: string}} NoteStep
 * @typedef {ToolStep|NoteStep} Step
 * @typedef {{seconds: number, finish: ?string, prompt_tokens: ?number, completion_tokens: ?number, tps: ?number,
 *   context_used: number, context_limit: number, context_pct: number, compacted: number}} Stats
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
        /** @type {Map<number, Promise<void>>} генерация по чату (удаление чата ждёт её) */
        this.jobs = new Map();
        /** @type {Map<number, {content: string, reasoning: string, steps: object[]}>}
         *  ответы в работе: история при переключении чатов берёт их отсюда, а не из БД (там — раз в 0.5 с) */
        this.live = new Map();
        /** @type {Map<number, Promise<Session>>} сеанс агента на чат — создаётся при первом вопросе */
        this.sessions = new Map();
        /** @type {Map<number, {log: (kind: string, text: string) => void, tool: (event: ToolEvent) => void}>}
         *  куда пишут шаги агента текущего ответа */
        this.sinks = new Map();
        this._settings = opts.settings ?? defaultSettings;
        this._baseDir = opts.baseDir ?? ROOT;
        this._root = opts.root ?? null;
        /** @type {?Record<string, any>} */
        this._config = null;
        /** @type {?Client} */
        this._client = null;
    }

    /**
     * Чат с перепиской; ответ, который ещё генерируется, — в текущем состоянии
     * @param {number} chatId
     */
    history(chatId) {
        const chat = this.store.requireChat(chatId);
        const messages = this.store.listMessages(chatId).map((m) => {
            const live = this.live.get(m.id);
            return live === undefined ? m : { ...m, ...live, steps: [...live.steps] };
        });
        return { chat, messages, busy: this.active.has(chatId) };
    }

    // ---------- Список: папки и чаты ----------

    /** Всё для боковой панели: папки, чаты (и архивные), какие чаты сейчас отвечают */
    tree() {
        return { folders: this.store.listFolders(), chats: this.store.listChats(), busy: [...this.active.keys()] };
    }

    /** @param {?number} [folderId] */
    createChat(folderId = null) {
        const chat = this.store.createChat({ folderId });
        this._changed();
        return chat;
    }

    /**
     * @param {number} chatId
     * @param {unknown} title
     */
    renameChat(chatId, title) {
        this.store.renameChat(chatId, title);
        this._changed();
    }

    /**
     * @param {number} chatId
     * @param {boolean} archived
     */
    archiveChat(chatId, archived) {
        this.store.archiveChat(chatId, archived);
        this._changed();
    }

    /**
     * @param {number} chatId
     * @param {?number} folderId null — в общую область
     */
    moveChat(chatId, folderId) {
        this.store.moveChat(chatId, folderId);
        this._changed();
    }

    /**
     * Удалить чат: остановить ответ, дождаться его сохранения, закрыть сеанс агента (песочницы), удалить из БД
     * @param {number} chatId
     */
    async deleteChat(chatId) {
        this.store.requireChat(chatId);
        this.stop(chatId);
        await this.jobs.get(chatId)?.catch(() => {});
        const session = this.sessions.get(chatId);
        this.sessions.delete(chatId);
        if (session !== undefined) {
            await session.then((s) => s.shutdown(), () => {});
        }
        this.store.deleteChat(chatId);
        this._changed();
    }

    /** @param {unknown} [title] */
    createFolder(title) {
        const folder = this.store.createFolder(title);
        this._changed();
        return folder;
    }

    /**
     * @param {number} folderId
     * @param {unknown} title
     */
    renameFolder(folderId, title) {
        this.store.renameFolder(folderId, title);
        this._changed();
    }

    /**
     * @param {number} folderId
     * @param {boolean} archived
     */
    archiveFolder(folderId, archived) {
        this.store.archiveFolder(folderId, archived);
        this._changed();
    }

    /**
     * @param {number} folderId
     * @param {boolean} collapsed
     */
    collapseFolder(folderId, collapsed) {
        this.store.collapseFolder(folderId, collapsed);
        this._changed();
    }

    /** Папку — удалить, её чаты — в общую область @param {number} folderId */
    deleteFolder(folderId) {
        this.store.deleteFolder(folderId);
        this._changed();
    }

    /** Список в окне устарел — окно перечитает tree() */
    _changed() {
        this.emit('chats:changed', {});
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
        const chat = this.store.requireChat(chatId);

        // первый вопрос даёт название новому чату; написали в архивный — он возвращается в список
        if (chat.title === DEFAULT_CHAT_TITLE && this.store.countMessages(chatId) === 0) {
            this.store.renameChat(chatId, autoTitle(question));
        }
        if (chat.archived) this.store.archiveChat(chatId, false);

        const userMessage = this.store.addMessage(chatId, 'user', question);
        const assistantMessage = this.store.addMessage(chatId, 'assistant', '', { status: 'streaming', model: this._config?.model ?? null });

        const controller = new AbortController();
        this.active.set(chatId, controller);

        const job = this.generate(chatId, question, userMessage.id, assistantMessage.id, controller)
            .finally(() => {
                // только свой: следующий вопрос мог уже начаться (chat:done освобождает чат раньше)
                if (this.active.get(chatId) === controller) this.active.delete(chatId);
                if (this.jobs.get(chatId) === job) this.jobs.delete(chatId);
                this.running.delete(job);
            });
        this.running.add(job);
        this.jobs.set(chatId, job);
        this._changed(); // порядок (новые сверху), название, «отвечает»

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
        const state = {
            content: '', reasoning: '', status: 'streaming', /** @type {?string} */ error: null,
            /** @type {Step[]} */ steps: [], /** @type {?Stats} */ stats: null,
        };
        const started = performance.now();
        this.live.set(messageId, state);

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
        // Шаги агента — отдельным списком: вызов инструмента сразу (running), потом с итогом (тот же id)
        /** @param {Step} step */
        const upsert = (step) => {
            breakBeforeText = true;
            const i = state.steps.findIndex((s) => s.id === step.id);
            if (i < 0) state.steps.push(step); else state.steps[i] = step;
            this.emit('chat:step', { chatId, messageId, step });
            if (Date.now() - lastFlush > FLUSH_INTERVAL_MS) flush();
        };
        let calls = 0;
        /** @type {Map<string, string>} id вызова от модели → id шага (у модели id может не быть или повторяться) */
        const ids = new Map();
        this.sinks.set(chatId, {
            log: (kind, text) => {
                // tool — приходит структурно через tool(); здесь только песочница и контекст
                if (kind === 'sandbox' || kind === 'context') upsert({ id: `n${state.steps.length}`, kind, text });
            },
            tool: (event) => {
                let id = ids.get(event.id);
                if (event.phase === 'start' || id === undefined) {
                    id = `t${++calls}`;
                    ids.set(event.id, id);
                }
                const result = event.result ?? '';
                upsert({
                    id, kind: 'tool', name: event.name, label: event.label, brief: event.brief,
                    status: event.phase === 'start' ? 'running' : event.error ? 'error' : 'ok',
                    summary: event.summary ?? '', args: event.args,
                    result: [...result].slice(0, RESULT_PREVIEW).join(''), truncated: [...result].length > RESULT_PREVIEW,
                });
            },
        });

        try {
            const session = await this.session(chatId, [userId, messageId]);
            const response = await session.agent.ask(question, push, { signal: controller.signal });
            state.status = controller.signal.aborted || response.finishReason === 'stopped' ? 'stopped' : 'done';
            state.stats = answerStats(response, session.agent, (performance.now() - started) / 1000);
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
        this.live.delete(messageId);
        // чат свободен до события: окно по chat:done сразу даёт отправить следующий вопрос
        this.active.delete(chatId);
        this.emit('chat:done', { chatId, messageId, status: state.status, error: state.error, stats: state.stats });
        this._changed(); // «отвечает» снят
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
                    log: (kind, text) => this.sinks.get(chatId)?.log(kind, text),
                    onTool: (event) => this.sinks.get(chatId)?.tool(event),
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
 * Настройки окна (gui_* из storage/config.json). config.json с ошибкой — значения по умолчанию: окно должно
 * открыться, а ошибку настроек покажет первый же ответ чата.
 * @param {() => {gui: {markdown_ms: number}}} [load]
 * @returns {{markdown_ms: number}}
 */
export function uiSettings(load = loadConfig) {
    try {
        return { ...load().gui };
    } catch {
        return { markdown_ms: /** @type {number} */ (SETTINGS.gui_markdown_ms.default) };
    }
}

/**
 * Название чата по первому вопросу: первая строка, до 60 символов
 * @param {string} question
 */
export function autoTitle(question) {
    const line = question.split('\n').find((l) => l.trim() !== '') ?? question;
    const chars = [...line.replace(/\s+/g, ' ').trim()];
    return chars.length > AUTO_TITLE_MAX ? chars.slice(0, AUTO_TITLE_MAX - 1).join('') + '…' : chars.join('');
}

/**
 * Статистика ответа: время всего ответа (с инструментами), токены и скорость — последнего запроса к модели
 * (как в консоли), занятость контекста после ответа.
 * @param {import('../../lib/llm/response.js').Response} response
 * @param {{contextUsed(): number, contextLimit(): number, compactedChars(): number}} agent
 * @param {number} seconds
 * @returns {Stats}
 */
export function answerStats(response, agent, seconds) {
    const prompt = response.usage.prompt_tokens ?? null;
    const completion = response.usage.completion_tokens ?? null;
    const used = Math.round(agent.contextUsed());
    const limit = agent.contextLimit();
    return {
        seconds: Math.round(seconds * 10) / 10,
        finish: response.finishReason,
        prompt_tokens: prompt,
        completion_tokens: completion,
        tps: completion !== null && response.seconds > 0 ? Math.round((completion / response.seconds) * 10) / 10 : null,
        context_used: used,
        context_limit: limit,
        context_pct: limit > 0 ? Math.round((used / limit) * 100) : 0,
        compacted: agent.compactedChars(),
    };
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
