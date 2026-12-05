// @ts-check
// Хранилище окна на SQLite (встроенный модуль node:sqlite, без нативных зависимостей): папки, чаты, сообщения.
// Перенесено из StrataChat без изменений логики. Настройки llm.* в БД остались, но агент берёт модель и
// параметры из storage/ ask (llm.json, config.json) — как консоль.

import { DatabaseSync } from 'node:sqlite';

// Миграции по порядку. Индекс + 1 = номер версии схемы (PRAGMA user_version).
// Новые изменения схемы — только добавлением новых элементов в конец.
const MIGRATIONS = [
  // v1: чаты, сообщения, настройки
  `
  CREATE TABLE chats (
    id          INTEGER PRIMARY KEY,
    title       TEXT    NOT NULL,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );

  CREATE TABLE messages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id     INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    role        TEXT    NOT NULL CHECK (role IN ('system', 'user', 'assistant')),
    content     TEXT    NOT NULL DEFAULT '',
    reasoning   TEXT    NOT NULL DEFAULT '',
    -- done | streaming | stopped | error | interrupted
    status      TEXT    NOT NULL DEFAULT 'done',
    error       TEXT,
    model       TEXT,
    created_at  INTEGER NOT NULL
  );

  CREATE INDEX idx_messages_chat ON messages(chat_id, id);

  CREATE TABLE settings (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL      -- JSON
  );
  `,
  // v2: шаги агента (вызовы инструментов, песочница, контекст) и статистика ответа — JSON
  `
  ALTER TABLE messages ADD COLUMN steps TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE messages ADD COLUMN stats TEXT;
  `,
  // v3: несколько чатов — папки, архив. Удалили папку — её чаты в общую область (folder_id = NULL)
  `
  CREATE TABLE folders (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    title       TEXT    NOT NULL,
    archived    INTEGER NOT NULL DEFAULT 0,
    collapsed   INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );

  ALTER TABLE chats ADD COLUMN folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL;
  ALTER TABLE chats ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX idx_chats_folder ON chats(folder_id);
  `,
  // v4: проекты. Папки — только внутри проекта (один уровень), чат — в общей области, в корне проекта или в
  // папке. У проекта, папки и чата — свойства (settings, JSON: только отличия от настроек по умолчанию).
  // Прежние папки (v3, верхний уровень) становятся проектами, их чаты — в корне этих проектов.
  `
  CREATE TABLE projects (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    title       TEXT    NOT NULL,
    archived    INTEGER NOT NULL DEFAULT 0,
    collapsed   INTEGER NOT NULL DEFAULT 0,
    settings    TEXT    NOT NULL DEFAULT '{}',
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );
  INSERT INTO projects (id, title, archived, collapsed, created_at, updated_at)
    SELECT id, title, archived, collapsed, created_at, updated_at FROM folders;

  ALTER TABLE chats ADD COLUMN project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL;
  ALTER TABLE chats ADD COLUMN settings TEXT NOT NULL DEFAULT '{}';
  UPDATE chats SET project_id = folder_id, folder_id = NULL WHERE folder_id IS NOT NULL;
  DELETE FROM folders;
  ALTER TABLE folders ADD COLUMN project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE;
  ALTER TABLE folders ADD COLUMN settings TEXT NOT NULL DEFAULT '{}';
  CREATE INDEX idx_chats_project ON chats(project_id);
  CREATE INDEX idx_folders_project ON folders(project_id);
  `,
  // v5: картинки к сообщениям — уже пересобранные окном PNG (data), описание от модели (распознавание)
  `
  CREATE TABLE images (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id     INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    message_id  INTEGER REFERENCES messages(id) ON DELETE CASCADE,
    name        TEXT    NOT NULL,
    width       INTEGER NOT NULL,
    height      INTEGER NOT NULL,
    bytes       INTEGER NOT NULL,
    data        BLOB    NOT NULL,
    description TEXT    NOT NULL DEFAULT '',
    status      TEXT    NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'done', 'error', 'skipped')),
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX idx_images_message ON images(message_id);
  CREATE INDEX idx_images_chat ON images(chat_id);
  `,
  // v6: запуски агентов (Автоматизация) — чаты с agent (имя папки в agents/); кнопки под ответом — actions
  `
  ALTER TABLE chats ADD COLUMN agent TEXT;
  ALTER TABLE messages ADD COLUMN actions TEXT NOT NULL DEFAULT '[]';
  `,
];

