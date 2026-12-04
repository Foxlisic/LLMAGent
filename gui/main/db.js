// @ts-check
// Хранилище окна на SQLite (встроенный модуль node:sqlite, без нативных зависимостей): чаты и сообщения.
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
];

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
    // Чат №0 — единственный, пока нет списка чатов
    this.db.prepare(
      'INSERT OR IGNORE INTO chats (id, title, created_at, updated_at) VALUES (0, ?, ?, ?)'
    ).run('Новый чат', now, now);

    const ins = this.db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      ins.run(key, JSON.stringify(value));
    }
  }

  prepare() {
    const db = this.db;
    this.q = {
      getChat:       db.prepare('SELECT * FROM chats WHERE id = ?'),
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

  /** @param {number} id */
  getChat(id) {
    return this.q.getChat.get(id);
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
   * @returns {MessageRow}
   */
  getMessage(id) {
    return decode(/** @type {Record<string, any>} */ (this.q.getMessage.get(id)));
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
