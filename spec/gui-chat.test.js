// Чат окна (gui/main/chat.js) без Electron: настоящий Store (node:sqlite), имитация модели, подставной docker.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ROOT, loadConfig } from '../config.js';
import { ChatService, restorable, uiSettings } from '../gui/main/chat.js';
import { Store } from '../gui/main/db.js';
import { fakeDocker } from './helpers/fake-docker.js';
import { completion, delta, startMockLlm } from './helpers/mock-llm.js';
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
function setup(t, { db = null, sandboxDir = null, gui = {}, profiles = undefined } = {}) {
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
    const load = () => {
        const cfg = loadConfig({ env: {} });
        return { ...cfg, sandbox_dir: sandboxDir ?? path.join(dir, 'sandboxes'), memory_max_bytes: 0, gui: { ...cfg.gui, ...gui } };
    };
    /** модель из свойств чата — в llm (имя), запросы — в имитацию */
    const apply = (config, name) => ({
        ...config, llm: name,
        base_url: llm.url, model: 'mock', proxy: null, api_key: null, stream: true, options: {}, headers: {},
    });
    // картинки: «пересборка» без Electron — PNG как есть, размер 2×1
    const codec = {
        normalize(data, name) {
            if (data[0] !== 0x89) throw new Error(`«${name}»: можно только PNG или JPEG`);
            return { name, width: 2, height: 1, data };
        },
    };
    const chat = new ChatService(store, emit, { load, apply, root, codec, sessionsDir: path.join(dir, 'sessions'), profiles });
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
        { chatId: 0, messageId: assistantMessage.id, status: 'done', error: null, stats: undefined, actions: [] });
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

test('проекты, папки, чаты: создать, переименовать, архив, перенос; удаление папки и проекта', (t) => {
    const { chat, store, events } = setup(t);
    const changed = () => events.filter(([c]) => c === 'chats:changed').length;
    const a = chat.createChat();
    const project = chat.createProject();
    assert.equal(project.title, 'Новый проект');
    const folder = chat.createFolder(project.id);
    assert.deepEqual([folder.title, folder.project_id], ['Новая папка', project.id]);
    const b = chat.createChat(null, folder.id);
    assert.deepEqual([b.project_id, b.folder_id], [project.id, folder.id], 'проект берётся у папки');
    const c = chat.createChat(project.id);
    assert.deepEqual([c.project_id, c.folder_id], [project.id, null], 'чат в проекте без папки');
    assert.equal(changed(), 5);
    chat.renameChat(a.id, '  Мой\n чат ');
    assert.equal(store.getChat(a.id)?.title, 'Мой чат');
    assert.throws(() => chat.renameChat(a.id, '  '), /Пустое название/);
    assert.throws(() => chat.createChat(null, 999), /Нет папки №999/);
    assert.throws(() => chat.createFolder(999), /Нет проекта №999/);
    chat.renameProject(project.id, 'LocAI');
    chat.renameFolder(folder.id, 'GUI');
    chat.moveChat(a.id, null, folder.id);
    assert.deepEqual([store.getChat(a.id)?.project_id, store.getChat(a.id)?.folder_id], [project.id, folder.id]);
    chat.moveChat(a.id, project.id);
    assert.deepEqual([store.getChat(a.id)?.project_id, store.getChat(a.id)?.folder_id], [project.id, null]);
    chat.moveChat(b.id, null);
    assert.deepEqual([store.getChat(b.id)?.project_id, store.getChat(b.id)?.folder_id], [null, null]);

    // архив: папка; вернули чат, а папка в архиве — в корень проекта; проект в архиве — в общую область
    chat.moveChat(b.id, null, folder.id);
    chat.archiveChat(b.id, true);
    chat.archiveFolder(folder.id, true);
    chat.archiveChat(b.id, false);
    assert.deepEqual([store.getChat(b.id)?.project_id, store.getChat(b.id)?.folder_id], [project.id, null]);
    chat.archiveChat(c.id, true);
    chat.archiveProject(project.id, true);
    assert.throws(() => chat.archiveFolder(folder.id, false), /сначала верните проект/);
    chat.archiveChat(c.id, false);
    assert.deepEqual([store.getChat(c.id)?.project_id, store.getChat(c.id)?.archived], [null, false]);
    chat.archiveProject(project.id, false);
    chat.archiveFolder(folder.id, false);

    chat.collapseProject(project.id, true);
    chat.collapseFolder(folder.id, true);
    assert.deepEqual([store.getProject(project.id)?.collapsed, store.getFolder(folder.id)?.collapsed], [true, true]);

    // удалили папку — чаты в корень проекта; удалили проект — папки с ним, чаты в общую область
    chat.moveChat(b.id, null, folder.id);
    chat.deleteFolder(folder.id);
    assert.deepEqual([store.getChat(b.id)?.project_id, store.getChat(b.id)?.folder_id], [project.id, null]);
    const f2 = chat.createFolder(project.id);
    chat.moveChat(b.id, null, f2.id);
    chat.deleteProject(project.id);
    const tree = chat.tree();
    assert.deepEqual([tree.projects, tree.folders], [[], []]);
    assert.deepEqual([store.getChat(b.id)?.project_id, store.getChat(b.id)?.folder_id], [null, null]);
    assert.equal(store.getChat(a.id)?.project_id, null);
    assert.deepEqual(tree.busy, []);
});

