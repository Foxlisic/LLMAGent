import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { Client, LlmError, consumeChunk, parseSseLine } from '../lib/llm/index.js';
import { newStreamState } from '../lib/llm/client.js';
import { completion, delta, startMockLlm } from './helpers/mock-llm.js';
import { startSocks5 } from './helpers/socks5.js';

/** @type {Awaited<ReturnType<typeof startMockLlm>>} */
let llm;
before(async () => {
    llm = await startMockLlm({ models: ['first-model', 'second'] });
});
after(() => llm.close());

const client = (extra = {}) => new Client({ base_url: llm.url, model: 'm', timeout: 10, ...extra });
const last = () => llm.requests.at(-1);

test('models() и model(): без имени — первая модель сервера', async () => {
    const c = new Client({ base_url: llm.url + '/' });
    assert.deepEqual(await c.models(), ['first-model', 'second']);
    assert.equal(await c.model(), 'first-model');
    assert.equal(await client().model(), 'm');
});

test('chat(): тело запроса — модель, сообщения, параметры по умолчанию; null отброшены', async () => {
    llm.push({ json: completion('Привет') });
    const c = client({ temperature: 0.2, max_tokens: null, options: { top_p: 0.9 }, api_key: 'k', headers: { 'X-Test': '1' } });
    const r = await c.chat([{ role: 'user', content: 'hi' }], { max_tokens: 50 });
    assert.equal(r.content, 'Привет');
    assert.equal(r.usage.completion_tokens, 3);
    assert.ok(r.seconds >= 0);
    const req = last();
    assert.equal(req.url, '/v1/chat/completions');
    assert.deepEqual(req.body, { model: 'm', messages: [{ role: 'user', content: 'hi' }], temperature: 0.2, top_p: 0.9, max_tokens: 50, stream: false });
    assert.equal(req.headers.authorization, 'Bearer k');
    assert.equal(req.headers['x-test'], '1');
    assert.equal(req.headers['content-type'], 'application/json');
});

test('stream(): текст и размышления кусками, usage, finish', async () => {
    llm.push({ sse: [
        ': keep-alive comment\n\n',
        delta({ reasoning_content: 'хм' }),
        delta({ content: 'При' }),
        delta({ content: 'вет' }, 'stop'),
        { choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } },
    ] });
    const parts = [];
    const r = await client().stream([{ role: 'user', content: 'x' }], (c, t) => {
        parts.push([c, t]);
    });
    assert.equal(r.content, 'Привет');
    assert.equal(r.reasoning, 'хм');
    assert.equal(r.finishReason, 'stop');
    assert.deepEqual(r.usage, { prompt_tokens: 7, completion_tokens: 2 });
    assert.deepEqual(parts, [['', 'хм'], ['При', ''], ['вет', '']]);
    assert.equal(last().body.stream, true);
});

