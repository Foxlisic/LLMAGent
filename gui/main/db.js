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
];

export const DEFAULT_CHAT_TITLE = 'Новый чат';
export const DEFAULT_FOLDER_TITLE = 'Новая папка';
const TITLE_MAX = 200;

const DEFAULT_SETTINGS = {
  'llm.baseUrl': 'http://127.0.0.1:8081',
  'llm.model': '',            // пусто — взять первую модель из /v1/models
  'llm.temperature': 0.7,
  'llm.systemPrompt': '',
};

/**
 * @typedef {{id: number, chat_id: number, role: string, content: string, reasoning: string, status: string,
 *   error: ?string, model: ?string, created_at: number, steps: object[], stats: ?object}} MessageRow
 *   steps и stats в БД — JSON, наружу отдаются разобранными
 * @typedef {{id: number, title: string, folder_id: ?number, archived: boolean, created_at: number,
 *   updated_at: number}} ChatRow
 * @typedef {{id: number, title: string, archived: boolean, collapsed: boolean, created_at: number,
 *   updated_at: number}} FolderRow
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
      addChat:       db.prepare('INSERT INTO chats (title, folder_id, created_at, updated_at) VALUES (?, ?, ?, ?)'),
      renameChat:    db.prepare('UPDATE chats SET title = ? WHERE id = ?'),
      archiveChat:   db.prepare('UPDATE chats SET archived = ? WHERE id = ?'),
      moveChat:      db.prepare('UPDATE chats SET folder_id = ? WHERE id = ?'),
      deleteChat:    db.prepare('DELETE FROM chats WHERE id = ?'),
      getFolder:     db.prepare('SELECT * FROM folders WHERE id = ?'),
      listFolders:   db.prepare('SELECT * FROM folders ORDER BY created_at DESC, id DESC'),
      addFolder:     db.prepare('INSERT INTO folders (title, created_at, updated_at) VALUES (?, ?, ?)'),
      renameFolder:  db.prepare('UPDATE folders SET title = ?, updated_at = ? WHERE id = ?'),
      archiveFolder: db.prepare('UPDATE folders SET archived = ?, updated_at = ? WHERE id = ?'),
      collapseFolder: db.prepare('UPDATE folders SET collapsed = ? WHERE id = ?'),
      deleteFolder:  db.prepare('DELETE FROM folders WHERE id = ?'),
      countMessages: db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?'),
      touchChat:     db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?'),
      listMessages:  db.prepare('SELECT * FROM messages WHERE chat_id = ? ORDER BY id'),
      getMessage:    db.prepare('SELECT * FROM messages WHERE id = ?'),
      addMessage:    db.prepare(
        `INSERT INTO messages (chat_id, role, content, status, model, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ),
      updateMessage: db.prepare(
        'UPDATE messages SET content = ?, reasoning = ?, status = ?, error = ?, steps = ?, stats = ? WHERE id = ?'
      ),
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
   * @param {{title?: string, folderId?: ?number}} [opts]
   * @returns {ChatRow}
   */
  createChat({ title = DEFAULT_CHAT_TITLE, folderId = null } = {}) {
    if (folderId !== null) this.requireFolder(folderId);
    const now = Date.now();
    const { lastInsertRowid } = this.q.addChat.run(cleanTitle(title), folderId, now, now);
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
    // вернули из архива, а папка в архиве — чат в общую область, иначе его не видно
    if (!archived && chat.folder_id !== null && this.getFolder(chat.folder_id)?.archived) {
      this.q.moveChat.run(null, id);
    }
  }

  /**
   * В папку или в общую область (null)
   * @param {number} id
   * @param {?number} folderId
   */
  moveChat(id, folderId) {
    this.requireChat(id);
    if (folderId !== null) this.requireFolder(folderId);
    this.q.moveChat.run(folderId, id);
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

  // ---------- Папки ----------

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

  /** @param {unknown} [title] */
  createFolder(title = DEFAULT_FOLDER_TITLE) {
    const now = Date.now();
    const { lastInsertRowid } = this.q.addFolder.run(cleanTitle(title), now, now);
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
    this.requireFolder(id);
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

  /** Папку — удалить, её чаты — в общую область (ON DELETE SET NULL) @param {number} id */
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
   * @param {{status?: string, model?: ?string}} [opts]
   */
  addMessage(chatId, role, content, { status = 'done', model = null } = {}) {
    const now = Date.now();
    const { lastInsertRowid } = this.q.addMessage.run(chatId, role, content, status, model, now);
    this.q.touchChat.run(now, chatId);
    return this.getMessage(Number(lastInsertRowid));
  }

  /**
   * @param {number} id
   * @param {{content: string, reasoning: string, status: string, error?: ?string, steps?: object[], stats?: ?object}} fields
   */
  updateMessage(id, { content, reasoning, status, error = null, steps = [], stats = null }) {
    this.q.updateMessage.run(content, reasoning, status, error, JSON.stringify(steps),
      stats === null ? null : JSON.stringify(stats), id);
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
  return /** @type {MessageRow} */ ({ ...row, steps: parse(row.steps, []), stats: parse(row.stats, null) });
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
  return /** @type {ChatRow} */ ({ ...row, folder_id: row.folder_id ?? null, archived: Boolean(row.archived) });
}

/** @param {Record<string, any>} row */
function folderRow(row) {
  return /** @type {FolderRow} */ ({ ...row, archived: Boolean(row.archived), collapsed: Boolean(row.collapsed) });
}