test('свойства: наследование при создании (проект → папка → чат), изменения родителя детей не меняют', async (t) => {
    const { chat, store, root } = setup(t);
    const project = chat.createProject();
    let s = chat.settings('project', project.id);
    assert.equal(s.values.prompt, 'Ты полезный ассистент. Отвечай на русском, по делу.');
    assert.deepEqual([s.values.tools_off, s.values.root, s.own], [[], root, []]);
    assert.ok(s.options.models.length > 0 && s.options.tools.some((x) => x.name === 'read_file' && x.label === 'Чтение файла'));
    assert.equal(s.values.model, s.defaults.model);

    const other = fs.mkdtempSync(path.join(path.dirname(root), 'other-'));
    s = await chat.saveSettings('project', project.id,
        { ...s.values, prompt: 'Ты ревьюер.', tools_off: ['list_dir', 'search'], root: other });
    assert.deepEqual(s.own.sort(), ['prompt', 'root', 'tools_off']);
    assert.deepEqual(store.getProject(project.id)?.settings, { prompt: 'Ты ревьюер.', tools_off: ['list_dir', 'search'], root: other });

    const folder = chat.createFolder(project.id);
    assert.deepEqual(store.getFolder(folder.id)?.settings, store.getProject(project.id)?.settings, 'папка — копия проекта');
    await chat.saveSettings('folder', folder.id, { ...chat.settings('folder', folder.id).values, prompt: 'Ты тестировщик.' });
    const inFolder = chat.createChat(null, folder.id);
    const inProject = chat.createChat(project.id);
    assert.equal(chat.settings('chat', inFolder.id).values.prompt, 'Ты тестировщик.', 'чат в папке — от папки');
    assert.equal(chat.settings('chat', inProject.id).values.prompt, 'Ты ревьюер.', 'чат в корне проекта — от проекта');
    assert.deepEqual(chat.settings('chat', chat.createChat().id).own, [], 'чат вне проектов — по умолчанию');

    // изменили проект — уже созданные папка и чаты прежние
    await chat.saveSettings('project', project.id, { ...chat.settings('project', project.id).values, prompt: 'Новый промпт.' });
    assert.equal(chat.settings('folder', folder.id).values.prompt, 'Ты тестировщик.');
    assert.equal(chat.settings('chat', inProject.id).values.prompt, 'Ты ревьюер.');
    // вернули значения по умолчанию — свои стираются
    const d = chat.settings('project', project.id).defaults;
    assert.deepEqual((await chat.saveSettings('project', project.id, { ...d, prompt: '' })).own, []);

    // проверки
    const v = chat.settings('chat', inProject.id).values;
    await assert.rejects(chat.saveSettings('chat', inProject.id, { ...v, model: 'nope' }), /Нет модели «nope»/);
    await assert.rejects(chat.saveSettings('chat', inProject.id, { ...v, tools_off: ['nope'] }), /Нет инструментов: nope/);
    await assert.rejects(chat.saveSettings('chat', inProject.id, { ...v, root: 'rel/dir' }), /полный путь/);
    await assert.rejects(chat.saveSettings('chat', inProject.id, { ...v, root: path.join(other, 'nope') }), /не найден/);
    await assert.rejects(chat.saveSettings('chat', inProject.id, { ...v, docker_profile: 'nope' }), /Нет профиля «nope»/);
    await assert.rejects(chat.saveSettings('chat', inProject.id, { ...v, reasoning: 'max' }), /«max» неизвестен/);
    await assert.rejects(chat.saveSettings('chat', inProject.id, { ...v, prompts: { nope: 'x' } }), /Нет части промпта «nope»/);
    assert.deepEqual(v.prompts, s.defaults.prompts, 'по умолчанию — встроенные тексты всех частей');
    assert.deepEqual(s.options.prompts.map((x) => x.key),
        ['memory_header', 'memory_footer', 'tools', 'context', 'archive', 'docs', 'memory', 'sandbox', 'pandoc', 'images', 'show_image', 'summarize', 'vision']);
    const r = await chat.saveSettings('chat', inProject.id, { ...v, reasoning: 'none' });
    assert.deepEqual([r.values.reasoning, r.own.includes('reasoning')], ['none', true]);
    assert.equal((await chat.saveSettings('chat', inProject.id, { ...r.values, reasoning: null })).values.reasoning, null, 'null — как у модели');
    assert.ok(s.options.reasoning.includes('xhigh') && s.options.models.some((m) => m.name === 'strata' && m.reasoning === 'high'));
    assert.throws(() => chat.settings('chat', 999), /Нет чата №999/);
});

