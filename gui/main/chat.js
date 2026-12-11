// @ts-check
// Логика чата окна: история из БД → агент (тот же, что в консоли: инструменты, песочница, память) →
// поток в окно + сохранение в БД. Шаги агента (инструменты, песочница, контекст) — отдельным списком steps
// ответа (событие chat:step), итог ответа — статистикой stats (время, токены, контекст).
// Без Electron — его подключает main.js (emit = рассылка в окна), поэтому сервис тестируется в Node.

import fs from 'node:fs';
import path from 'node:path';
import { ROOT, SETTINGS, loadConfig } from '../../config.js';
import { createSession } from '../../lib/app/session.js';
import { Client, LlmError, ModelRegistry } from '../../lib/llm/index.js';
import { DEFAULT_CHAT_TITLE } from './db.js';
import { SettingsCatalog } from './settings.js';
import { BASE_SLUG, Profiles } from '../../lib/app/profiles.js';
import { IMAGE_MAX_COUNT } from './images.js';
import { describeImage, withImages } from '../../lib/agent/vision.js';
import { DEFAULT_PROMPTS } from '../../lib/agent/prompts.js';
import { findAgent, listAgents, loadAgent } from '../../lib/agents/registry.js';
import { AgentHost } from './agents.js';

const FLUSH_INTERVAL_MS = 500; // как часто сохранять в БД частичный ответ
const RESULT_PREVIEW = 1000;   // символов результата инструмента в карточке шага
const AUTO_TITLE_MAX = 60;     // название нового чата — начало первого вопроса

/**
 * @typedef {import('./db.js').Store} Store
 * @typedef {import('./db.js').MessageRow} MessageRow
 * @typedef {import('./db.js').ImageRow} ImageRow
 * @typedef {import('./images.js').ImageCodec} ImageCodec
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
 * @property {() => Record<string, any>} [load] настройки (по умолчанию loadConfig: storage/config.json)
 * @property {(config: Record<string, any>, model: string) => Record<string, any>} [apply]
 *   настройки + модель из llm.json (по умолчанию ModelRegistry.apply)
 * @property {string} [baseDir]  корень LocAI (Dockerfile песочницы)
 * @property {?string} [root]    рабочий каталог по умолчанию; null — tools_root из config.json или текущая папка
 * @property {?ImageCodec} [codec] проверка и пересборка картинок (main.js — на nativeImage); null — без картинок
 * @property {string} [sessionsDir] куда «Экспорт истории» пишет <chatId>.json (по умолчанию storage/sessions)
 * @property {?Profiles} [profiles] профили (Персонализация); null — только базовый
 * @property {string} [agentsDir] свои агенты (Автоматизация), по умолчанию agents/ в корне LocAI
 */

/**
 * Модель из llm.json поверх настроек — как у консоли
 * @param {Record<string, any>} config
 * @param {string} model
 */
