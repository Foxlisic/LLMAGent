// Чат окна (gui/main/chat.js) без Electron: настоящий Store (node:sqlite), имитация модели, подставной docker.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../config.js';
import { ChatService, restorable, uiSettings } from '../gui/main/chat.js';
import { Store } from '../gui/main/db.js';
import { fakeDocker } from './helpers/fake-docker.js';
import { delta, startMockLlm } from './helpers/mock-llm.js';
import { tmpDir } from './helpers/tmp.js';

/** @type {Awaited<ReturnType<typeof startMockLlm>>} */
let llm;
before(async () => {
    llm = await startMockLlm({ models: ['mock'] });
});
after(() => llm.close());

const answer = (text) => ({ sse: [delta({ content: text }), delta({}, 'stop')] });
const call = (id, name, args, text = '') => ({
    sse: [...(text ? [delta({ content: text })] : []),
        delta({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')],
});
const chatRequests = (from) => llm.requests.slice(from).filter((r) => r.url === '/v1/chat/completions').map((r) => r.body);

/**
 * Окно без Electron: свой проект, своя БД, события в список; done(id) — дождаться конца ответа
 * @param {import('node:test').TestContext} t
 */
function setup(t, { db = null, sandboxDir = null } = {}) {
    const dir = fs.realpathSync(tmpDir(t, 'locai-gui-'));
    const root = path.join(dir, 'project');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'hello.txt'), 'привет из файла\n');
    const store = db ?? new Store(path.join(dir, 'chat.db'));
    t.after(() => {
        try {
            store.close();
        } catch {
            // уже закрыта
        }
    });
    const events = [];
    /** @type {Map<number, () => void>} */
    const waiters = new Map();
    const emit = (channel, payload) => {
        events.push([channel, payload]);
        if (channel === 'chat:done') waiters.get(payload.messageId)?.();
    };
    const settings = () => ({
        ...loadConfig({ env: {} }),
        base_url: llm.url, model: 'mock', proxy: null, api_key: null, stream: true, options: {}, headers: {},
        sandbox_dir: sandboxDir ?? path.join(dir, 'sandboxes'), memory_max_bytes: 0,
    });
    const chat = new ChatService(store, emit, { settings, root });
    const done = (id) => new Promise((resolve) => {
        if (events.some(([c, p]) => c === 'chat:done' && p.messageId === id)) resolve(undefined);
        else waiters.set(id, () => resolve(undefined));
    });
    return { dir, root, store, chat, events, done };
}

test('ответ потоком: события в окно, ответ в БД, тот же системный промпт и инструменты, что у консоли', async (t) => {
    const { chat, store, events, done } = setup(t);
    const from = llm.requests.length;
    llm.push({ sse: [delta({ reasoning_content: 'думаю' }), delta({ content: 'При' }), delta({ content: 'вет' }, 'stop')] });
    const { userMessage, assistantMessage } = chat.send(0, '  Привет  ');
    assert.equal(userMessage.content, 'Привет');
    assert.equal(assistantMessage.status, 'streaming');
    await done(assistantMessage.id);
    const row = store.getMessage(assistantMessage.id);
    assert.deepEqual([row.content, row.reasoning, row.status, row.error], ['Привет', 'думаю', 'done', null]);
    const deltas = events.filter(([c]) => c === 'chat:delta').map(([, p]) => [p.content, p.reasoning]);
    assert.deepEqual(deltas, [['', 'думаю'], ['При', ''], ['вет', '']]);
    const [, last] = events.findLast(([c]) => c === 'chat:done');
    assert.equal(events.at(-1)?.[0], 'chats:changed', 'после ответа список перечитывается («отвечает» снят)');
    assert.deepEqual({ ...last, stats: undefined },
        { chatId: 0, messageId: assistantMessage.id, status: 'done', error: null, stats: undefined });
    assert.equal(last.stats.finish, 'stop');
    assert.ok(last.stats.context_limit > 0 && last.stats.context_used > 0);
    assert.deepEqual(row.stats, last.stats, 'статистика сохранена в БД');
    assert.deepEqual(row.steps, []);
    assert.equal(store.getChat(0)?.title, 'Привет', 'новый чат назван по первому вопросу');
    const [body] = chatRequests(from);
    assert.match(body.messages[0].content, /^Ты полезный ассистент\.[\s\S]*У тебя есть инструменты/);
    assert.ok(body.tools.some((x) => x.function.name === 'read_file'));
    assert.deepEqual(body.messages.slice(1), [{ role: 'user', content: 'Привет' }]);
});

test('шаги агента — отдельно от «Размышлений»: краткая запись, start → done; текст после шага — с новой строки', async (t) => {
    const { chat, store, events, done } = setup(t);
    llm.push(call('c1', 'read_file', { path: 'hello.txt' }, 'Смотрю файл.'),
        call('c2', 'read_file', { path: 'nope.txt' }), answer('В файле приветствие.'));
    const { assistantMessage } = chat.send(0, 'что в hello.txt?');
    await done(assistantMessage.id);
    const row = store.getMessage(assistantMessage.id);
    assert.equal(row.content, 'Смотрю файл.\n\nВ файле приветствие.');
    assert.equal(row.reasoning, '', 'шаги в «Размышления» больше не пишутся');
    assert.equal(row.status, 'done');
    const ok = {
        id: 't1', kind: 'tool', name: 'read_file', label: 'Чтение файла', brief: '"hello.txt"', status: 'ok',
        summary: '16 симв.', args: '{"path":"hello.txt"}', result: 'привет из файла\n', truncated: false,
    };
    assert.equal(row.steps.length, 2);
    assert.deepEqual(row.steps[0], ok);
    assert.equal(row.steps[1].status, 'error');
    assert.equal(row.steps[1].brief, '"nope.txt"');
    assert.match(row.steps[1].summary, /^Ошибка:/);
    const steps = events.filter(([c]) => c === 'chat:step').map(([, p]) => [p.step.id, p.step.status]);
    assert.deepEqual(steps, [['t1', 'running'], ['t1', 'ok'], ['t2', 'running'], ['t2', 'error']]);
});

test('шаги: длинный результат — в карточке начало; одинаковые id вызовов от модели не сливаются', async (t) => {
    const { chat, store, root, done } = setup(t);
    fs.writeFileSync(path.join(root, 'big.txt'), 'я'.repeat(1500));
    llm.push({
        sse: [delta({ tool_calls: [
            { index: 0, id: 'x', type: 'function', function: { name: 'read_file', arguments: '{"path":"big.txt"}' } },
            { index: 1, id: 'x', type: 'function', function: { name: 'list_dir', arguments: '{}' } },
        ] }, 'tool_calls')],
    }, answer('готово'));
    const { assistantMessage } = chat.send(0, 'читай');
    await done(assistantMessage.id);
    const [big, dir] = store.getMessage(assistantMessage.id).steps;
    assert.equal(big.result, 'я'.repeat(1000));
    assert.equal(big.truncated, true);
    assert.equal(big.summary, '1500 симв.');
    assert.deepEqual([dir.id, dir.label, dir.brief, dir.status], ['t2', 'Содержимое директории', '"."', 'ok']);
});

test('БД v1 → v2: старые сообщения получают пустые steps и stats = null', (t) => {
    const dir = tmpDir(t, 'locai-gui-db-');
    const file = path.join(dir, 'old.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE chats (id INTEGER PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          role TEXT NOT NULL, content TEXT NOT NULL DEFAULT '', reasoning TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'done',
          error TEXT, model TEXT, created_at INTEGER NOT NULL);
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO chats VALUES (0, 'Новый чат', 1, 1);
        INSERT INTO messages (chat_id, role, content, created_at) VALUES (0, 'assistant', 'старый ответ', 1);
        PRAGMA user_version = 1;`);
    old.close();
    const store = new Store(file);
    t.after(() => store.close());
    const [m] = store.listMessages(0);
    assert.deepEqual([m.content, m.steps, m.stats], ['старый ответ', [], null]);
});

test('после перезапуска агент получает переписку из БД (пары с ответом; ошибочные — нет)', async (t) => {
    const first = setup(t);
    llm.push(answer('Меня зовут Агент.'));
    await first.done(first.chat.send(0, 'Как тебя зовут?').assistantMessage.id);
    llm.push({ status: 500, body: '{"error":{"message":"boom"}}' });
    const failed = first.chat.send(0, 'сломайся');
    await first.done(failed.assistantMessage.id);
    assert.equal(first.store.getMessage(failed.assistantMessage.id).status, 'error');

    // «перезапуск»: новый сервис над той же БД
    const second = setup(t, { db: first.store });
    const from = llm.requests.length;
    llm.push(answer('Помню.'));
    await second.done(second.chat.send(0, 'Что я спрашивал?').assistantMessage.id);
    const [body] = chatRequests(from);
    assert.deepEqual(body.messages.slice(1).map((m) => [m.role, m.content]), [
        ['user', 'Как тебя зовут?'], ['assistant', 'Меня зовут Агент.'], ['user', 'Что я спрашивал?'],
    ]);
});

test('стоп, ошибка сервера, занят, пустое сообщение', async (t) => {
    const { chat, store, done } = setup(t);
    assert.throws(() => chat.send(0, '   '), /Пустое сообщение/);

    llm.push({ hang: true });
    const hung = chat.send(0, 'долго');
    assert.throws(() => chat.send(0, 'ещё'), /Ответ ещё генерируется/);
    await new Promise((r) => setTimeout(r, 100));
    chat.stop(0);
    await done(hung.assistantMessage.id);
    assert.equal(store.getMessage(hung.assistantMessage.id).status, 'stopped');

    llm.push({ status: 500, body: '{"error":{"message":"boom"}}' });
    const bad = chat.send(0, 'ошибка');
    await done(bad.assistantMessage.id);
    const row = store.getMessage(bad.assistantMessage.id);
    assert.equal(row.status, 'error');
    assert.match(row.error ?? '', /500/);

    llm.push(answer('снова работаю'));
    const ok = chat.send(0, 'ещё раз');
    await done(ok.assistantMessage.id);
    assert.equal(store.getMessage(ok.assistantMessage.id).content, 'снова работаю');
});

test('следующий вопрос сразу после chat:done: «Стоп» останавливает именно его', async (t) => {
    const { chat, store, done } = setup(t);
    llm.push(answer('первый'), { hang: true });
    const first = chat.send(0, 'раз');
    await done(first.assistantMessage.id);
    const second = chat.send(0, 'два'); // в том же тике, что и chat:done первого
    await new Promise((r) => setTimeout(r, 100)); // .finally первого ответа уже отработал
    assert.throws(() => chat.send(0, 'три'), /Ответ ещё генерируется/, 'второй ответ всё ещё считается активным');
    chat.stop(0);
    await done(second.assistantMessage.id);
    assert.equal(store.getMessage(second.assistantMessage.id).status, 'stopped');
});

test('песочница: заметка [sandbox] в шагах; при выходе песочницы сеанса останавливаются', async (t) => {
    const d = fakeDocker(t);
    const { chat, store, done } = setup(t, { sandboxDir: d.sandboxDir });
    llm.push(call('s1', 'sandbox_start', {}), answer('Песочница запущена.'));
    const { assistantMessage } = chat.send(0, 'запусти песочницу');
    await done(assistantMessage.id);
    const row = store.getMessage(assistantMessage.id);
    const [tool, note] = row.steps; // заметка песочницы — по ходу вызова, карточка вызова — выше неё
    assert.deepEqual([note.id, note.kind], ['n1', 'sandbox']);
    assert.match(note.text, /^Запускаю locai-sb-[a-f0-9]{6}/);
    assert.deepEqual([tool.label, tool.brief, tool.status], ['Запуск песочницы', '', 'ok']);
    assert.equal(Object.keys(d.containers()).length, 1);
    await chat.shutdown();
    assert.deepEqual(d.containers(), {}, 'песочница сеанса остановлена при выходе');
});

test('чаты: создать, переименовать, архив, папки, перенос; удаление папки — чаты в общую область', (t) => {
    const { chat, store, events } = setup(t);
    const changed = () => events.filter(([c]) => c === 'chats:changed').length;
    const a = chat.createChat();
    const folder = chat.createFolder();
    assert.equal(folder.title, 'Новая папка');
    const b = chat.createChat(folder.id);
    assert.equal(changed(), 3);
    chat.renameChat(a.id, '  Мой\n чат ');
    assert.equal(store.getChat(a.id)?.title, 'Мой чат');
    assert.throws(() => chat.renameChat(a.id, '  '), /Пустое название/);
    assert.throws(() => chat.createChat(999), /Нет папки №999/);
    chat.renameFolder(folder.id, 'Работа');
    chat.moveChat(a.id, folder.id);
    assert.deepEqual(store.listChats().filter((c) => c.folder_id === folder.id).map((c) => c.id).sort(), [a.id, b.id].sort());
    chat.moveChat(b.id, null);
    assert.equal(store.getChat(b.id)?.folder_id, null);

    chat.archiveChat(a.id, true);
    chat.archiveFolder(folder.id, true);
    let tree = chat.tree();
    assert.deepEqual([tree.folders[0].title, tree.folders[0].archived], ['Работа', true]);
    chat.archiveChat(a.id, false); // папка в архиве — чат возвращается в общую область
    assert.deepEqual([store.getChat(a.id)?.archived, store.getChat(a.id)?.folder_id], [false, null]);

    chat.moveChat(a.id, folder.id);
    chat.collapseFolder(folder.id, true);
    assert.equal(store.getFolder(folder.id)?.collapsed, true);
    chat.deleteFolder(folder.id);
    tree = chat.tree();
    assert.deepEqual(tree.folders, []);
    assert.equal(store.getChat(a.id)?.folder_id, null, 'чат из удалённой папки — в общей области');
    assert.deepEqual(tree.busy, []);
});

test('чаты: разные чаты — свои сеансы и история; удаление чата останавливает ответ и стирает переписку', async (t) => {
    const { chat, store, done } = setup(t);
    const other = chat.createChat();
    llm.push(answer('ответ в нулевом'));
    await done(chat.send(0, 'первый чат').assistantMessage.id);
    const from = llm.requests.length;
    llm.push(answer('ответ во втором'));
    await done(chat.send(other.id, 'второй чат').assistantMessage.id);
    const [body] = chatRequests(from);
    assert.deepEqual(body.messages.slice(1).map((m) => m.content), ['второй чат'], 'переписка другого чата не видна');
    assert.equal(chat.history(other.id).messages.length, 2);

    // ответ в работе: history отдаёт текущее состояние; удаление ждёт остановки
    llm.push({ sse: [delta({ content: 'начал…' }), delta({ content: ' и не закончил' })], delay: 3000 });
    const hung = chat.send(other.id, 'долгий');
    await new Promise((r) => setTimeout(r, 150));
    const live = chat.history(other.id);
    assert.equal(live.busy, true);
    assert.equal(live.messages.at(-1)?.content, 'начал…');
    assert.deepEqual(chat.tree().busy, [other.id]);
    await chat.deleteChat(other.id);
    assert.equal(store.getChat(other.id), null);
    assert.equal(store.getMessage(hung.assistantMessage.id), null, 'переписка удалена');
    assert.throws(() => chat.history(other.id), /Нет чата/);
    assert.throws(() => chat.send(other.id, 'ещё'), /Нет чата/);
    assert.equal(chat.sessions.has(other.id), false);
});

test('чаты: написали в архивный — он возвращается; автоназвание только у нового пустого чата', async (t) => {
    const { chat, store, done } = setup(t);
    const c = chat.createChat();
    chat.archiveChat(c.id, true);
    llm.push(answer('ок'), answer('ок'));
    await done(chat.send(c.id, '\n\n  Как  настроить песочницу для PHP и Node, чтобы тесты шли быстрее, а образ был меньше?\nвторая строка').assistantMessage.id);
    const row = store.getChat(c.id);
    assert.equal(row?.archived, false);
    assert.equal(row?.title, 'Как настроить песочницу для PHP и Node, чтобы тесты шли быс…');
    chat.renameChat(c.id, 'Песочница');
    await done(chat.send(c.id, 'ещё вопрос').assistantMessage.id);
    assert.equal(store.getChat(c.id)?.title, 'Песочница');
});

test('uiSettings: gui_markdown_ms из config.json; config.json с ошибкой — по умолчанию', () => {
    assert.deepEqual(uiSettings(() => ({ gui: { markdown_ms: 100 } })), { markdown_ms: 100 });
    assert.deepEqual(uiSettings(() => { throw new Error('битый JSON'); }), { markdown_ms: 333 });
});

test('restorable: только пары вопрос → непустой ответ, без исключённых и ошибочных', () => {
    const m = (id, role, content, status = 'done') => ({ id, chat_id: 0, role, content, reasoning: '', status, error: null, model: null, created_at: 0, steps: [], stats: null });
    const rows = [
        m(1, 'user', 'a'), m(2, 'assistant', 'A'),
        m(3, 'user', 'b'), m(4, 'assistant', '', 'stopped'),
        m(5, 'user', 'c'), m(6, 'assistant', 'частично', 'interrupted'),
        m(7, 'user', 'd'), m(8, 'assistant', 'сбой', 'error'),
        m(9, 'user', 'e'), m(10, 'assistant', '', 'streaming'),
    ];
    assert.deepEqual(restorable(rows, [9, 10]).map((x) => x.content), ['a', 'A', 'c', 'частично']);
});