test('свойства чата в сеансе: промпт, выключенные инструменты, каталог, модель; смена — новый сеанс', async (t) => {
    const { chat, store, done, root } = setup(t);
    const other = fs.mkdtempSync(path.join(path.dirname(root), 'work-'));
    fs.writeFileSync(path.join(other, 'only-here.txt'), 'x');
    const c = chat.createChat();
    const v = chat.settings('chat', c.id).values;
    const model = chat.settings('chat', c.id).options.models.at(-1).name;
    await chat.saveSettings('chat', c.id, {
        ...v, prompt: 'Ты краток.', tools_off: ['search'], root: other, model, reasoning: 'low',
        prompts: { ...v.prompts, tools: 'Свои правила инструментов.', archive: '  ' },
    });
    assert.deepEqual(chat.settings('chat', c.id).ownPrompts, ['tools'], 'пустое и равное встроенному — не своё');

    const from = llm.requests.length;
    llm.push(call('c1', 'list_dir', {}), answer('ok'));
    const { assistantMessage } = chat.send(c.id, 'что тут?');
    await done(assistantMessage.id);
    const [first] = chatRequests(from);
    assert.match(first.messages[0].content, /^Ты краток\./);
    assert.equal(first.reasoning_effort, 'low', 'уровень рассуждений из свойств');
    assert.match(first.messages[0].content, /^Ты краток\.\nСвои правила инструментов\.\n/, 'своя часть промпта');
    assert.ok(!first.messages[0].content.includes('У тебя есть инструменты'));
    assert.ok(first.messages[0].content.includes('read_chat_message(id)'), 'остальные части — встроенные');
    const names = first.tools.map((x) => x.function.name);
    assert.ok(names.includes('list_dir') && !names.includes('search'), 'search выключен');
    assert.match(store.getMessage(assistantMessage.id)?.steps[0].result, /only-here\.txt/, 'рабочий каталог из свойств');
    assert.equal(store.getMessage(assistantMessage.id)?.model, model);

    // свойства сменили — следующий вопрос в новом сеансе (переписка из БД)
    const session = await chat.sessions.get(c.id);
    await chat.saveSettings('chat', c.id, { ...chat.settings('chat', c.id).values, prompt: 'Ты многословен.' });
    assert.equal(chat.sessions.has(c.id), false);
    const from2 = llm.requests.length;
    llm.push(answer('ok2'));
    await done(chat.send(c.id, 'ещё').assistantMessage.id);
    const [second] = chatRequests(from2);
    assert.match(second.messages[0].content, /^Ты многословен\./);
    assert.deepEqual(second.messages.slice(1).map((m) => m.content), ['что тут?', 'ok', 'ещё']);
    assert.notEqual(await chat.sessions.get(c.id), session);
});

