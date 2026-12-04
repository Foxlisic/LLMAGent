import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { loadConfig } from '../config.js';
import { ChatAgent, ChatFolder, ProjectMemory, STUB_PREFIX, compact, guardLimitAnswer } from '../lib/agent/index.js';
import { Client, Response } from '../lib/llm/index.js';
import { DocTools, MemoryTools, ToolRegistry, ToolRunner } from '../lib/tools/index.js';
import { completion, delta, startMockLlm } from './helpers/mock-llm.js';
import { tmpDir } from './helpers/tmp.js';

const cfg = loadConfig({ env: {} });

/** @type {Awaited<ReturnType<typeof startMockLlm>>} */
let llm;
before(async () => {
    llm = await startMockLlm();
});
after(() => llm.close());

/** Проект с файлами и агент с инструментами над ним */
function setup(t, { stream = false, folding = 0, context = 128000 } = {}) {
    const root = fs.realpathSync(tmpDir(t));
    fs.writeFileSync(path.join(root, 'a.txt'), 'строка\n'.repeat(500));
    fs.writeFileSync(path.join(root, 'MEMORY.md'), '# Память\n\nКарта проекта.\n');
    const runner = new ToolRunner(new ToolRegistry(cfg.tools_file, cfg.allowed_commands), root, 5);
    new DocTools(runner.root()).register(runner);
    new MemoryTools(runner.root()).register(runner);
    const agent = new ChatAgent(new Client({ base_url: llm.url, model: 'm', stream }))
        .setContext(context, 0.8).setCompaction(2000).setFolding(folding, 0.3, 2, true)
        .useMemory(ProjectMemory.load(root)).useTools(runner, 4);
    const tools = [];
    const notices = [];
    agent.onTool((n, a, r) => tools.push([n, a, r])).onNotice((x) => notices.push(x));
    return { root, agent, tools, notices };
}
const toolCall = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const callsReply = (...calls) => ({ json: completion('', { tool_calls: calls }) });
const bodies = (from) => llm.requests.slice(from).filter((r) => r.url === '/v1/chat/completions').map((r) => r.body);

test('цикл: модель вызывает инструменты, получает результаты, отвечает; история и onTool', async (t) => {
    const { agent, tools } = setup(t);
    llm.push(callsReply(toolCall('c1', 'count_lines', { path: 'a.txt' }), toolCall('c2', 'note', { text: 'в a.txt 500 строк' })),
        { json: completion('В файле 500 строк.') });
    const from = llm.requests.length;
    const r = await agent.ask('сколько строк в a.txt?');
    assert.equal(r.content, 'В файле 500 строк.');
    assert.deepEqual(tools.map((x) => x[0]), ['count_lines', 'note']);
    assert.match(tools[0][2], /500/);
    assert.equal(tools[1][2], 'Заметка сохранена (17 симв.).');

    const [first, second] = bodies(from);
    assert.ok(first.tools.some((x) => x.function.name === 'memory_update'), 'инструменты переданы модели');
    assert.match(first.messages[0].content, /^Ты полезный ассистент[\s\S]*Карта проекта[\s\S]*У тебя есть инструменты/);
    assert.deepEqual(second.messages.slice(1).map((m) => m.role), ['user', 'assistant', 'tool', 'tool']);
    assert.equal(second.messages[3].tool_call_id, 'c1');
    assert.deepEqual(agent.history().map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'assistant']);
    assert.equal(first.messages[0].content, second.messages[0].content, 'системный промпт постоянен между запросами');
});

test('поток: onDelta получает текст последнего ответа', async (t) => {
    const { agent } = setup(t, { stream: true });
    llm.push({ sse: [delta({ tool_calls: [{ index: 0, id: 'x', function: { name: 'list_dir', arguments: '{}' } }] }, 'tool_calls')] },
        { sse: [delta({ content: 'Готово' }, 'stop')] });
    let text = '';
    const r = await agent.ask('что в корне?', (c) => {
        text += c;
    });
    assert.equal(r.content, 'Готово');
    assert.equal(text, 'Готово');
});