function applyModel(config, model) {
    return new ModelRegistry(config.llm_file, config.config_file).apply(config, model);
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
        /** @type {Map<number, import('../../lib/agent/base-agent.js').ContextMap>} последняя карта контекста чата (панель) */
        this.contexts = new Map();
        /** @type {Map<number, number>} чат → когда начался текущий ответ (Date.now) — таймер панели */
        this.startedAt = new Map();
        /** @type {Map<number, {log: (kind: string, text: string) => void, tool: (event: ToolEvent) => void,
         *   image: import('../../lib/tools/image-tools.js').ImageSink}>}
         *  куда пишут шаги агента текущего ответа */
        this.sinks = new Map();
        this._load = opts.load ?? (() => loadConfig());
        this._apply = opts.apply ?? applyModel;
        this._baseDir = opts.baseDir ?? ROOT;
        this._codec = opts.codec ?? null;
        this.sessionsDir = opts.sessionsDir ?? path.join(ROOT, 'storage', 'sessions');
        this.agentsDir = opts.agentsDir ?? path.join(ROOT, 'agents');
        /** @type {Map<number, Promise<AgentHost>>} агент запуска (Автоматизация) — создаётся при первом обращении */
        this.hosts = new Map();
        this.catalog = new SettingsCatalog({
            load: this._load, root: opts.root ?? null,
            profiles: opts.profiles === undefined ? new Profiles({ storageDir: path.join(ROOT, 'storage') }) : opts.profiles,
        });
        /** @type {Map<string, Client>} клиент — один на модель и уровень рассуждений */
        this._clients = new Map();
        /** @type {Set<number>} свойства чата сменились во время ответа — сеанс пересоздать после него */
        this.stale = new Set();
    }

    /**
     * Чат с перепиской; ответ, который ещё генерируется, — в текущем состоянии
     * @param {number} chatId
     */
    history(chatId) {
        const chat = this.store.requireChat(chatId);
        const messages = this._withImages(chatId).map((m) => {
            const live = this.live.get(m.id);
            return live === undefined ? m : { ...m, ...live, steps: [...live.steps] };
        });
        return { chat, messages, busy: this.active.has(chatId) };
    }

    /**
     * Панель контекста: последняя карта контекста чата (что модель увидит в следующем запросе) и начало текущего
     * ответа. Сеанса нет (вопросов после запуска окна не было) — map: null, сеанс ради панели не открывается.
     * @param {number} chatId
     * @returns {Promise<{map: ?import('../../lib/agent/base-agent.js').ContextMap, busySince: ?number}>}
     */
    async context(chatId) {
        let map = this.contexts.get(chatId) ?? null;
        const pending = this.sessions.get(chatId);
        if (map === null && pending !== undefined) {
            try {
                map = (await pending).agent.contextMap();
            } catch {
                map = null; // сеанс не открылся — ошибку покажет ответ
            }
        }
        return { map, busySince: this.startedAt.get(chatId) ?? null };
    }

    /**
     * @param {number} chatId
     * @param {import('../../lib/agent/base-agent.js').ContextMap} map
     */
    _context(chatId, map) {
        this.contexts.set(chatId, map);
        this.emit('chat:context', { chatId, map });
    }

    /**
     * Сообщения чата с их картинками (без данных)
     * @param {number} chatId
     */
    _withImages(chatId) {
        /** @type {Map<number, ImageRow[]>} */
        const byMessage = new Map();
        for (const img of this.store.listImages(chatId)) {
            if (img.message_id === null) continue;
            byMessage.set(img.message_id, [...(byMessage.get(img.message_id) ?? []), img]);
        }
        return this.store.listMessages(chatId).map((m) => ({ ...m, images: byMessage.get(m.id) ?? [] }));
    }

    // ---------- Список: проекты, папки, чаты ----------

    /** Всё для боковой панели: проекты, папки, чаты (и архивные), какие чаты сейчас отвечают */
    tree() {
        return {
            projects: this.store.listProjects(),
            folders: this.store.listFolders(),
            chats: this.store.listChats(),
            busy: [...this.active.keys()],
        };
    }

    /**
     * Новый чат: в общей области, в корне проекта или в папке. Свойства — копия свойств папки (или проекта)
     * @param {?number} [projectId]
     * @param {?number} [folderId]
     */
    createChat(projectId = null, folderId = null) {
        const parent = folderId !== null ? this.store.requireFolder(folderId)
            : projectId !== null ? this.store.requireProject(projectId) : null;
        const chat = this.store.createChat({ projectId, folderId, settings: { ...(parent?.settings ?? {}) } });
        this._changed();
        return chat;
    }

    // ---------- Автоматизация: запуски агентов из agents/ ----------

    /** Агенты для окна «Новый запуск» */
    agents() {
        return listAgents(this.agentsDir).map(({ name, title, description, version }) => ({ name, title, description, version }));
    }

    /**
     * Новый запуск агента: чат с agent и рабочим каталогом (root) в свойствах, первое сообщение — приветствие
     * агента с его кнопками. Свойства — как у нового чата вне проектов (модель, профиль — по умолчанию)
     * @param {unknown} name
     * @param {unknown} root полный путь к папке проекта
     */
    async createAgentChat(name, root) {
        const info = findAgent(this.agentsDir, String(name ?? ''));
        const dir = String(root ?? '').trim();
        if (dir === '' || !path.isAbsolute(dir)) throw new Error('Укажите полный путь к папке проекта');
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`Нет папки: ${dir}`);
        const chat = this.store.createChat({
            title: `${info.name}: ${path.basename(dir) || dir}`, settings: { root: dir }, agent: info.name,
        });
        try {
            const host = await this._host(chat.id);
            const text = host.greeting() || `**${info.title}**\n\n${info.description}\n\nПроект: \`${dir}\``;
            this.store.addMessage(chat.id, 'assistant', text, { actions: host.options() });
        } catch (err) {
            await this._dropSession(chat.id);
            this.store.deleteChat(chat.id);
            throw err;
        }
        this._changed();
        return this.store.requireChat(chat.id);
    }

    /**
     * Агент запуска: загрузить из agents/ с контекстом окна. Модель, профиль, промпты, выключенные инструменты,
     * профиль песочницы — из свойств чата; агент добавляет свои (промпт, toolsOff, root)
     * @param {number} chatId
     * @returns {Promise<AgentHost>}
     */
    _host(chatId) {
        let pending = this.hosts.get(chatId);
        if (pending === undefined) {
            pending = (async () => {
                const chat = this.store.requireChat(chatId);
                if (chat.agent === null) throw new Error('Это не запуск агента');
                const info = findAgent(this.agentsDir, chat.agent);
                const values = this.catalog.effective(chat.settings);
                const { config, client } = this._clientFor(values.model, values.reasoning, values.profile);
                const host = new AgentHost();
                /** @type {Omit<import('../../lib/agents/registry.js').AgentContext, 'info'>} */
                const ctx = Object.assign(host.context(), {
                    config, client, baseDir: this._baseDir, root: values.root,
                    /** @param {Omit<import('../../lib/app/session.js').SessionOptions, 'baseDir'>} opts */
                    createSession: (opts) => createSession(config, client, {
                        prompts: ownPrompts(values.prompts),
                        sandboxProfile: values.docker_profile,
                        ...opts,
                        root: opts.root ?? values.root,
                        toolsOff: [...new Set([...(values.tools_off ?? []), ...(opts.toolsOff ?? [])])],
                        baseDir: this._baseDir,
                        log: (kind, text) => this.sinks.get(chatId)?.log(kind, text),
                        onTool: (event) => this.sinks.get(chatId)?.tool(event),
                        onContext: (map) => this._context(chatId, map),
                    }),
                });
                host.attach(await loadAgent(info, ctx));
                return host;
            })();
            pending.catch(() => this.hosts.delete(chatId));
            this.hosts.set(chatId, pending);
        }
        return pending;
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
     * Перенести (свойства чата не меняются: они берутся от папки только при создании)
     * @param {number} chatId
     * @param {?number} projectId null — в общую область
     * @param {?number} [folderId]
     */
    moveChat(chatId, projectId, folderId = null) {
        this.store.moveChat(chatId, projectId, folderId);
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
        await this._dropSession(chatId);
        this.store.deleteChat(chatId);
        this._changed();
    }

    /** @param {unknown} [title] */
    createProject(title) {
        const project = this.store.createProject({ title: title ?? undefined });
        this._changed();
        return project;
    }

    /**
     * @param {number} projectId
     * @param {unknown} title
     */
    renameProject(projectId, title) {
        this.store.renameProject(projectId, title);
        this._changed();
    }

    /**
     * @param {number} projectId
     * @param {boolean} archived
     */
    archiveProject(projectId, archived) {
        this.store.archiveProject(projectId, archived);
        this._changed();
    }

    /**
     * @param {number} projectId
     * @param {boolean} collapsed
     */
    collapseProject(projectId, collapsed) {
        this.store.collapseProject(projectId, collapsed);
        this._changed();
    }

    /** Проект и его папки — удалить; чаты — в общую область @param {number} projectId */
    deleteProject(projectId) {
        this.store.deleteProject(projectId);
        this._changed();
    }

    /**
     * Новая папка в проекте — свойства копией свойств проекта
     * @param {number} projectId
     * @param {unknown} [title]
     */
    createFolder(projectId, title) {
        const project = this.store.requireProject(projectId);
        const folder = this.store.createFolder({ projectId, title: title ?? undefined, settings: { ...project.settings } });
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

    /** Папку — удалить, её чаты — в корень проекта @param {number} folderId */
    deleteFolder(folderId) {
        this.store.deleteFolder(folderId);
        this._changed();
    }

    // ---------- Свойства: промпт, инструменты, модель, профиль песочницы, рабочий каталог ----------

    /**
     * Свойства для страницы окна: действующие значения, какие заданы свои, значения по умолчанию, варианты
     * @param {'project'|'folder'|'chat'} kind
     * @param {number} id
     */
    settings(kind, id) {
        const row = this._row(kind, id);
        const { defaults, options } = this.catalog.info(row.settings.profile);
        const values = this.catalog.effective(row.settings);
        const wanted = typeof row.settings.profile === 'string' ? row.settings.profile : BASE_SLUG;
        return {
            kind, id, title: row.title, values, own: Object.keys(row.settings).filter((k) => k !== 'profile'),
            ownPrompts: Object.keys(row.settings.prompts ?? {}), defaults, options,
            profiles: this.catalog.profiles?.list() ?? [{ slug: BASE_SLUG, title: BASE_SLUG, readonly: true }],
            // профиль свойств удалён — работают значения базового, страница предупредит
            missingProfile: wanted !== values.profile ? wanted : null,
        };
    }

    /**
     * Применить профиль: свойства заменяются значениями профиля целиком (своё стирается). Дети не меняются —
     * новые получат профиль при создании. У чата — новый сеанс со следующего вопроса.
     * @param {'project'|'folder'|'chat'} kind
     * @param {number} id
     * @param {string} slug
     */
    async applyProfile(kind, id, slug) {
        this._row(kind, id);
        if (slug !== BASE_SLUG && !this.catalog.profiles?.has(slug)) throw new Error(`Нет профиля «${slug}»`);
        const settings = slug === BASE_SLUG ? {} : { profile: slug };
        if (kind === 'project') this.store.setProjectSettings(id, settings);
        else if (kind === 'folder') this.store.setFolderSettings(id, settings);
        else {
            this.store.setChatSettings(id, settings);
            if (this.active.has(id)) this.stale.add(id);
            else await this._dropSession(id);
        }
        this._changed();
        return this.settings(kind, id);
    }

    /**
     * Сохранить свойства. Дети (папки, чаты) не меняются — новое получат только новые. У чата — новый сеанс
     * агента со следующего вопроса (переписка сохраняется; идёт ответ — после него).
     * @param {'project'|'folder'|'chat'} kind
     * @param {number} id
     * @param {Record<string, any>} values
     */
    async saveSettings(kind, id, values) {
        const row = this._row(kind, id);
        const clean = this.catalog.clean({ ...values, profile: row.settings.profile }); // профиль — только «Применить»
        if (kind === 'project') this.store.setProjectSettings(id, clean);
        else if (kind === 'folder') this.store.setFolderSettings(id, clean);
        else {
            this.store.setChatSettings(id, clean);
            if (this.active.has(id)) this.stale.add(id);
            else await this._dropSession(id);
        }
        this._changed();
        return this.settings(kind, id);
    }

    /**
     * @param {'project'|'folder'|'chat'} kind
     * @param {number} id
     */
    _row(kind, id) {
        if (kind === 'project') return this.store.requireProject(id);
        if (kind === 'folder') return this.store.requireFolder(id);
        if (kind === 'chat') return this.store.requireChat(id);
        throw new Error(`Неизвестный вид: ${kind}`);
    }

    /**
     * Настройки и клиент модели (клиент — один на модель и уровень рассуждений)
     * @param {string} model
     * @param {?string} reasoning null — как у модели в llm.json
     * @param {?string} [profile] профиль свойств (модели — из его llm.json)
     */
    _clientFor(model, reasoning, profile = null) {
        const slug = this.catalog.profileOf(profile);
        const config = this._apply(this.catalog.config(slug), model);
        if (reasoning !== null) config.reasoning_effort = reasoning;
        const key = `${slug}|${model}|${reasoning ?? ''}`;
        let client = this._clients.get(key);
        if (client === undefined) {
            client = new Client(config);
            this._clients.set(key, client);
        }
        return { config, client };
    }

    /** Включена ли выгрузка истории после каждого ответа (gui_debug_export в config.json) */
    _debugExport() {
        try {
            return this._load().gui?.debug_export === true;
        } catch {
            return false;
        }
    }

    /**
     * Модель чата для записи в сообщение (настройки с ошибкой — null: ошибку покажет сам ответ)
     * @param {{settings: Record<string, any>}} chat
     */
    _modelOf(chat) {
        try {
            return this.catalog.effective(chat.settings).model;
        } catch {
            return null;
        }
    }

    /** Закрыть сеанс агента чата (песочницы); следующий вопрос создаст новый @param {number} chatId */
    async _dropSession(chatId) {
        this.stale.delete(chatId);
        this.contexts.delete(chatId);
        const session = this.sessions.get(chatId);
        this.sessions.delete(chatId);
        if (session !== undefined) {
            await session.then((s) => s.shutdown(), () => {});
        }
        // запуск агента: агент (его сеансы, ожидание ответа) — тоже заново
        const host = this.hosts.get(chatId);
        this.hosts.delete(chatId);
        if (host !== undefined) await host.then((h) => h.close(), () => {});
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
    send(chatId, text, images = []) {
        const question = String(text ?? '').trim();
        if (!question && images.length === 0) throw new Error('Пустое сообщение');
        if (this.active.has(chatId)) throw new Error('Ответ ещё генерируется');
        const chat = this.store.requireChat(chatId);
        if (images.length > IMAGE_MAX_COUNT) throw new Error(`Не больше ${IMAGE_MAX_COUNT} картинок к сообщению`);
        if (images.length > 0 && chat.agent !== null) throw new Error('Агенту картинки не передаются');
        if (images.length > 0 && this._codec === null) throw new Error('Картинки здесь не поддерживаются');
        // все картинки пересобираются до записи: одна битая — сообщение не уходит
        const clean = images.map((img) => /** @type {ImageCodec} */ (this._codec).normalize(img.data, img.name));

        // первый вопрос даёт название новому чату; написали в архивный — он возвращается в список
        if (chat.title === DEFAULT_CHAT_TITLE && this.store.countMessages(chatId) === 0) {
            this.store.renameChat(chatId, autoTitle(question || clean[0].name));
        }
        if (chat.archived) this.store.archiveChat(chatId, false);

        const userRow = this.store.addMessage(chatId, 'user', question);
        const userMessage = { ...userRow, images: clean.map((img) => this.store.addImage(chatId, userRow.id, img)) };
        const assistantMessage = this.store.addMessage(chatId, 'assistant', '', { status: 'streaming', model: this._modelOf(chat) });

        const controller = new AbortController();
        this.active.set(chatId, controller);

        const job = this.generate(chatId, question, userMessage.id, assistantMessage.id, controller, userMessage.images)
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
     * @param {ImageRow[]} [images] картинки вопроса — сначала распознаются, потом идут агенту
     */
    async generate(chatId, question, userId, messageId, controller, images = []) {
        const state = {
            content: '', reasoning: '', status: 'streaming', /** @type {?string} */ error: null,
            /** @type {Step[]} */ steps: [], /** @type {?Stats} */ stats: null,
            /** @type {ImageRow[]} картинки ответа (show_image) */ images: [],
            /** @type {import('./db.js').Action[]} кнопки под ответом (запуск агента) */ actions: [],
        };
        const agentName = this.store.getChat(chatId)?.agent ?? null;
        /** @type {?AgentHost} */
        let host = null;
        const started = performance.now();
        this.live.set(messageId, state);
        this.startedAt.set(chatId, Date.now());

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
            // show_image: проверка и пересборка (как у картинок от пользователя), картинка — к этому ответу
            image: (data, name, title) => {
                if (this._codec === null) throw new Error('Картинки здесь не поддерживаются');
                const clean = this._codec.normalize(data, name);
                const row = this.store.addImage(chatId, messageId, clean);
                this.store.updateImage(row.id, { description: title, status: 'done' });
                /** @type {ImageRow} */
                const image = { ...row, description: title, status: 'done' };
                state.images.push(image);
                this.emit('chat:attach', { chatId, messageId, image });
                return image;
            },
        });

        try {
            if (agentName !== null) {
                // запуск агента: ход агента пишет в этот ответ; кнопки — варианты его вопроса или его options()
                host = await this._host(chatId);
                // сообщение агента — отдельным абзацем; поток модели после него — тоже с нового абзаца
                let afterSay = false;
                state.actions = await host.turn(question, {
                    say: (text) => {
                        push((state.content !== '' ? '\n\n' : '') + text, '');
                        afterSay = true;
                    },
                    delta: (content, reasoning) => {
                        if (content !== '' && afterSay) {
                            content = '\n\n' + content;
                            afterSay = false;
                        }
                        push(content, reasoning);
                    },
                    log: (kind, text) => upsert({ id: `n${state.steps.length}`, kind: /** @type {any} */ (kind), text }),
                    signal: controller.signal,
                });
                state.status = controller.signal.aborted ? 'stopped' : 'done';
            } else {
                const session = await this.session(chatId, [userId, messageId]);
                const seen = await this._recognize(chatId, images, upsert, controller.signal);
                const pics = seen.length > 0 && this._modelSees(chatId) ? seen.map((img) => this._agentImage(img)) : [];
                const response = await session.agent.ask(withImages(question, seen), push, { signal: controller.signal, images: pics });
                state.status = controller.signal.aborted || response.finishReason === 'stopped' ? 'stopped' : 'done';
                state.stats = answerStats(response, session.agent, (performance.now() - started) / 1000);
            }
        } catch (err) {
            if (controller.signal.aborted) {
                state.status = 'stopped';
            } else {
                state.status = 'error';
                state.error = describeError(err);
            }
            // агент закончил с ошибкой или прерван — снова его кнопки
            if (host !== null && host.waiting === null) state.actions = host.options();
        } finally {
            this.sinks.delete(chatId);
        }

        flush();
        this.live.delete(messageId);
        this.startedAt.delete(chatId);
        // чат свободен до события: окно по chat:done сразу даёт отправить следующий вопрос
        this.active.delete(chatId);
        // свойства сменились во время ответа — следующий вопрос пойдёт в новый сеанс (песочницы закрываются в фоне)
        if (this.stale.has(chatId)) this._dropSession(chatId).catch(() => {});
        this.emit('chat:done', { chatId, messageId, status: state.status, error: state.error, stats: state.stats, actions: state.actions });
        this._changed(); // «отвечает» снят
        // отладка: gui_debug_export — история после каждого ответа
        if (this._debugExport()) {
            this.exportHistory(chatId).catch((err) => console.error('Экспорт истории:', err instanceof Error ? err.message : err));
        }
    }

    // ---------- Отладка: экспорт истории ----------

    /**
     * Записать в sessionsDir/<chatId>.json историю чата так, как её видит модель: следующий запрос целиком
     * (системный промпт, сводка, история с пометками сжатия, картинки — без base64, инструменты), оценка контекста,
     * архив сеанса, свойства чата, модель (без ключей), сообщения из БД с шагами. Сеанса ещё нет — он создаётся из БД.
     * @param {number} chatId
     * @returns {Promise<string>} путь к файлу
     */
    async exportHistory(chatId) {
        const chat = this.store.requireChat(chatId);
        const values = this.catalog.effective(chat.settings);
        const live = [...this.live.keys()];
        const session = await this.session(chatId, live);
        const { config } = this._clientFor(values.model, values.reasoning, values.profile);
        const pick = /** @type {const} */ (['llm', 'model', 'base_url', 'stream', 'reasoning_effort',
            'reasoning_budget_tokens', 'options', 'context_tokens', 'context_fill', 'timeout']);
        const dump = {
            exported_at: new Date().toISOString(),
            chat: {
                id: chat.id, title: chat.title, archived: chat.archived,
                project: chat.project_id === null ? null : { id: chat.project_id, title: this.store.getProject(chat.project_id)?.title ?? null },
                folder: chat.folder_id === null ? null : { id: chat.folder_id, title: this.store.getFolder(chat.folder_id)?.title ?? null },
                busy: this.active.has(chatId),
            },
            settings: { ...values, own: Object.keys(chat.settings) },
            model: Object.fromEntries(pick.filter((k) => config[k] !== undefined).map((k) => [k, config[k]])),
            root: session.root,
            agent: session.agent.debugDump(),
            db_messages: this.history(chatId).messages,
        };
        fs.mkdirSync(this.sessionsDir, { recursive: true });
        const file = path.join(this.sessionsDir, `${chatId}.json`);
        const tmp = file + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(dump, null, 2) + '\n');
        fs.renameSync(tmp, file);
        return file;
    }

    // ---------- Картинки ----------

    /**
     * Распознать картинки вопроса моделью из свойств (vision_model; null — модель чата). Каждая — шагом ответа
     * «Распознавание картинки»; описание сохраняется и рассылается окну (chat:image). Не вышло — в вопрос уйдёт
     * отметка «не распознана», ответ продолжается.
     * @param {number} chatId
     * @param {ImageRow[]} images
     * @param {(step: Step) => void} upsert
     * @param {AbortSignal} signal
     * @returns {Promise<ImageRow[]>}
     */
    async _recognize(chatId, images, upsert, signal) {
        if (images.length === 0) return [];
        const values = this.catalog.effective(this.store.requireChat(chatId).settings);
        const model = values.vision_model ?? values.model;
        const sees = this.catalog.info(values.profile).options.models.find((m) => m.name === model)?.vision ?? false;
        const prompt = values.prompts.vision;
        const out = [];
        let n = 0;
        for (const img of images) {
            const step = {
                id: `i${++n}`, kind: /** @type {const} */ ('tool'), name: 'describe_image', label: 'Распознавание картинки',
                brief: `"${img.name}"`, args: JSON.stringify({ image: img.id, model }), truncated: false,
            };
            upsert({ ...step, status: 'running', summary: '', result: '' });
            /** @type {ImageRow} */
            let row;
            if (!sees) {
                const why = `модель «${model}» не понимает картинки (vision в llm.json) — выберите модель распознавания в свойствах`;
                row = { ...img, description: why, status: 'skipped' };
            } else {
                try {
                    const { client } = this._clientFor(model, null, values.profile);
                    const text = await describeImage(client, this._dataUrl(img.id), img.name, { prompt, signal });
                    row = { ...img, description: text, status: 'done' };
                } catch (err) {
                    if (signal.aborted) throw err;
                    row = { ...img, description: describeError(err), status: 'error' };
                }
            }
            this.store.updateImage(img.id, { description: row.description, status: row.status });
            this.emit('chat:image', { chatId, image: row });
            const ok = row.status === 'done';
            upsert({
                ...step, status: ok ? 'ok' : 'error', summary: ok ? `${[...row.description].length} симв.` : row.description.split('\n')[0],
                result: [...row.description].slice(0, RESULT_PREVIEW).join(''), truncated: [...row.description].length > RESULT_PREVIEW,
            });
            out.push(row);
        }
        return out;
    }

    /** Понимает ли картинки модель чата (vision в llm.json) — тогда картинки идут ей вместе с описанием @param {number} chatId */
    _modelSees(chatId) {
        const values = this.catalog.effective(this.store.requireChat(chatId).settings);
        return this.catalog.info(values.profile).options.models.find((m) => m.name === values.model)?.vision ?? false;
    }

    /**
     * Картинка этого чата для read_image (чужая или несуществующая — null)
     * @param {number} chatId
     * @param {number} id
     */
    _storedImage(chatId, id) {
        const img = this.store.getImage(id);
        if (img === null || img.chat_id !== chatId) return null;
        return { ...img, url: this._dataUrl(id) };
    }

    /**
     * Картинка для агента: номер, PNG data:-URL, размер (для оценки токенов)
     * @param {ImageRow} img
     */
    _agentImage(img) {
        return { id: img.id, url: this._dataUrl(img.id), width: img.width, height: img.height };
    }

    /** @param {number} id */
    _dataUrl(id) {
        const data = this.store.imageData(id);
        if (data === null) throw new Error(`Нет картинки №${id}`);
        return 'data:image/png;base64,' + Buffer.from(data).toString('base64');
    }

    /**
     * PNG картинки для окна
     * @param {number} id
     */
    image(id) {
        const data = this.store.imageData(id);
        if (data === null) throw new Error(`Нет картинки №${id}`);
        return data;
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
                // свойства чата (своё поверх настроек по умолчанию): модель, промпт, инструменты, песочница, каталог
                const values = this.catalog.effective(this.store.requireChat(chatId).settings);
                const { config, client } = this._clientFor(values.model, values.reasoning, values.profile);
                const session = await createSession(config, client, {
                    root: values.root,
                    prompt: values.prompt,
                    prompts: ownPrompts(values.prompts),
                    images: { get: (id) => this._storedImage(chatId, id) },
                    imageSink: (data, name, title) => {
                        const sink = this.sinks.get(chatId);
                        if (sink === undefined) throw new Error('Ответ уже закончен');
                        return sink.image(data, name, title);
                    },
                    imagesVisible: this._modelSees(chatId),
                    toolsOff: values.tools_off,
                    sandboxProfile: values.docker_profile,
                    baseDir: this._baseDir,
                    log: (kind, text) => this.sinks.get(chatId)?.log(kind, text),
                    onTool: (event) => this.sinks.get(chatId)?.tool(event),
                    onContext: (map) => this._context(chatId, map),
                });
                session.agent.restoreHistory(restorable(this._withImages(chatId), exclude));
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
        const hosts = await Promise.allSettled([...this.hosts.values()]);
        await Promise.allSettled(hosts.map((h) => (h.status === 'fulfilled' ? h.value.close() : null)));
    }
}