export const DEFAULT_CHAT_TITLE = 'Новый чат';
export const DEFAULT_FOLDER_TITLE = 'Новая папка';
export const DEFAULT_PROJECT_TITLE = 'Новый проект';
const TITLE_MAX = 200;

const DEFAULT_SETTINGS = {
  'llm.baseUrl': 'http://127.0.0.1:8081',
  'llm.model': '',            // пусто — взять первую модель из /v1/models
  'llm.temperature': 0.7,
  'llm.systemPrompt': '',
};

/**
 * @typedef {{id: number, chat_id: number, role: string, content: string, reasoning: string, status: string,
 *   error: ?string, model: ?string, created_at: number, steps: object[], stats: ?object, actions: Action[]}} MessageRow
 *   steps, stats и actions в БД — JSON, наружу отдаются разобранными
 * @typedef {{label: string, text: string}} Action кнопка под ответом: щелчок — сообщение text в чат
 * @typedef {Record<string, any>} Settings свойства (только отличия от настроек по умолчанию), см. settings.js
 * @typedef {{id: number, title: string, project_id: ?number, folder_id: ?number, archived: boolean,
 *   settings: Settings, agent: ?string, created_at: number, updated_at: number}} ChatRow
 *   agent — запуск агента (Автоматизация): имя агента из agents/; null — обычный чат
 * @typedef {{id: number, title: string, archived: boolean, collapsed: boolean, settings: Settings,
 *   created_at: number, updated_at: number}} ProjectRow
 * @typedef {ProjectRow & {project_id: number}} FolderRow
 * @typedef {{id: number, chat_id: number, message_id: ?number, name: string, width: number, height: number,
 *   bytes: number, description: string, status: 'pending'|'done'|'error'|'skipped', created_at: number}} ImageRow
 */