test('stream(): вызовы инструментов склеиваются по index, id из первого куска', async () => {
    llm.push({ sse: [
        delta({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read_', arguments: '{"pa' } }] }),
        delta({ tool_calls: [{ index: 1, id: 'call_b', function: { name: 'list_dir', arguments: '{}' } }] }),
        delta({ tool_calls: [{ index: 0, function: { name: 'file', arguments: 'th":"a.php"}' } }] }, 'tool_calls'),
    ] });
    const r = await client().stream([], () => {});
    assert.equal(r.finishReason, 'tool_calls');
    assert.deepEqual(r.toolCalls, [
        { id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.php"}' } },
        { id: 'call_b', type: 'function', function: { name: 'list_dir', arguments: '{}' } },
    ]);
    assert.deepEqual(r.toMessage().tool_calls?.length, 2);
});

test('stream(): многобайтовый символ и строка SSE, разорванные между кусками', async () => {
    const line = Buffer.from(`data: ${JSON.stringify(delta({ content: 'Ёж 🦔' }, 'stop'))}\r\n\r\n`);
    const cut1 = line.indexOf(Buffer.from('Ё')) + 1; // посреди двухбайтовой «Ё»
    const cut2 = line.indexOf(Buffer.from('🦔')) + 2; // посреди четырёхбайтового эмодзи
    llm.push({ raw: [line.subarray(0, cut1), line.subarray(cut1, cut2), line.subarray(cut2), Buffer.from('data: [DONE]\n\n')], delay: 5 });
    const r = await client().stream([], () => {});
    assert.equal(r.content, 'Ёж 🦔');
});

test('stream(): onDelta → false прерывает ответ (finishReason stopped)', async () => {
    llm.push({ sse: [delta({ content: 'a' }), delta({ content: 'b' }), delta({ content: 'c' })], delay: 30 });
    let n = 0;
    const r = await client().stream([], () => (++n === 2 ? false : undefined));
    assert.equal(r.finishReason, 'stopped');
    assert.equal(r.content, 'ab');
});

test('stream(): AbortSignal (кнопка «Стоп») — ответ с тем, что успело прийти', async () => {
    llm.push({ sse: [delta({ content: 'начало' }), delta({ content: ' конец' })], delay: 300 });
    const ctl = new AbortController();
    const r = await client().stream([], (c) => {
        if (c === 'начало') setTimeout(() => ctl.abort(), 20);
    }, {}, { signal: ctl.signal });
    assert.equal(r.finishReason, 'stopped');
    assert.equal(r.content, 'начало');
});

test('chat(): отменённый запрос — ошибка «прерван»', async () => {
    llm.push({ hang: true });
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 30);
    await assert.rejects(client().chat([], {}, { signal: ctl.signal }), /прерван/);
});

test('stream(): ошибка внутри потока и ошибка HTTP', async () => {
    llm.push({ sse: [delta({ content: 'x' }), { error: { message: 'context overflow' } }] });
    await assert.rejects(client().stream([], () => {}), (e) => e instanceof LlmError && e.message === 'Ошибка в потоке: context overflow');
    llm.push({ status: 500, body: '{"error":"boom"}' });
    await assert.rejects(client().stream([], () => {}), /^LlmError: HTTP 500: \{"error":"boom"\}$/);
    llm.push({ status: 400, body: 'bad' });
    await assert.rejects(client().chat([]), /HTTP 400 POST \/v1\/chat\/completions: bad/);
});

test('chat(): ответ не JSON и error в JSON', async () => {
    llm.push({ raw: [Buffer.from('<html>')] });
    await assert.rejects(client().chat([]), /ответ не JSON/);
    llm.push({ json: { error: { message: 'model not loaded' } } });
    await assert.rejects(client().chat([]), /model not loaded/);
});

test('stream: false в llm.json — stream() делает обычный запрос, ответ одним куском', async () => {
    llm.push({ json: completion('целиком', { reasoning_content: 'r' }) });
    const parts = [];
    const r = await client({ stream: false }).stream([], (c, t) => parts.push([c, t]));
    assert.equal(r.content, 'целиком');
    assert.deepEqual(parts, [['целиком', 'r']]);
    assert.equal(last().body.stream, false);
});

test('сервер недоступен — понятное сообщение', async () => {
    const srv = net.createServer();
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const { port } = /** @type {net.AddressInfo} */ (srv.address());
    await new Promise((r) => srv.close(r));
    await assert.rejects(new Client({ base_url: `http://127.0.0.1:${port}`, model: 'm' }).chat([]),
        /Сервер модели недоступен \(http:\/\/127\.0\.0\.1:\d+\)\. Он запущен\?/);
});

test('таймаут запроса', async () => {
    llm.push({ hang: true });
    await assert.rejects(client({ timeout: 0.2 }).chat([]), /Таймаут запроса к http:\/\/127\.0\.0\.1/);
});

test('SOCKS5-прокси с логином: запрос идёт через прокси, DNS — на стороне прокси (socks5h)', async () => {
    const socks = await startSocks5({ user: 'u', pass: 'p@ss' });
    try {
        llm.push({ sse: [delta({ content: 'через прокси' }, 'stop')] });
        // localhost вместо 127.0.0.1: иначе адрес локальный и удалённый прокси обходится —
        // поэтому прокси объявлен локальным (127.0.0.1), он используется для всех адресов
        const c = new Client({ base_url: `http://localhost:${llm.port}`, model: 'm', proxy: `socks5h://u:p%40ss@127.0.0.1:${socks.port}` });
        const r = await c.stream([], () => {});
        assert.equal(r.content, 'через прокси');
        assert.deepEqual(socks.connects, [{ host: 'localhost', port: llm.port, user: 'u' }]);
        assert.equal(c.proxyShown(), `socks5h://u:***@127.0.0.1:${socks.port}`);
    } finally {
        await socks.close();
    }
});

test('удалённый прокси не используется для локального сервера модели', async () => {
    llm.push({ json: completion('напрямую') });
    const c = new Client({ base_url: llm.url, model: 'm', proxy: 'socks5h://10.255.255.1:1080' });
    assert.equal((await c.chat([])).content, 'напрямую');
});

test('ошибка прокси: в сообщении нет пароля', async () => {
    const srv = net.createServer();
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const { port } = /** @type {net.AddressInfo} */ (srv.address());
    await new Promise((r) => srv.close(r));
    const c = new Client({ base_url: 'http://model.example:8081', model: 'm', proxy: `socks5h://u:secret@127.0.0.1:${port}` });
    await assert.rejects(c.chat([]), (e) => e instanceof LlmError && e.message.includes('u:***@') && !e.message.includes('secret'));
});

test('parseSseLine и consumeChunk отдельно', () => {
    assert.equal(parseSseLine('event: x'), null);
    assert.equal(parseSseLine('data: [DONE]'), null);
    assert.equal(parseSseLine('data: not json'), null);
    assert.deepEqual(parseSseLine('data:{"a":1}'), { a: 1 });
    const st = newStreamState();
    consumeChunk({ choices: [{ delta: { tool_calls: [{ function: { name: 'x', arguments: '{}' } }] } }] }, st, () => {});
    assert.equal(st.tools[0].function.name, 'x', 'без index — следующий по порядку');
    consumeChunk({ error: 'plain' }, st, () => {});
    assert.equal(st.error, 'plain');
});

test('N3: reasoning_effort и бюджет уходят в запрос; setReasoning() меняет следующие запросы; options важнее', async () => {
    const c = new Client({ base_url: llm.url, model: 'm', stream: false, reasoning_effort: 'low', reasoning_budget_tokens: 1024 });
    llm.push({ json: completion('ok') });
    await c.chat([{ role: 'user', content: 'x' }]);
    assert.equal(last().body.reasoning_effort, 'low');
    assert.equal(last().body.reasoning_budget_tokens, 1024);
    assert.equal(c.reasoning(), 'low');
    c.setReasoning('none');
    llm.push({ json: completion('ok') });
    await c.chat([{ role: 'user', content: 'x' }]);
    assert.equal(last().body.reasoning_effort, 'none');
    c.setReasoning(null);
    llm.push({ json: completion('ok') });
    await c.chat([{ role: 'user', content: 'x' }], { reasoning_effort: 'high' });
    assert.equal(last().body.reasoning_effort, 'high', 'параметр запроса (options теста) важнее');
    const plain = new Client({ base_url: llm.url, model: 'm', stream: false, reasoning_budget_tokens: 0 });
    llm.push({ json: completion('ok') });
    await plain.chat([{ role: 'user', content: 'x' }]);
    assert.ok(!('reasoning_effort' in last().body) && !('reasoning_budget_tokens' in last().body), 'не задано — полей нет');
});