/**
 * Переписка для агента: пары «вопрос → ответ» с непустым ответом (ошибочные и пустые — пропускаются).
 * @param {(MessageRow & {images?: ImageRow[]})[]} messages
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
            // картинки прошлых ходов — их текстовыми отметками (сами картинки уходят модели только в своём ходе)
            out.push({ role: 'user', content: withImages(m.content, m.images ?? []) }, { role: 'assistant', content: next.content });
            i++;
        }
    }
    return out;
}

/**
 * Настройки окна (gui_* из storage/config.json). config.json с ошибкой — значения по умолчанию: окно должно
 * открыться, а ошибку настроек покажет первый же ответ чата.
 * @param {() => {gui: {markdown_ms: number, maximized: boolean}}} [load]
 * @returns {{markdown_ms: number, maximized: boolean}}
 */
export function uiSettings(load = loadConfig) {
    try {
        const gui = load().gui;
        return { markdown_ms: gui.markdown_ms, maximized: gui.maximized };
    } catch {
        return {
            markdown_ms: /** @type {number} */ (SETTINGS.gui_markdown_ms.default),
            maximized: /** @type {boolean} */ (SETTINGS.gui_maximized.default),
        };
    }
}

/**
 * Для сеанса — только свои тексты частей промпта: встроенные агент берёт сам (так промпт без своих текстов
 * остаётся байт в байт прежним)
 * @param {Record<string, string>} prompts действующие (свои поверх встроенных)
 */
function ownPrompts(prompts) {
    return Object.fromEntries(Object.entries(prompts).filter(([k, text]) => DEFAULT_PROMPTS[k] !== text));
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