export class Store {
  /** @param {string} file */
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.migrate();
    this.seed();
    this.prepare();
    this.recoverInterrupted();
  }

  migrate() {
    const current = Number(this.db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    this.fresh = current === 0;
    for (let v = current; v < MIGRATIONS.length; v++) {
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATIONS[v]);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
  }

  seed() {
    const now = Date.now();
    // Новая БД — с одним пустым чатом; удалённые чаты потом не возвращаются
    if (this.fresh) {
      this.db.prepare(
        'INSERT OR IGNORE INTO chats (id, title, created_at, updated_at) VALUES (0, ?, ?, ?)'
      ).run(DEFAULT_CHAT_TITLE, now, now);
    }

    const ins = this.db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      ins.run(key, JSON.stringify(value));
    }
  }

  prepare() {
    const db = this.db;
    this.q = {
      getChat:       db.prepare('SELECT * FROM chats WHERE id = ?'),
      listChats:     db.prepare('SELECT * FROM chats ORDER BY updated_at DESC, id DESC'),
      addChat:       db.prepare('INSERT INTO chats (title, project_id, folder_id, settings, agent, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
      renameChat:    db.prepare('UPDATE chats SET title = ? WHERE id = ?'),
      archiveChat:   db.prepare('UPDATE chats SET archived = ? WHERE id = ?'),
      moveChat:      db.prepare('UPDATE chats SET project_id = ?, folder_id = ? WHERE id = ?'),
      chatSettings:  db.prepare('UPDATE chats SET settings = ? WHERE id = ?'),
      deleteChat:    db.prepare('DELETE FROM chats WHERE id = ?'),
      getProject:    db.prepare('SELECT * FROM projects WHERE id = ?'),
      listProjects:  db.prepare('SELECT * FROM projects ORDER BY created_at DESC, id DESC'),
      addProject:    db.prepare('INSERT INTO projects (title, settings, created_at, updated_at) VALUES (?, ?, ?, ?)'),
      renameProject: db.prepare('UPDATE projects SET title = ?, updated_at = ? WHERE id = ?'),
      archiveProject: db.prepare('UPDATE projects SET archived = ?, updated_at = ? WHERE id = ?'),
      collapseProject: db.prepare('UPDATE projects SET collapsed = ? WHERE id = ?'),
      projectSettings: db.prepare('UPDATE projects SET settings = ?, updated_at = ? WHERE id = ?'),
      deleteProject: db.prepare('DELETE FROM projects WHERE id = ?'),
      getFolder:     db.prepare('SELECT * FROM folders WHERE id = ?'),
      listFolders:   db.prepare('SELECT * FROM folders ORDER BY created_at DESC, id DESC'),
      addFolder:     db.prepare('INSERT INTO folders (project_id, title, settings, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'),
      renameFolder:  db.prepare('UPDATE folders SET title = ?, updated_at = ? WHERE id = ?'),
      archiveFolder: db.prepare('UPDATE folders SET archived = ?, updated_at = ? WHERE id = ?'),
      collapseFolder: db.prepare('UPDATE folders SET collapsed = ? WHERE id = ?'),
      folderSettings: db.prepare('UPDATE folders SET settings = ?, updated_at = ? WHERE id = ?'),
      deleteFolder:  db.prepare('DELETE FROM folders WHERE id = ?'),
      addImage:      db.prepare('INSERT INTO images (chat_id, message_id, name, width, height, bytes, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
      listImages:    db.prepare('SELECT id, chat_id, message_id, name, width, height, bytes, description, status, created_at FROM images WHERE chat_id = ? ORDER BY id'),
      getImage:      db.prepare('SELECT id, chat_id, message_id, name, width, height, bytes, description, status, created_at FROM images WHERE id = ?'),
      imageData:     db.prepare('SELECT data FROM images WHERE id = ?'),
      updateImage:   db.prepare('UPDATE images SET description = ?, status = ? WHERE id = ?'),
      countMessages: db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?'),
      touchChat:     db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?'),
      listMessages:  db.prepare('SELECT * FROM messages WHERE chat_id = ? ORDER BY id'),
      getMessage:    db.prepare('SELECT * FROM messages WHERE id = ?'),
      addMessage:    db.prepare(
        `INSERT INTO messages (chat_id, role, content, status, model, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ),
      updateMessage: db.prepare(
        'UPDATE messages SET content = ?, reasoning = ?, status = ?, error = ?, steps = ?, stats = ?, actions = ? WHERE id = ?'
      ),
      messageActions: db.prepare('UPDATE messages SET actions = ? WHERE id = ?'),
      getSetting:    db.prepare('SELECT value FROM settings WHERE key = ?'),
      setSetting:    db.prepare(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      ),
    };
  }

  // Ответы, которые генерировались в момент закрытия/падения приложения
  recoverInterrupted() {
    this.db.prepare(
      "UPDATE messages SET status = 'interrupted' WHERE status = 'streaming'"
    ).run();
  }

  // ---------- Чаты ----------
  // Чат — в общей области (project_id NULL), в корне проекта или в папке проекта (folder_id → project_id папки).

  /**
   * @param {number} id
   * @returns {?ChatRow}
   */
  getChat(id) {
    const row = this.q.getChat.get(id);
    return row ? chatRow(row) : null;
  }

  /**
   * Все чаты (и архивные) — новые сверху (по последнему сообщению)
   * @returns {ChatRow[]}
   */
  listChats() {
    return this.q.listChats.all().map(chatRow);
  }

  /**
   * @param {{title?: string, projectId?: ?number, folderId?: ?number, settings?: Settings, agent?: ?string}} [opts]
   *   agent — запуск агента: всегда вне проектов
   * @returns {ChatRow}
   */
  createChat({ title = DEFAULT_CHAT_TITLE, projectId = null, folderId = null, settings = {}, agent = null } = {}) {
    const place = agent === null ? this.place(projectId, folderId) : { projectId: null, folderId: null };
    const now = Date.now();
    const { lastInsertRowid } = this.q.addChat.run(cleanTitle(title), place.projectId, place.folderId,
      JSON.stringify(settings), agent, now, now);
    return /** @type {ChatRow} */ (this.getChat(Number(lastInsertRowid)));
  }

  /**
   * @param {number} id
   * @param {unknown} title
   */
  renameChat(id, title) {
    this.requireChat(id);
    this.q.renameChat.run(cleanTitle(title), id);
  }

  /**
   * @param {number} id
   * @param {boolean} archived
   */
  archiveChat(id, archived) {
    const chat = this.requireChat(id);
    this.q.archiveChat.run(archived ? 1 : 0, id);
    if (archived) return;
    // вернули из архива, а проект или папка в архиве — чат туда, где его видно
    if (chat.project_id !== null && this.getProject(chat.project_id)?.archived) {
      this.q.moveChat.run(null, null, id);
    } else if (chat.folder_id !== null && this.getFolder(chat.folder_id)?.archived) {
      this.q.moveChat.run(chat.project_id, null, id);
    }
  }

  /**
   * Перенести: в общую область (оба null), в корень проекта или в папку (проект берётся у папки)
   * @param {number} id
   * @param {?number} projectId
   * @param {?number} [folderId]
   */
  moveChat(id, projectId, folderId = null) {
    if (this.requireChat(id).agent !== null) throw new Error('Запуск агента живёт в «Автоматизации» — не переносится');
    const place = this.place(projectId, folderId);
    this.q.moveChat.run(place.projectId, place.folderId, id);
  }

  /**
   * @param {number} id
   * @param {Settings} settings
   */
  setChatSettings(id, settings) {
    this.requireChat(id);
    this.q.chatSettings.run(JSON.stringify(settings), id);
  }

  /** Чат и его сообщения @param {number} id */
  deleteChat(id) {
    this.requireChat(id);
    this.q.deleteChat.run(id);
  }

  /** @param {number} id */
  countMessages(id) {
    return Number(this.q.countMessages.get(id)?.n ?? 0);
  }

  /**
   * Куда положить чат: папка задаёт проект; проект без папки — корень проекта
   * @param {?number} projectId
   * @param {?number} folderId
   */
  place(projectId, folderId) {
    if (folderId !== null && folderId !== undefined) {
      return { projectId: this.requireFolder(folderId).project_id, folderId };
    }
    if (projectId !== null && projectId !== undefined) {
      this.requireProject(projectId);
      return { projectId, folderId: null };
    }
    return { projectId: null, folderId: null };
  }

  // ---------- Проекты ----------

  /**
   * @param {number} id
   * @returns {?ProjectRow}
   */
  getProject(id) {
    const row = this.q.getProject.get(id);
    return row ? groupRow(row) : null;
  }

  /**
   * Новые сверху
   * @returns {ProjectRow[]}
   */
  listProjects() {
    return this.q.listProjects.all().map(groupRow);
  }

  /** @param {{title?: unknown, settings?: Settings}} [opts] */
  createProject({ title = DEFAULT_PROJECT_TITLE, settings = {} } = {}) {
    const now = Date.now();
    const { lastInsertRowid } = this.q.addProject.run(cleanTitle(title), JSON.stringify(settings), now, now);
    return /** @type {ProjectRow} */ (this.getProject(Number(lastInsertRowid)));
  }

  /**
   * @param {number} id
   * @param {unknown} title
   */
  renameProject(id, title) {
    this.requireProject(id);
    this.q.renameProject.run(cleanTitle(title), Date.now(), id);
  }

  /**
   * Проект в архив — со всем содержимым (папки и чаты не меняются: вернули проект — вернулись и они)
   * @param {number} id
   * @param {boolean} archived
   */
  archiveProject(id, archived) {
    this.requireProject(id);
    this.q.archiveProject.run(archived ? 1 : 0, Date.now(), id);
  }

  /**
   * @param {number} id
   * @param {boolean} collapsed
   */
  collapseProject(id, collapsed) {
    this.requireProject(id);
    this.q.collapseProject.run(collapsed ? 1 : 0, id);
  }

  /**
   * @param {number} id
   * @param {Settings} settings
   */
  setProjectSettings(id, settings) {
    this.requireProject(id);
    this.q.projectSettings.run(JSON.stringify(settings), Date.now(), id);
  }

  /** Проект и его папки — удалить; чаты — в общую область (ON DELETE CASCADE / SET NULL) @param {number} id */
  deleteProject(id) {
    this.requireProject(id);
    this.q.deleteProject.run(id);
  }

  // ---------- Папки (один уровень, только внутри проекта) ----------

  /**
   * @param {number} id
   * @returns {?FolderRow}
   */
  getFolder(id) {
    const row = this.q.getFolder.get(id);
    return row ? folderRow(row) : null;
  }

  /**
   * Новые сверху
   * @returns {FolderRow[]}
   */
  listFolders() {
    return this.q.listFolders.all().map(folderRow);
  }

  /** @param {{projectId: number, title?: unknown, settings?: Settings}} opts */
  createFolder({ projectId, title = DEFAULT_FOLDER_TITLE, settings = {} }) {
    this.requireProject(projectId);
    const now = Date.now();
    const { lastInsertRowid } = this.q.addFolder.run(projectId, cleanTitle(title), JSON.stringify(settings), now, now);
    return /** @type {FolderRow} */ (this.getFolder(Number(lastInsertRowid)));
  }

  /**
   * @param {number} id
   * @param {unknown} title
   */
  renameFolder(id, title) {
    this.requireFolder(id);
    this.q.renameFolder.run(cleanTitle(title), Date.now(), id);
  }

  /**
   * Папка в архив — вместе с чатами (чаты не меняются: вернули папку — вернулись и они)
   * @param {number} id
   * @param {boolean} archived
   */
  archiveFolder(id, archived) {
    const folder = this.requireFolder(id);
    if (!archived && this.getProject(folder.project_id)?.archived) {
      throw new Error('Проект папки в архиве — сначала верните проект');
    }
    this.q.archiveFolder.run(archived ? 1 : 0, Date.now(), id);
  }

  /**
   * @param {number} id
   * @param {boolean} collapsed
   */
  collapseFolder(id, collapsed) {
    this.requireFolder(id);
    this.q.collapseFolder.run(collapsed ? 1 : 0, id);
  }

  /**
   * @param {number} id
   * @param {Settings} settings
   */
  setFolderSettings(id, settings) {
    this.requireFolder(id);
    this.q.folderSettings.run(JSON.stringify(settings), Date.now(), id);
  }

  /** Папку — удалить, её чаты — в корень того же проекта (folder_id = NULL) @param {number} id */
  deleteFolder(id) {
    this.requireFolder(id);
    this.q.deleteFolder.run(id);
  }

  /** @param {number} id */
  requireChat(id) {
    const chat = this.getChat(id);
    if (chat === null) throw new Error(`Нет чата №${id}`);
    return chat;
  }

  /** @param {number} id */
  requireFolder(id) {
    const folder = this.getFolder(id);
    if (folder === null) throw new Error(`Нет папки №${id}`);
    return folder;
  }

  /** @param {number} id */
  requireProject(id) {
    const project = this.getProject(id);
    if (project === null) throw new Error(`Нет проекта №${id}`);
    return project;
  }

  // ---------- Картинки ----------

  /**
   * @param {number} chatId
   * @param {number} messageId
   * @param {{name: string, width: number, height: number, data: Uint8Array}} image PNG, уже пересобранный
   * @returns {ImageRow}
   */
  addImage(chatId, messageId, { name, width, height, data }) {
    const { lastInsertRowid } = this.q.addImage.run(chatId, messageId, name, width, height, data.byteLength, data, Date.now());
    return /** @type {ImageRow} */ (this.getImage(Number(lastInsertRowid)));
  }

  /**
   * Картинки чата без самих данных
   * @param {number} chatId
   * @returns {ImageRow[]}
   */
  listImages(chatId) {
    return /** @type {ImageRow[]} */ (/** @type {unknown} */ (this.q.listImages.all(chatId)));
  }

  /**
   * @param {number} id
   * @returns {?ImageRow}
   */
  getImage(id) {
    return /** @type {?ImageRow} */ (/** @type {unknown} */ (this.q.getImage.get(id) ?? null));
  }

  /**
   * PNG картинки
   * @param {number} id
   * @returns {?Uint8Array}
   */
  imageData(id) {
    const row = this.q.imageData.get(id);
    return row ? /** @type {Uint8Array} */ (row.data) : null;
  }

  /**
   * @param {number} id
   * @param {{description: string, status: 'pending'|'done'|'error'|'skipped'}} fields
   */
  updateImage(id, { description, status }) {
    this.q.updateImage.run(description, status, id);
  }

  // ---------- Сообщения ----------

  /**
   * @param {number} chatId
   * @returns {MessageRow[]}
   */
  listMessages(chatId) {
    return this.q.listMessages.all(chatId).map(decode);
  }

  /**
   * @param {number} id
   * @returns {MessageRow} (нет такого — null: удалён вместе с чатом)
   */
  getMessage(id) {
    const row = this.q.getMessage.get(id);
    return /** @type {MessageRow} */ (row ? decode(row) : null);
  }

  /**
   * @param {number} chatId
   * @param {string} role
   * @param {string} content
   * @param {{status?: string, model?: ?string, actions?: Action[]}} [opts]
   */
  addMessage(chatId, role, content, { status = 'done', model = null, actions = [] } = {}) {
    const now = Date.now();
    const { lastInsertRowid } = this.q.addMessage.run(chatId, role, content, status, model, now);
    this.q.touchChat.run(now, chatId);
    const id = Number(lastInsertRowid);
    if (actions.length > 0) this.q.messageActions.run(JSON.stringify(actions), id);
    return this.getMessage(id);
  }

  /**
   * @param {number} id
   * @param {{content: string, reasoning: string, status: string, error?: ?string, steps?: object[], stats?: ?object,
   *   actions?: Action[]}} fields
   */
  updateMessage(id, { content, reasoning, status, error = null, steps = [], stats = null, actions = [] }) {
    this.q.updateMessage.run(content, reasoning, status, error, JSON.stringify(steps),
      stats === null ? null : JSON.stringify(stats), JSON.stringify(actions), id);
  }

  // ---------- Настройки ----------

  /** @param {string} key */
  getSetting(key) {
    const row = this.q.getSetting.get(key);
    return row ? JSON.parse(String(row.value)) : DEFAULT_SETTINGS[/** @type {keyof DEFAULT_SETTINGS} */ (key)];
  }

  /**
   * @param {string} key
   * @param {unknown} value
   */
  setSetting(key, value) {
    this.q.setSetting.run(key, JSON.stringify(value));
  }

  close() {
    this.db.close();
  }
}

/**
 * Строка БД → сообщение: steps/stats из JSON (битый JSON — пусто, окно не падает)
 * @param {Record<string, any>} row
 * @returns {MessageRow}
 */
function decode(row) {
  return /** @type {MessageRow} */ ({
    ...row, steps: parse(row.steps, []), stats: parse(row.stats, null), actions: parse(row.actions, []),
  });
}

/**
 * @param {unknown} text
 * @param {any} fallback
 */
function parse(text, fallback) {
  if (typeof text !== 'string') return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/**
 * Название: одной строкой, без пробелов по краям, до 200 символов; пустое — ошибка
 * @param {unknown} title
 */
export function cleanTitle(title) {
  const s = String(title ?? '').replace(/\s+/g, ' ').trim();
  if (s === '') throw new Error('Пустое название');
  const chars = [...s];
  return chars.length > TITLE_MAX ? chars.slice(0, TITLE_MAX - 1).join('') + '…' : s;
}

/** @param {Record<string, any>} row */
function chatRow(row) {
  return /** @type {ChatRow} */ ({
    ...row, project_id: row.project_id ?? null, folder_id: row.folder_id ?? null, archived: Boolean(row.archived),
    settings: parse(row.settings, {}), agent: row.agent ?? null,
  });
}

/** @param {Record<string, any>} row */
function groupRow(row) {
  return /** @type {ProjectRow} */ ({
    ...row, archived: Boolean(row.archived), collapsed: Boolean(row.collapsed), settings: parse(row.settings, {}),
  });
}

/** @param {Record<string, any>} row */
function folderRow(row) {
  return /** @type {FolderRow} */ (groupRow(row));
}