test('БД v3 → v4: папки становятся проектами, их чаты — в корне проектов', (t) => {
    const dir = tmpDir(t, 'locai-gui-db3-');
    const file = path.join(dir, 'v3.db');
    // схема v3 — как её оставил шаг 33
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA foreign_keys = ON;
        CREATE TABLE chats (id INTEGER PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          role TEXT NOT NULL, content TEXT NOT NULL DEFAULT '', reasoning TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'done',
          error TEXT, model TEXT, created_at INTEGER NOT NULL, steps TEXT NOT NULL DEFAULT '[]', stats TEXT);
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE folders (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
          collapsed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        ALTER TABLE chats ADD COLUMN folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL;
        ALTER TABLE chats ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
        INSERT INTO folders VALUES (5, 'Работа', 0, 1, 1, 1);
        INSERT INTO chats VALUES (0, 'Тестовый чат', 1, 1, 5, 0), (1, 'Вне папок', 1, 1, NULL, 0);
        PRAGMA user_version = 3;`);
    db.close();
    const store = new Store(file);
    t.after(() => store.close());
    assert.deepEqual(store.listProjects().map((p) => [p.id, p.title, p.collapsed, p.settings]), [[5, 'Работа', true, {}]]);
    assert.deepEqual(store.listFolders(), []);
    const chats = Object.fromEntries(store.listChats().map((c) => [c.id, [c.project_id, c.folder_id, c.settings]]));
    assert.deepEqual(chats, { 0: [5, null, {}], 1: [null, null, {}] });
    const p2 = store.createProject();
    assert.ok(p2.id > 5);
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

test('uiSettings: gui_markdown_ms и gui_maximized из config.json; config.json с ошибкой — по умолчанию', () => {
    assert.deepEqual(uiSettings(() => ({ gui: { markdown_ms: 100, maximized: false } })), { markdown_ms: 100, maximized: false });
    assert.deepEqual(uiSettings(() => ({ gui: { markdown_ms: 200, maximized: true } })), { markdown_ms: 200, maximized: true });
    assert.deepEqual(uiSettings(() => { throw new Error('битый JSON'); }), { markdown_ms: 200, maximized: true });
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

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

test('картинки: распознавание до ответа, в вопрос — картинка и отметка, дальше в истории — только отметка', async (t) => {
    const { chat, store, events, done } = setup(t);
    const from = llm.requests.length;
    llm.push({ json: completion('На картинке кот.') }, answer('Это кот.'));
    const { userMessage, assistantMessage } = chat.send(0, 'Что тут?', [{ name: 'a.png', data: PNG }]);
    assert.deepEqual(userMessage.images.map((i) => [i.name, i.width, i.height, i.status]), [['a.png', 2, 1, 'pending']]);
    await done(assistantMessage.id);

    const [vision, ask] = chatRequests(from);
    assert.equal(vision.stream, false);
    assert.match(vision.messages[0].content, /^Ты распознаёшь картинку/);
    assert.equal(vision.messages[1].content[1].image_url.url, 'data:image/png;base64,' + Buffer.from(PNG).toString('base64'));
    const q = ask.messages.at(-1);
    assert.equal(q.content[0].text, 'Что тут?\n\n[Картинка #1 «a.png», 2×1 — распознано:\nНа картинке кот.\n]');
    assert.equal(q.content[1].type, 'image_url', 'модель чата понимает картинки — получает и саму картинку');

    const img = store.getImage(1);
    assert.deepEqual([img?.status, img?.description, img?.message_id], ['done', 'На картинке кот.', userMessage.id]);
    assert.deepEqual(events.filter(([c]) => c === 'chat:image').map(([, p]) => p.image.status), ['done']);
    const step = store.getMessage(assistantMessage.id)?.steps[0];
    assert.deepEqual([step.label, step.brief, step.status, step.summary], ['Распознавание картинки', '"a.png"', 'ok', '16 симв.']);
    assert.deepEqual(chat.history(0).messages[0].images.map((i) => i.description), ['На картинке кот.']);
    assert.deepEqual([...chat.image(1)], [...PNG]);

    // следующие ходы: картинка ещё в диалоге chat_image_turns (3) хода, потом — только отметка
    const mark = 'Что тут?\n\n[Картинка #1 «a.png», 2×1 — распознано:\nНа картинке кот.\n]';
    const from2 = llm.requests.length;
    llm.push(answer('ок'), answer('ок'), answer('ок'));
    await done(chat.send(0, 'А цвет?').assistantMessage.id);
    await done(chat.send(0, 'А размер?').assistantMessage.id);
    await done(chat.send(0, 'А ещё?').assistantMessage.id);
    const [n2, n3, n4] = chatRequests(from2);
    assert.equal(n2.messages[1].content[1].type, 'image_url');
    assert.equal(n3.messages[1].content[1].type, 'image_url');
    assert.equal(n4.messages[1].content, mark, 'четвёртый ход — отметка вместо картинки');
    assert.ok(n4.messages.every((m) => typeof m.content === 'string'));
    const next = n4;

    // после перезапуска (новый сеанс из БД) — та же отметка
    assert.equal(restorable(chat.history(0).messages, [])[0].content, next.messages[1].content);
});

test('картинки: модель не понимает картинки — без распознавания и без картинки; битый файл — сообщение не уходит', async (t) => {
    const { chat, store, done } = setup(t);
    const c = chat.createChat();
    const v = chat.settings('chat', c.id).values;
    await assert.rejects(chat.saveSettings('chat', c.id, { ...v, vision_model: 'ollama' }), /не понимает картинки/);
    await chat.saveSettings('chat', c.id, { ...v, model: 'ollama' });
    const from = llm.requests.length;
    llm.push(answer('без картинки'));
    const { assistantMessage } = chat.send(c.id, '', [{ name: 'b.png', data: PNG }]);
    await done(assistantMessage.id);
    const [ask] = chatRequests(from);
    assert.equal(chatRequests(from).length, 1, 'запроса распознавания нет');
    assert.match(ask.messages.at(-1).content, /^\[Картинка #1 «b\.png», 2×1 — не распознана: модель «ollama» не понимает картинки/);
    assert.equal(store.getImage(1)?.status, 'skipped');
    assert.equal(store.getChat(c.id)?.title, 'b.png', 'без текста — название по картинке');

    const before = store.listMessages(c.id).length;
    assert.throws(() => chat.send(c.id, 'x', [{ name: 'evil.png', data: new Uint8Array([1, 2, 3]) }]), /можно только PNG или JPEG/);
    assert.throws(() => chat.send(c.id, 'x', Array.from({ length: 9 }, () => ({ name: 'a.png', data: PNG }))), /Не больше 8/);
    assert.equal(store.listMessages(c.id).length, before);
});

test('картинки: распознавание не удалось — отметка «не распознана», ответ идёт', async (t) => {
    const { chat, store, done } = setup(t);
    llm.push({ status: 500, json: { error: { message: 'no vision' } } }, answer('всё равно отвечаю'));
    const { assistantMessage } = chat.send(0, 'см.', [{ name: 'c.png', data: PNG }]);
    await done(assistantMessage.id);
    const m = store.getMessage(assistantMessage.id);
    assert.equal(m?.status, 'done');
    assert.equal(m?.steps[0].status, 'error');
    assert.equal(store.getImage(1)?.status, 'error');
});

test('read_image в окне: только картинки этого чата', async (t) => {
    const { chat, done } = setup(t);
    const other = chat.createChat();
    llm.push({ json: completion('Кот.') }, answer('ок'));
    await done(chat.send(0, 'см.', [{ name: 'a.png', data: PNG }]).assistantMessage.id);
    llm.push(call('c1', 'read_image', { id: 1 }), answer('нет доступа'));
    const from = llm.requests.length;
    await done(chat.send(other.id, 'покажи #1').assistantMessage.id);
    const [, second] = chatRequests(from);
    assert.match(second.messages.find((m) => m.role === 'tool').content, /^Ошибка: Нет картинки #1 в этом диалоге/);

    llm.push(call('c2', 'read_image', { id: 1 }), answer('вижу'));
    const from2 = llm.requests.length;
    await done(chat.send(0, 'ещё раз #1').assistantMessage.id);
    const [, again] = chatRequests(from2);
    assert.equal(again.messages.at(-1).content[1].type, 'image_url');
});

test('show_image: картинка из проекта — к ответу (пересборка), номер для ![…](image:N); вне проекта и не картинка — ошибка', async (t) => {
    const { chat, store, events, root, done } = setup(t);
    fs.writeFileSync(path.join(root, 'pic.png'), PNG);
    fs.writeFileSync(path.join(root, 'note.txt'), 'не картинка');
    llm.push(call('c1', 'show_image', { path: 'pic.png', source: 'project', title: 'График' }),
        call('c2', 'show_image', { path: '../outside.png', source: 'project' }),
        call('c3', 'show_image', { path: 'note.txt' }),
        answer('Вот: ![График](image:1)'));
    const { assistantMessage } = chat.send(0, 'покажи картинку');
    await done(assistantMessage.id);
    const m = store.getMessage(assistantMessage.id);
    assert.equal(m?.content, 'Вот: ![График](image:1)');
    assert.equal(m?.steps[0].result,
        'Картинка #1 «pic.png», 2×1 добавлена к ответу. Чтобы показать её в нужном месте, вставь в ответ ![График](image:1) — иначе она будет внизу ответа.');
    assert.match(m?.steps[1].result, /^Ошибка: (Путь вне проекта|Файл не найден в проекте): \.\.\/outside\.png/);
    assert.match(m?.steps[2].result, /^Ошибка: «note\.txt»: можно только PNG или JPEG/);
    assert.deepEqual(m?.steps.map((s) => s.label), ['Картинка в ответ', 'Картинка в ответ', 'Картинка в ответ']);
    const img = store.getImage(1);
    assert.deepEqual([img?.message_id, img?.description, img?.status], [assistantMessage.id, 'График', 'done']);
    assert.deepEqual(events.filter(([c]) => c === 'chat:attach').map(([, p]) => [p.messageId, p.image.id]), [[assistantMessage.id, 1]]);
    assert.deepEqual(chat.history(0).messages.at(-1).images.map((i) => i.id), [1]);
});

test('show_image из песочницы: путь от рабочей папки или абсолютный внутри неё; песочницы нет — понятная ошибка', async (t) => {
    const { ImageTools } = await import('../lib/tools/image-tools.js');
    const reads = [];
    const sandbox = /** @type {any} */ ({ running: () => true, readFile: async (p) => { reads.push(p); return PNG; } });
    const got = [];
    const tools = new ImageTools(/** @type {any} */ ({}), {
        sink: (data, name, title) => { got.push([name, title, data.length]); return { id: 5, width: 2, height: 1 }; },
        sandbox, root: null,
    });
    assert.match(await tools.show({ path: '/tmp/workspace/out/chart.png', title: 'Продажи' }), /^Картинка #5 «chart\.png», 2×1/);
    assert.deepEqual([reads, got], [['/tmp/workspace/out/chart.png'], [['chart.png', 'Продажи', PNG.length]]]);
    const idle = new ImageTools(/** @type {any} */ ({}), { sink: () => ({ id: 1, width: 1, height: 1 }), sandbox: { running: () => false }, root: null });
    await assert.rejects(idle.show({ path: 'a.png', source: 'sandbox' }), /Песочница не запущена/);
    await assert.rejects(idle.show({ path: 'a.png', source: 'web' }), /source: sandbox или project/);
});

test('экспорт истории: следующий запрос как есть, без base64 и ключей; gui_debug_export — после каждого ответа', async (t) => {
    const { chat, done, dir } = setup(t, { gui: { debug_export: true } });
    llm.push({ json: completion('Кот.') }, answer('Это кот.'));
    await done(chat.send(0, 'что тут?', [{ name: 'a.png', data: PNG }]).assistantMessage.id);
    const file = path.join(dir, 'sessions', '0.json');
    for (let i = 0; i < 50 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 20));
    const auto = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(auto.chat.id, 0);

    assert.equal(await chat.exportHistory(0), file);
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    const msgs = d.agent.request.messages;
    assert.equal(msgs[0].role, 'system');
    assert.match(msgs[0].content, /^Ты полезный ассистент/);
    const q = msgs.find((m) => Array.isArray(m.content));
    assert.match(q.content[1].image_url.url, /^data:image\/png;base64,.*… \(\d+ симв\.\)$/);
    assert.ok(d.agent.request.tools.some((x) => x.function.name === 'read_image'));
    assert.ok(d.agent.context.limit_tokens > 0 && d.agent.context.image_tokens > 0);
    assert.equal(d.db_messages.length, 2);
    assert.ok(!JSON.stringify(d).includes('api_key') && !('headers' in d.model));
    assert.equal(d.model.llm, 'strata');
    assert.ok(Object.values(d.agent.archive).some((m) => m.role === 'assistant' && m.content === 'Это кот.'));

    // чат без сеанса (после перезапуска) — сеанс создаётся из БД
    const c = chat.createChat();
    const f2 = await chat.exportHistory(c.id);
    assert.equal(JSON.parse(fs.readFileSync(f2, 'utf8')).agent.request.messages.length, 1);
});

test('профиль в свойствах: «Применить» — значения и сеанс из профиля, своё стирается; дети наследуют; профиль удалён — базовый', async (t) => {
    const { Profiles } = await import('../lib/app/profiles.js');
    const pdir = tmpDir(t, 'locai-gui-prof-');
    const storage = path.join(pdir, 'storage');
    fs.mkdirSync(storage);
    for (const f of ['config.json', 'llm.json', 'docker.json', 'tool.json', 'prompts.json']) {
        fs.copyFileSync(path.join(ROOT, 'storage', f), path.join(storage, f));
    }
    const profiles = new Profiles({ storageDir: storage, buildDir: path.join(pdir, 'build') });
    profiles.clone('base', 'review');
    const data = profiles.load('review');
    data.config.model = 'ollama';
    data.config.reasoning = 'low';
    data.prompts.prompt = 'Ты строгий ревьюер.';
    data.tools.find((x) => x.name === 'search').disabled = 1;
    data.tools.find((x) => x.name === 'read_file').description = 'Прочитать файл (из профиля)';
    profiles.save('review', data);

    const { chat, store, done } = setup(t, { profiles });
    const project = chat.createProject();
    let s = chat.settings('project', project.id);
    assert.deepEqual(s.profiles.map((p) => p.slug), ['base', 'review']);
    await chat.saveSettings('project', project.id, { ...s.values, prompt: 'Своё.' });
    await assert.rejects(chat.applyProfile('project', project.id, 'nope'), /Нет профиля «nope»/);
    s = await chat.applyProfile('project', project.id, 'review');
    assert.deepEqual(store.getProject(project.id)?.settings, { profile: 'review' }, 'своё стёрто');
    assert.deepEqual([s.values.profile, s.values.model, s.values.reasoning, s.values.prompt, s.own],
        ['review', 'ollama', 'low', 'Ты строгий ревьюер.', []]);
    assert.ok(!s.options.tools.some((x) => x.name === 'search'), 'выключенный в профиле — не в списке');
    // своё поверх профиля сохраняется вместе с профилем
    s = await chat.saveSettings('project', project.id, { ...s.values, reasoning: 'high' });
    assert.deepEqual(store.getProject(project.id)?.settings, { profile: 'review', reasoning: 'high' });

    const c = chat.createChat(project.id);
    assert.equal(chat.settings('chat', c.id).values.profile, 'review', 'чат наследует профиль');
    const from = llm.requests.length;
    llm.push(answer('ок'));
    await done(chat.send(c.id, 'привет').assistantMessage.id);
    const [req] = chatRequests(from);
    assert.match(req.messages[0].content, /^Ты строгий ревьюер\./);
    assert.equal(req.reasoning_effort, 'high');
    const names = req.tools.map((x) => x.function.name);
    assert.ok(!names.includes('search') && names.includes('read_file'));
    assert.equal(req.tools.find((x) => x.function.name === 'read_file').function.description.split('\n')[0], 'Прочитать файл (из профиля)');

    // профиль удалили — свойства работают с базовым, страница знает, какого нет
    profiles.remove('review');
    const gone = chat.settings('chat', c.id);
    assert.deepEqual([gone.values.profile, gone.missingProfile], ['base', 'review']);
    await chat.applyProfile('chat', c.id, 'base');
    assert.deepEqual(store.getChat(c.id)?.settings, {});
});

test('storage/prompts.json: базовые промпты поверх встроенных; ошибки файла понятны', async (t) => {
    const { loadPrompts, DEFAULT_PROMPTS } = await import('../lib/agent/prompts.js');
    const dir = tmpDir(t, 'locai-prompts-');
    const file = path.join(dir, 'prompts.json');
    assert.deepEqual(loadPrompts(file).parts, DEFAULT_PROMPTS, 'нет файла — встроенные');
    fs.writeFileSync(file, JSON.stringify({ parts: { tools: 'Мои правила.' } }));
    const p = loadPrompts(file);
    assert.deepEqual([p.prompt, p.parts.tools, p.parts.context], ['Ты полезный ассистент. Отвечай на русском, по делу.', 'Мои правила.', DEFAULT_PROMPTS.context]);
    fs.writeFileSync(file, JSON.stringify({ parts: { nope: 'x' } }));
    assert.throws(() => loadPrompts(file), /нет части «nope»/);
});

test('панель контекста: chat:context перед каждым запросом и после ответа; context() — последняя карта и начало ответа', async (t) => {
    const { chat, events, done } = setup(t);
    llm.queue.length = 0; // свои сценарии ответов, без остатков от других тестов
    assert.deepEqual(await chat.context(0), { map: null, busySince: null }, 'сеанса нет — карты нет, сеанс не открывается');
    assert.equal(chat.sessions.size, 0);
    llm.push(call('c1', 'read_file', { path: 'hello.txt' }), { sse: [delta({ content: 'Готово' }, 'stop')] });
    const { assistantMessage } = chat.send(0, 'что в hello.txt?');
    await done(assistantMessage.id);
    const maps = events.filter(([c, p]) => c === 'chat:context' && p.chatId === 0).map(([, p]) => p.map);
    assert.equal(maps.length, 3, 'два запроса к модели + после ответа');
    assert.deepEqual(maps[0].blocks.map((b) => b.kind), ['system', 'user']);
    assert.deepEqual(maps.at(-1).blocks.map((b) => b.kind), ['system', 'user', 'call', 'result', 'answer']);
    assert.match(maps.at(-1).blocks[2].label, /^#2 вызов read_file$/);
    assert.ok(maps.at(-1).totals.requests === 2 && maps.at(-1).limit > 0);
    const ctx = await chat.context(0);
    assert.deepEqual(ctx.map, maps.at(-1));
    assert.equal(ctx.busySince, null, 'ответ закончен — таймера нет');
    // ответ идёт — начало ответа для таймера панели
    llm.push({ hang: true });
    const second = chat.send(0, 'ещё');
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(typeof (await chat.context(0)).busySince === 'number');
    chat.stop(0);
    await done(second.assistantMessage.id);
});
