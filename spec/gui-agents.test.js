// Автоматизация в окне: запуски агентов из agents/ (gui/main/agents.js + ChatService) без Electron
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { loadConfig } from '../config.js';
import { ChatService } from '../gui/main/chat.js';
import { Store } from '../gui/main/db.js';
import { OPTION_OVERVIEW, OPTION_SCAN } from '../agents/mindmap/index.js';
import { SYSTEM } from '../agents/mindmap/prompts.js';
import { delta, startMockLlm } from './helpers/mock-llm.js';
import { tmpDir } from './helpers/tmp.js';

/** @type {Awaited<ReturnType<typeof startMockLlm>>} */
let llm;
before(async () => {
    llm = await startMockLlm({ models: ['mock'] });
});
after(() => llm.close());

const answer = (text) => ({ sse: [delta({ content: text }), delta({}, 'stop')] });
const call = (id, name, args) => ({
    sse: [delta({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')],
});
const chatRequests = (from) => llm.requests.slice(from).filter((r) => r.url === '/v1/chat/completions').map((r) => r.body);
const OPTIONS = [{ label: OPTION_OVERVIEW, text: OPTION_OVERVIEW }, { label: OPTION_SCAN, text: OPTION_SCAN }];

/** Окно без Electron: проект в духе Laravel, своя БД; ask(chatId, text) — сообщение и ответ после chat:done */
function setup(t, { agentsDir = undefined } = {}) {
    const dir = fs.realpathSync(tmpDir(t, 'locai-gui-agents-'));
    const project = path.join(dir, 'shop');
    const files = {
        'composer.json': '{"name": "acme/shop"}',
        'public/index.php': '<?php require "../bootstrap/app.php";',
        'routes/web.php': "<?php Route::get('/', [HomeController::class, 'index']);",
        'app/Http/Controllers/HomeController.php': '<?php class HomeController {}',
    };
    for (const [f, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(project, f)), { recursive: true });
        fs.writeFileSync(path.join(project, f), text);
    }
    const store = new Store(path.join(dir, 'chat.db'));
    t.after(() => store.close());
    const events = [];
    /** @type {Map<number, () => void>} */
    const waiters = new Map();
    const emit = (channel, payload) => {
        events.push([channel, payload]);
        if (channel === 'chat:done') waiters.get(payload.messageId)?.();
    };
    const load = () => ({ ...loadConfig({ env: {} }), sandbox_dir: path.join(dir, 'sandboxes'), memory_max_bytes: 0 });
    const apply = (config, name) => ({
        ...config, llm: name, base_url: llm.url, model: 'mock', proxy: null, api_key: null, stream: true, options: {}, headers: {},
    });
    const chat = new ChatService(store, emit, { load, apply, root: dir, codec: null, profiles: null, agentsDir });
    t.after(() => chat.shutdown());
    const done = (id) => new Promise((resolve) => {
        if (events.some(([c, p]) => c === 'chat:done' && p.messageId === id)) resolve(undefined);
        else waiters.set(id, () => resolve(undefined));
    });
    const ask = async (chatId, text) => {
        const { assistantMessage } = chat.send(chatId, text);
        await done(assistantMessage.id);
        return store.getMessage(assistantMessage.id);
    };
    return { dir, project, store, chat, events, done, ask };
}

test('запуск mindmap: проверка агента и папки, чат в «Автоматизации» с приветствием и кнопками; БД v6', async (t) => {
    const { chat, store, project, dir } = setup(t);
    assert.ok(chat.agents().some((a) => a.name === 'mindmap' && a.title !== ''));
    await assert.rejects(chat.createAgentChat('nope', project), /Нет агента «nope»/);
    await assert.rejects(chat.createAgentChat('mindmap', 'shop'), /полный путь/);
    await assert.rejects(chat.createAgentChat('mindmap', path.join(dir, 'missing')), /Нет папки/);
    assert.equal(store.listChats().filter((c) => c.agent !== null).length, 0, 'неудачные попытки чатов не оставляют');

    const run = await chat.createAgentChat('mindmap', project);
    assert.deepEqual([run.agent, run.title, run.project_id, run.settings], ['mindmap', 'mindmap: shop', null, { root: project }]);
    assert.equal(chat.settings('chat', run.id).values.root, project, 'папка проекта — рабочий каталог в свойствах');
    const [greeting] = store.listMessages(run.id);
    assert.equal(greeting.role, 'assistant');
    assert.match(greeting.content, new RegExp(`Проект: \`${project}\``));
    assert.deepEqual(greeting.actions, OPTIONS);
    assert.throws(() => chat.moveChat(run.id, null, null), /Автоматизации/);
    assert.throws(() => chat.send(run.id, '', [{ name: 'a.png', data: new Uint8Array([0x89]) }]), /картинки/);

    // обычный чат: agent = null, у сообщений actions = []
    const plain = chat.createChat();
    assert.equal(plain.agent, null);
    assert.deepEqual(store.addMessage(plain.id, 'user', 'x').actions, []);
});

test('mindmap в окне: быстрый обзор без модели; OVERVIEW.md — вопрос «перезаписать?» кнопками, затем работа', async (t) => {
    const { chat, store, project, ask, events } = setup(t);
    const run = await chat.createAgentChat('mindmap', project);
    const from = llm.requests.length;

    const scan = await ask(run.id, OPTION_SCAN);
    assert.equal(scan.status, 'done');
    assert.match(scan.content, /\*\*Быстрый обзор: shop\*\* — 4 файлов/);
    assert.match(scan.content, /точки входа: `public\/index\.php`/i);
    assert.deepEqual(scan.actions, OPTIONS);
    assert.equal(chatRequests(from).length, 0, 'быстрый обзор — без модели');

    fs.writeFileSync(path.join(project, 'OVERVIEW.md'), 'старый');
    const q = await ask(run.id, OPTION_OVERVIEW);
    assert.match(q.content, /OVERVIEW\.md` уже есть — перезаписать\?\*\*$/);
    assert.deepEqual(q.actions, [{ label: 'Да', text: 'Да' }, { label: 'Нет', text: 'Нет' }]);
    const doneEvent = events.findLast(([c]) => c === 'chat:done')[1];
    assert.deepEqual(doneEvent.actions, q.actions, 'кнопки — и в событии chat:done');

    const no = await ask(run.id, 'Нет');
    assert.equal(no.content, 'Оставил как есть.');
    assert.equal(fs.readFileSync(path.join(project, 'OVERVIEW.md'), 'utf8'), 'старый');
    assert.deepEqual(no.actions, OPTIONS);

    await ask(run.id, OPTION_OVERVIEW);
    llm.push(call('c1', 'read_file', { path: 'routes/web.php' }), answer('Заметки: роут / → HomeController@index'),
        answer('```markdown\n# shop — обзор архитектуры\n\n## Кратко\nМагазин.\n```'));
    const yes = await ask(run.id, 'Да');
    assert.equal(yes.status, 'done', yes.error ?? '');
    assert.match(yes.content, /^Обзор: 5 файлов; PHP 3/);
    assert.match(yes.content, /Шаг 2\/2: пишу OVERVIEW\.md…\n\n```markdown\n# shop/, 'поток модели — с нового абзаца');
    assert.match(yes.content, /Заметки: роут/);
    assert.match(yes.content, /Готово: .*OVERVIEW\.md/);
    assert.deepEqual(yes.actions, OPTIONS);
    const step = yes.steps.find((s) => s.kind === 'tool');
    assert.deepEqual([step?.name, step?.status], ['read_file', 'ok'], 'вызовы инструментов агента — шагами ответа');
    const text = fs.readFileSync(path.join(project, 'OVERVIEW.md'), 'utf8');
    assert.match(text, /^# shop — обзор архитектуры\n\n## Кратко\nМагазин\.\n\n---\n_Составлено агентом mindmap/);

    const reqs = chatRequests(from);
    assert.equal(reqs.length, 3);
    assert.equal(reqs[0].messages[0].content.startsWith(SYSTEM), true, 'системный промпт — агента');
    const tools = reqs[0].tools.map((x) => x.function.name);
    assert.ok(tools.includes('read_file') && !tools.includes('memory_update') && !tools.includes('sandbox_start'));
    assert.equal(store.listMessages(run.id).filter((m) => m.role === 'user').length, 5);
});

test('mindmap в окне: своё сообщение — вопрос о проекте; обзор — только в первом вопросе сеанса', async (t) => {
    const { chat, project, ask } = setup(t);
    const run = await chat.createAgentChat('mindmap', project);
    const from = llm.requests.length;
    llm.push(answer('Роутинг — в routes/web.php.'), answer('Контроллер один.'));
    const a = await ask(run.id, 'Где **роутинг**?');
    assert.equal(a.content, 'Роутинг — в routes/web.php.');
    assert.deepEqual(a.actions, OPTIONS);
    await ask(run.id, 'А контроллеры?');
    const [r1, r2] = chatRequests(from);
    const user1 = r1.messages.at(-1).content;
    assert.match(user1, /^Предварительный обзор проекта без модели:[\s\S]*routes\/web\.php[\s\S]*Вопрос пользователя о проекте: Где \*\*роутинг\*\*\?/);
    const user2 = r2.messages.at(-1).content;
    assert.match(user2, /^Вопрос пользователя о проекте: А контроллеры\?/);
    assert.equal(r2.messages.length, r1.messages.length + 2, 'тот же сеанс: история вопросов сохраняется');
});

test('агент без message(): «Запустить» — welcome() (вопрос кнопками) → run(); стоп, ошибка, удаление чата в ожидании', async (t) => {
    const agentsDir = tmpDir(t, 'locai-agents-');
    fs.mkdirSync(path.join(agentsDir, 'simple'));
    fs.writeFileSync(path.join(agentsDir, 'simple', 'agent.json'), JSON.stringify({ title: 'Простой', description: 'Для теста' }));
    fs.writeFileSync(path.join(agentsDir, 'simple', 'index.js'), `
export default class Simple {
    constructor(ctx) { this.ctx = ctx; }
    async welcome() {
        this.pick = await this.ctx.io.ask('Что выбрать?', null, ['a', 'b', 'fail']);
        return this.pick !== '';
    }
    async run() {
        if (this.pick === 'fail') throw new Error('сломался');
        this.ctx.io.log('note', 'пишу');
        this.ctx.io.say('выбрано ' + this.pick + ' в ' + this.ctx.root);
    }
}`);
    const { chat, store, project, ask, done } = setup(t, { agentsDir });
    const run = await chat.createAgentChat('simple', project);
    const [greeting] = store.listMessages(run.id);
    assert.equal(greeting.content, `**Простой**\n\nДля теста\n\nПроект: \`${project}\``);
    assert.deepEqual(greeting.actions, [{ label: 'Запустить', text: 'Запустить' }]);

    const q = await ask(run.id, 'Запустить');
    assert.equal(q.content, '**Что выбрать?**');
    assert.deepEqual(q.actions.map((a) => a.label), ['a', 'b', 'fail']);
    const r = await ask(run.id, 'b');
    assert.equal(r.content, `выбрано b в ${project}`);
    assert.deepEqual(r.steps, [{ id: 'n0', kind: 'note', text: 'пишу' }]);
    assert.deepEqual(r.actions, [{ label: 'Запустить', text: 'Запустить' }]);
    assert.match((await ask(run.id, 'что-то')).content, /понимает только «Запустить»/);

    await ask(run.id, 'Запустить');
    const err = await ask(run.id, 'fail');
    assert.deepEqual([err.status, err.error], ['error', 'сломался']);
    assert.deepEqual(err.actions, [{ label: 'Запустить', text: 'Запустить' }], 'после ошибки — снова кнопки агента');

    // чат удалён, пока агент ждёт ответа: ожидание прерывается, ничего не виснет
    await ask(run.id, 'Запустить');
    await chat.deleteChat(run.id);
    assert.equal(store.getChat(run.id), null);
    assert.equal(chat.hosts.size, 0);
    void done;
});

test('mindmap в окне: «Стоп» во время работы модели — остановлено, снова кнопки агента', async (t) => {
    const { chat, store, project, done } = setup(t);
    const run = await chat.createAgentChat('mindmap', project);
    llm.push({ delay: 5000, ...answer('долго') });
    const { assistantMessage } = chat.send(run.id, 'Вопрос');
    await new Promise((r) => setTimeout(r, 300));
    chat.stop(run.id);
    await done(assistantMessage.id);
    const row = store.getMessage(assistantMessage.id);
    assert.equal(row.status, 'stopped');
    assert.deepEqual(row.actions, OPTIONS);
});