test('лимит шагов: последний запрос без инструментов, с пояснением; попытка вызова — tool_limit', async (t) => {
    const { agent } = setup(t);
    for (let i = 0; i < 4; i++) {
        llm.push(callsReply(toolCall(`s${i}`, 'list_dir', {})));
    }
    llm.push({ json: completion('Итог <tool_call><function=read_file>…</tool_call>') });
    const from = llm.requests.length;
    const r = await agent.ask('ищи бесконечно');
    const last = bodies(from).at(-1);
    assert.equal(last.tools, undefined, 'после лимита инструменты не предлагаются');
    assert.match(last.messages.at(-1).content, /^Лимит вызовов инструментов на этот вопрос исчерпан/);
    assert.equal(r.finishReason, 'tool_limit');
    assert.equal(r.content, 'Итог\n\n[Модель не дала итоговый ответ: исчерпан лимит вызовов инструментов. Она пыталась вызвать ещё «read_file».]');
    assert.ok(!agent.history().some((m) => /^Лимит вызовов/.test(m.content ?? '')), 'пояснение не пишется в историю');
});

test('лимит контекста: инструменты закрываются, результат не запрашивается', async (t) => {
    const { agent, tools } = setup(t, { context: 6000 });
    llm.push(callsReply(toolCall('k1', 'read_file', { path: 'MEMORY.md' })), { json: completion('коротко') });
    const from = llm.requests.length;
    await agent.ask('прочитай');
    assert.match(tools[0][2], /^Контекст почти заполнен — инструменты больше недоступны/);
    assert.match(bodies(from).at(-1).messages.at(-1).content, /^Контекст почти заполнен, инструменты больше недоступны/);
});

test('ошибка модели: вопрос откатывается целиком, номера продолжаются без дыр', async (t) => {
    const { agent } = setup(t);
    llm.push({ json: completion('ok') });
    await agent.ask('первый');
    llm.push(callsReply(toolCall('e1', 'list_dir', {})), { status: 500, body: 'down' });
    await assert.rejects(agent.ask('второй'), /HTTP 500/);
    assert.deepEqual(agent.history().map((m) => m.content), ['первый', 'ok']);
    assert.equal(agent.archive().count(), 2);
    llm.push({ json: completion('снова') });
    await agent.ask('третий');
    assert.equal(agent.archive().render(3), '#3 user:\nтретий');
});

test('отмена (signal): ответ прерван, инструменты из прерванного ответа не выполняются', async (t) => {
    const { agent, tools } = setup(t, { stream: true });
    llm.push({ sse: [delta({ content: 'начинаю' }), delta({ tool_calls: [{ index: 0, id: 'z', function: { name: 'list_dir', arguments: '{}' } }] }, 'tool_calls')], delay: 200 });
    const ctl = new AbortController();
    const r = await agent.ask('долго', (c) => {
        if (c === 'начинаю') setTimeout(() => ctl.abort(), 10);
    }, { signal: ctl.signal });
    assert.equal(r.finishReason, 'stopped');
    assert.equal(tools.length, 0);
    assert.deepEqual(agent.history().map((m) => m.role), ['user', 'assistant']);
});

