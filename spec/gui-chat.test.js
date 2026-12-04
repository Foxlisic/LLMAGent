// Чат окна (gui/main/chat.js) без Electron: настоящий Store (node:sqlite), имитация модели, подставной docker.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { loadConfig } from '../config.js';
import { ChatService, restorable } from '../gui/main/chat.js';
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
    assert.deepEqual(events.at(-1), ['chat:done', { chatId: 0, messageId: assistantMessage.id, status: 'done', error: null }]);
    const [body] = chatRequests(from);
    assert.match(body.messages[0].content, /^Ты полезный ассистент\.[\s\S]*У тебя есть инструменты/);
    assert.ok(body.tools.some((x) => x.function.name === 'read_file'));
    assert.deepEqual(body.messages.slice(1), [{ role: 'user', content: 'Привет' }]);
});

test('шаги агента — в «Размышления»: [tool] с итогом; текст после шага — с новой строки', async (t) => {
    const { chat, store, done } = setup(t);
    llm.push(call('c1', 'read_file', { path: 'hello.txt' }, 'Смотрю файл.'), answer('В файле приветствие.'));
    const { assistantMessage } = chat.send(0, 'что в hello.txt?');
    await done(assistantMessage.id);
    const row = store.getMessage(assistantMessage.id);
    assert.equal(row.content, 'Смотрю файл.\n\nВ файле приветствие.');
    assert.equal(row.reasoning, '[tool] read_file {"path":"hello.txt"} → 16 симв.\n');
    assert.equal(row.status, 'done');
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

test('песочница: [sandbox] в «Размышлениях»; при выходе песочницы сеанса останавливаются', async (t) => {
    const d = fakeDocker(t);
    const { chat, store, done } = setup(t, { sandboxDir: d.sandboxDir });
    llm.push(call('s1', 'sandbox_start', {}), answer('Песочница запущена.'));
    const { assistantMessage } = chat.send(0, 'запусти песочницу');
    await done(assistantMessage.id);
    const row = store.getMessage(assistantMessage.id);
    assert.match(row.reasoning, /\[sandbox\] Запускаю locai-sb-[a-f0-9]{6}/);
    assert.match(row.reasoning, /\[tool\] sandbox_start \{\} → \d+ симв\.\n$/);
    assert.equal(Object.keys(d.containers()).length, 1);
    await chat.shutdown();
    assert.deepEqual(d.containers(), {}, 'песочница сеанса остановлена при выходе');
});

test('restorable: только пары вопрос → непустой ответ, без исключённых и ошибочных', () => {
    const m = (id, role, content, status = 'done') => ({ id, chat_id: 0, role, content, reasoning: '', status, error: null, model: null, created_at: 0 });
    const rows = [
        m(1, 'user', 'a'), m(2, 'assistant', 'A'),
        m(3, 'user', 'b'), m(4, 'assistant', '', 'stopped'),
        m(5, 'user', 'c'), m(6, 'assistant', 'частично', 'interrupted'),
        m(7, 'user', 'd'), m(8, 'assistant', 'сбой', 'error'),
        m(9, 'user', 'e'), m(10, 'assistant', '', 'streaming'),
    ];
    assert.deepEqual(restorable(rows, [9, 10]).map((x) => x.content), ['a', 'A', 'c', 'частично']);
});