test('сжатие: большой результат после ответа модели заменён пометкой с номером #N', async (t) => {
    const { agent } = setup(t);
    llm.push(callsReply(toolCall('r1', 'read_file', { path: 'a.txt' })), { json: completion('прочитал') }, { json: completion('ещё') });
    await agent.ask('прочитай a.txt');
    const from = llm.requests.length;
    await agent.ask('дальше');
    const sent = bodies(from)[0].messages.find((m) => m.role === 'tool');
    assert.ok(sent.content.startsWith(STUB_PREFIX + ' #3: результат read_file'), sent.content.slice(0, 80));
    assert.match(sent.content, /read_chat_message\(id=3\)/);
    assert.ok(agent.compactedChars() > 3000);
    assert.match(await agent._tools.run('read_chat_message', '{"id":3}', 8000), /^#3 результат read_file:\nстрока/);
});

const isSummary = (body) => String(body?.messages?.[0]?.content ?? '').startsWith('Ты сжимаешь раннюю часть диалога');

test('сворачивание: старые ходы → сводка с итогом от модели, уведомление; read/search по архиву', async (t) => {
    const { agent, notices } = setup(t, { folding: 0.6, context: 9000 });
    const summaries = [];
    llm.route = (body) => (isSummary(body) ? (summaries.push(body), { json: completion('ИТОГ: обсуждали ранние вопросы.') }) : null);
    t.after(() => (llm.route = null));
    const from = llm.requests.length;
    for (let i = 1; i <= 5; i++) {
        llm.push({ json: completion(`ответ ${i} ` + 'текст '.repeat(250)) });
        await agent.ask(`вопрос ${i}`);
    }
    assert.ok(summaries.length >= 1, 'был запрос итога');
    assert.equal(summaries[0].tools, undefined, 'итог — без инструментов');
    assert.match(summaries[0].messages[0].content, /Новые сообщения:\n#1 Пользователь: вопрос 1/);
    assert.match(notices[0], /^свёрнуто #1–#\d+ \(\d+ сообщ\.\) в сводку; контекст ~\d+ → ~\d+ ток\.$/);

    const last = bodies(from).filter((b) => !isSummary(b)).at(-1);
    const summary = last.messages[1];
    assert.equal(summary.role, 'user');
    assert.match(summary.content, /^\[Сводка начала диалога: сообщения #1–#\d+ убраны из контекста\./);
    assert.match(summary.content, /Итог:\nИТОГ: обсуждали ранние вопросы\./);
    assert.match(summary.content, /#1 user: «вопрос 1»/);
    assert.equal(last.messages[0].content, agent.messages()[0].content, 'системный промпт не изменился');
    assert.equal(last.messages.at(-1).content, 'вопрос 5');
    assert.equal(agent.history()[0].role, 'user', 'история начинается с целого хода');
    assert.ok(agent.history().filter((m) => m.role === 'user').length >= 2, 'последние ходы на месте');
    assert.match(await agent._tools.run('search_chat', '{"query":"ВОПРОС 1"}', 8000), /^#1: #1 user: вопрос 1…/);
    assert.match(await agent._tools.run('read_chat_message', '{"id":2}', 8000), /^#2 assistant:\nответ 1 текст/);
    agent.reset();
    assert.equal(agent.messages().length, 1);
    assert.equal(agent.archive().count(), 0);
});

test('сворачивание: сбой запроса итога — сводка без итога и второе уведомление', async (t) => {
    const { agent, notices } = setup(t, { folding: 0.6, context: 9000 });
    llm.route = (body) => (isSummary(body) ? { status: 500, body: 'нет' } : null);
    t.after(() => (llm.route = null));
    for (let i = 1; i <= 4; i++) {
        llm.push({ json: completion('ответ ' + 'текст '.repeat(250)) });
        await agent.ask(`вопрос ${i}`);
    }
    assert.ok(notices.length >= 2, notices.join(' | '));
    assert.match(notices[1], /^итог сводки моделью не составлен \(HTTP 500 POST \/v1\/chat\/completions: нет\) — в сводке только заметки и ход$/);
    assert.match(agent.messages()[1].content, /Итог:\n\(итог не составлен — см\. ход ниже\)/);
});

test('калибровка: usage сервера уточняет символы на токен', async (t) => {
    const { agent } = setup(t);
    const before = agent.contextUsed();
    llm.push({ json: { ...completion('ok'), usage: { prompt_tokens: 20000, completion_tokens: 1 } } });
    await agent.ask('x');
    assert.ok(agent.contextUsed() > before * 2, 'больше токенов на символ → оценка выросла');
});

test('guardLimitAnswer, compact без ответа модели, turnStarts', () => {
    const plain = new Response({ content: 'нормальный ответ' });
    assert.equal(guardLimitAnswer(plain, 'context'), plain);
    const r = guardLimitAnswer(new Response({ content: '<tool_call><function=x.y>' }), 'context');
    assert.equal(r.content, '[Модель не дала итоговый ответ: контекст почти заполнен. Она пыталась вызвать ещё «x.y».]');
    const h = [{ role: 'user', content: 'x' }, { role: 'tool', tool_call_id: 'a', content: 'y'.repeat(5000) }];
    assert.equal(compact(h, 2000)[0], h, 'модель ещё не отвечала — ничего не трогаем');
    assert.deepEqual(ChatFolder.turnStarts([{ role: 'user' }, { role: 'assistant' }, { role: 'user' }]), [0, 2]);
});

test('ProjectMemory: имена, лимит 0, пустой файл, обрезка по границе строки', (t) => {
    const root = tmpDir(t);
    fs.mkdirSync(path.join(root, 'sub'));
    fs.writeFileSync(path.join(root, 'MEMORY.md'), 'строка памяти\n'.repeat(1000));
    fs.writeFileSync(path.join(root, 'sub/MEMORY.md'), 'x');
    fs.writeFileSync(path.join(root, 'empty.md'), '  \n');
    for (const name of ['../MEMORY.md', 'sub/MEMORY.md', 'нет.md', 'empty.md', '']) {
        assert.equal(ProjectMemory.load(root, name), null, name);
    }
    assert.equal(ProjectMemory.load(root, 'MEMORY.md', 0), null);
    const m = ProjectMemory.load(root, 'MEMORY.md', 1000);
    assert.ok(m?.truncated);
    assert.match(m?.text ?? '', /^(строка памяти\n)+строка памяти\n\n\[Память обрезана по лимиту 1000 Б; остальное — в файле MEMORY\.md/);
    assert.match(m?.describe() ?? '', /— 26000 Б, ~\d+ токенов в системном промпте \(обрезано по лимиту\)$/);
    const project = ProjectMemory.load(path.dirname(cfg.tools_file) + '/..');
    assert.ok(project && !project.truncated, 'память самого проекта влезает в лимит');
});

test('N1: max_tool_steps = 0 — без лимита шагов; тормоз — только лимит контекста', async (t) => {
    const { agent } = setup(t);
    agent.useTools(agent._tools, 0);
    const from = llm.requests.length;
    for (let i = 1; i <= 7; i++) llm.push(callsReply(toolCall(`s${i}`, 'head_file', { path: 'a.txt', lines: 1 })));
    llm.push({ json: completion('итог после 7 вызовов') });
    const r = await agent.ask('читай');
    assert.equal(r.content, 'итог после 7 вызовов');
    const sent = bodies(from);
    assert.equal(sent.length, 8, 'лимита 4 из setup нет — 7 раундов инструментов + ответ');
    assert.ok(sent.every((b) => Array.isArray(b.tools)), 'инструменты предлагались в каждом запросе');
    assert.ok(sent.every((b) => !b.messages.some((m) => /исчерпан/.test(m.content ?? ''))), 'пояснения о лимите шагов нет');
});

test('N2: занятый контекст — к последнему результату перед запросом; подсказка в системном промпте; выключается', async (t) => {
    const { agent } = setup(t);
    agent.setContextNotice(true);
    const from = llm.requests.length;
    llm.push(callsReply(toolCall('n1', 'head_file', { path: 'a.txt', lines: 1 }), toolCall('n2', 'head_file', { path: 'a.txt', lines: 2 })));
    llm.push({ json: completion('готово') });
    await agent.ask('прочитай');
    const [first, second] = bodies(from);
    assert.match(first.messages[0].content, /\nПосле результатов инструментов приходит строка \[контекст: занято N% …\]/);
    const toolMsgs = second.messages.filter((m) => m.role === 'tool');
    assert.equal(toolMsgs[0].content, 'строка\n', 'строка о контексте — только у последнего результата шага');
    const m = /^строка\nстрока\n\n\n\[контекст: занято (\d+)% \(≈(\d+) из 102400 токенов\)\]$/.exec(toolMsgs[1].content);
    assert.ok(m, toolMsgs[1].content);
    assert.equal(Number(m[1]), Math.round((Number(m[2]) / 102400) * 100));
    assert.equal(first.messages[0].content, second.messages[0].content, 'системный промпт не меняется между запросами');
    assert.equal(agent.archive().render(4).includes('[контекст:'), false, 'в архив (оригиналы) строка не попадает');

    const off = setup(t).agent;
    const from2 = llm.requests.length;
    llm.push(callsReply(toolCall('o1', 'head_file', { path: 'a.txt', lines: 1 })), { json: completion('ok') });
    await off.ask('прочитай');
    const [o1, o2] = bodies(from2);
    assert.doesNotMatch(o1.messages[0].content, /\[контекст: занято/);
    assert.equal(o2.messages.at(-1).content, 'строка\n', 'выключено (по умолчанию в BaseAgent) — без строки');
});

test('N2: contextNote — проценты, округление и потолок 100', async () => {
    const { contextNote } = await import('../lib/agent/index.js');
    assert.equal(contextNote(512, 1024), '\n\n[контекст: занято 50% (≈512 из 1024 токенов)]');
    assert.equal(contextNote(5, 1000), '\n\n[контекст: занято 1% (≈5 из 1000 токенов)]');
    assert.equal(contextNote(2000, 1000), '\n\n[контекст: занято 100% (≈2000 из 1000 токенов)]');
    assert.equal(contextNote(1, 0), '\n\n[контекст: занято 100% (≈1 из 0 токенов)]');
});

test('свои части промпта (свойства в окне): память, инструменты, контекст, подсказки; без них — прежний текст', async (t) => {
    const { ChatAgent } = await import('../lib/agent/index.js');
    const { ProjectMemory } = await import('../lib/agent/project-memory.js');
    const { DEFAULT_PROMPTS } = await import('../lib/agent/prompts.js');
    const { ToolRunner } = await import('../lib/tools/runner.js');
    const { BASIC, project, registryWith } = await import('./helpers/tools.js');
    const { registry } = registryWith(t, BASIC);
    const p = project(t);
    const fsm = await import('node:fs');
    fsm.writeFileSync(`${p.root}/MEMORY.md`, '# Память\nкарта\n');
    const memory = ProjectMemory.load(p.root, 'MEMORY.md', 10000);
    const make = (prompts) => {
        const runner = new ToolRunner(registry, p.root, 5);
        runner.addHandler('x.y', () => '', 'встроенная подсказка', 'docs');
        if (prompts) runner.setPrompts(prompts);
        const agent = new ChatAgent(/** @type {any} */ ({}), 'База.').useMemory(memory).setContextNotice(true).useTools(runner, 5);
        if (prompts) agent.setPrompts(prompts);
        return agent.messages()[0].content;
    };
    const plain = make(null);
    assert.equal(make({}), plain, 'пустые свои — тот же текст');
    assert.ok(plain.includes(DEFAULT_PROMPTS.memory_header) && plain.includes(DEFAULT_PROMPTS.tools));
    const own = make({ memory_header: 'ШАПКА', memory_footer: 'ПОДВАЛ', tools: 'ПРАВИЛА', context: 'КОНТЕКСТ', docs: 'ДОКИ' });
    assert.match(own, /^База\.\n\nШАПКА\n\n# Память\nкарта\n?\n\nПОДВАЛ\nПРАВИЛА\nКОНТЕКСТ\n/);
    assert.ok(!own.includes(DEFAULT_PROMPTS.memory_header) && !own.includes(DEFAULT_PROMPTS.tools));
});

test('картинки в диалоге: живут imageTurns ходов, потом — текст; при нехватке контекста — только текущего хода', async (t) => {
    const { agent } = setup(t);
    const { apiMessages, imageTokens } = await import('../lib/agent/base-agent.js');
    const img = (id) => ({ id, url: `data:image/png;base64,${'A'.repeat(4000)}`, width: 280, height: 140 });
    agent.setImageTurns(2);
    const from = llm.requests.length;
    llm.push({ json: completion('1') }, { json: completion('2') }, { json: completion('3') });
    await agent.ask('первый [Картинка #1]', null, { images: [img(1)] });
    await agent.ask('второй');
    await agent.ask('третий');
    const [r1, r2, r3] = bodies(from);
    const parts = (b) => b.messages.filter((m) => Array.isArray(m.content)).map((m) => m.content[0].text);
    assert.deepEqual(parts(r1), ['первый [Картинка #1]']);
    assert.equal(r1.messages.at(-1).content[1].image_url.url, img(1).url);
    assert.deepEqual(parts(r2), ['первый [Картинка #1]'], 'второй ход — картинка ещё в диалоге');
    assert.deepEqual(parts(r3), [], 'третий — только текст с отметкой');
    assert.ok(r3.messages.some((m) => m.content === 'первый [Картинка #1]'));
    assert.ok(!JSON.stringify(r3).includes('"images"') && !JSON.stringify(r3).includes('synthetic'), 'служебных полей в запросе нет');

    // оценка: токены картинки (10×5 квадратов 28px + 2), base64 в символы не идёт
    const msgs = [{ role: 'user', content: 'x', images: [img(1)] }];
    assert.equal(imageTokens(msgs), 52);
    assert.deepEqual(apiMessages(msgs)[0].content.map((c) => c.type), ['text', 'image_url']);

    // контекст почти полон — картинки прошлых ходов уходят сразу, картинка текущего хода остаётся
    const small = setup(t, { context: 3000 }).agent.setImageTurns(5);
    llm.push({ json: completion('a') }, { json: completion('b') });
    await small.ask('старый', null, { images: [img(2)] });
    const big = { ...img(3), width: 1400, height: 1400 }; // ≈2500 токенов — больше 60% лимита
    const f2 = llm.requests.length;
    await small.ask('новый', null, { images: [big] });
    const [last] = bodies(f2);
    assert.deepEqual(parts(last), ['новый'], 'картинка прошлого хода — отметкой');
});

test('read_image: картинка — следующим сообщением после результата; модель без картинок — только описание', async (t) => {
    const { ImageTools } = await import('../lib/tools/image-tools.js');
    const { ToolFailure } = await import('../lib/tools/failure.js');
    const { agent } = setup(t);
    const runner = /** @type {any} */ (agent)._tools;
    const stored = { id: 7, name: 'a.png', width: 56, height: 28, description: 'Кот.', status: 'done', url: 'data:image/png;base64,QQ==' };
    new ImageTools(agent, { source: { get: (id) => (id === 7 ? stored : null) }, sees: true }).register(runner);
    assert.ok(runner.names().includes('read_image'));
    const from = llm.requests.length;
    llm.push(callsReply(toolCall('c1', 'read_image', { id: 7 })), { json: completion('Вижу кота.') });
    await agent.ask('что на #7?');
    const [, second] = bodies(from);
    const tool = second.messages.find((m) => m.role === 'tool');
    assert.equal(tool.content.split('\n')[0], 'Картинка #7 «a.png», 56×28 — приложена следующим сообщением.');
    const shown = second.messages.at(-1);
    assert.deepEqual([shown.role, shown.content[0].text, shown.content[1].image_url.url], ['user', '[Картинка #7 по запросу read_image]', stored.url]);

    const blind = new ImageTools(agent, { source: { get: () => stored }, sees: false });
    assert.match(blind.read({ id: '7' }), /не понимает картинки — доступно только описание\.\nРаспознано раньше:\nКот\./);
    assert.throws(() => new ImageTools(agent, { source: { get: () => null }, sees: true }).read({ id: '3' }), (e) => e instanceof ToolFailure && /Нет картинки #3/.test(e.message));
});
