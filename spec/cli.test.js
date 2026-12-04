import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatStats, parseArgs } from '../cli/output.js';
import { Response } from '../lib/llm/index.js';
import { delta, startMockLlm } from './helpers/mock-llm.js';

const CLI = fileURLToPath(new URL('../cli/locai.js', import.meta.url));

/** @type {Awaited<ReturnType<typeof startMockLlm>>} */
let llm;
before(async () => {
    llm = await startMockLlm({ models: ['srv-a', 'srv-b'] });
});
after(() => llm.close());

/**
 * @param {string[]} args
 * @param {Record<string, string>} [env]
 * @param {string} [input]
 */
function run(args, env = {}, input = '') {
    return new Promise((resolve) => {
        const p = spawn(process.execPath, [CLI, ...args], {
            env: { ...process.env, LOCAI_BASE_URL: llm.url, LOCAI_MODEL: 'mock', LOCAI_PROXY: '', ...env },
        });
        let out = '';
        let err = '';
        p.stdout.on('data', (d) => (out += d));
        p.stderr.on('data', (d) => (err += d));
        p.on('close', (code) => resolve({ code, out, err }));
        p.stdin.end(input);
    });
}

test('один вопрос: ответ потоком, размышления с пометкой, строка статистики', async () => {
    llm.push({ sse: [delta({ reasoning_content: 'хм' }), delta({ content: 'Привет!' }, 'stop'),
        { choices: [], usage: { prompt_tokens: 12, completion_tokens: 4 } }] });
    const r = await run(['--no-tools', '--no-memory', 'как', 'дела?']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^\[memory\] Память проекта отключена \(--no-memory\)\n\[думает\] хм\nПривет!\n\[\d+\.\d с · finish: stop · токены: 12 → 4 · [\d.]+ ток\/с · контекст ~\d+ \/ \d+\]\n$/);
    const body = llm.requests.at(-1).body;
    assert.deepEqual(body.messages, [
        { role: 'system', content: 'Ты полезный ассистент. Отвечай на русском, по делу.' },
        { role: 'user', content: 'как дела?' },
    ]);
    assert.equal(body.model, 'mock');
});

test('--no-think скрывает размышления', async () => {
    llm.push({ sse: [delta({ reasoning_content: 'секрет' }), delta({ content: 'ok' }, 'stop')] });
    const r = await run(['--no-think', '--no-tools', '--no-memory', 'q']);
    assert.ok(!r.out.includes('секрет') && r.out.includes('\nok\n'), r.out);
});

test('диалог: история между вопросами, /reset, /exit', async () => {
    llm.push({ sse: [delta({ content: 'A1' }, 'stop')] }, { sse: [delta({ content: 'A2' }, 'stop')] }, { sse: [delta({ content: 'A3' }, 'stop')] });
    const before = llm.requests.length;
    const r = await run([], {}, 'первый\nвторой\n/reset\nтретий\n/exit\n');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Модель: \S+ \(mock\)/);
    const bodies = llm.requests.slice(before).map((q) => q.body.messages.map((m) => m.content));
    assert.equal(bodies.length, 3);
    assert.deepEqual(bodies[1].slice(1), ['первый', 'A1', 'второй']);
    assert.deepEqual(bodies[2].slice(1), ['третий'], '/reset очистил историю');
    assert.match(r.out, /История очищена/);
});

test('ошибка модели в диалоге не завершает его, вопрос не остаётся в истории', async () => {
    llm.push({ status: 500, body: 'down' }, { sse: [delta({ content: 'ok' }, 'stop')] });
    const before = llm.requests.length;
    const r = await run([], {}, 'упадёт\nснова\n');
    assert.match(r.out, /Ошибка: HTTP 500: down/);
    const second = llm.requests.slice(before)[1].body.messages.map((m) => m.content);
    assert.deepEqual(second.slice(1), ['снова']);
});

test('Ctrl+C во время ответа прерывает ответ, а не программу', async () => {
    llm.push({ sse: [delta({ content: 'часть' }), delta({ content: ' хвост' }, 'stop')], delay: 400 });
    const p = spawn(process.execPath, [CLI, '--no-tools', '--no-memory', 'долгий вопрос'], {
        env: { ...process.env, LOCAI_BASE_URL: llm.url, LOCAI_MODEL: 'mock', LOCAI_PROXY: '' },
    });
    let out = '';
    let sent = false;
    p.stdout.on('data', (d) => {
        out += d;
        if (!sent && out.includes('часть')) {
            sent = true;
            p.kill('SIGINT');
        }
    });
    const code = await new Promise((r) => p.on('close', r));
    assert.equal(code, 0);
    assert.match(out, /\nчасть\n\[[\d.]+ с · finish: stopped · контекст ~\d+ \/ \d+\]\n$/);
});

test('агент в консоли: память проекта, вызов инструмента, строка [tool]', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'locai-cli-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, 'MEMORY.md'), '# Память\n\nТестовый проект.\n');
    fs.writeFileSync(path.join(root, 'hello.txt'), 'привет из файла\n');
    llm.push({ sse: [delta({ tool_calls: [{ index: 0, id: 't1', function: { name: 'read_file', arguments: '{"path":"hello.txt"}' } }] }, 'tool_calls')] },
        { sse: [delta({ content: 'В файле: привет' }, 'stop')] });
    const before = llm.requests.length;
    const r = await run([`--root=${root}`, 'что в hello.txt?']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^\[memory\] Память проекта загружена: .*MEMORY\.md — 47 Б, ~\d+ токенов в системном промпте\n/);
    assert.match(r.out, /\n\[tool\] read_file \{"path":"hello\.txt"\} → 16 симв\.\nВ файле: привет\n\[/);
    const [first, second] = llm.requests.slice(before).map((q) => q.body);
    assert.match(first.messages[0].content, /Тестовый проект\.[\s\S]*У тебя есть инструменты/);
    assert.ok(first.tools.length > 5);
    assert.match(second.messages.at(-1).content, /^привет из файла\n\n\n\[контекст: занято \d+% \(≈\d+ из 102400 токенов\)\]$/,
        'к результату инструмента дописан занятый контекст (N2)');
    assert.match(first.messages[0].content, /После результатов инструментов приходит строка \[контекст: занято N%/);
});

test('N3: уровень рассуждений — из llm.json, флаг --reasoning, /think в диалоге; неверный — ошибка', async () => {
    llm.push({ sse: [delta({ content: 'a' }, 'stop')] });
    await run(['--no-tools', '--no-memory', 'q']);
    assert.equal(llm.requests.at(-1).body.reasoning_effort, 'high', 'strata в storage/llm.json: reasoning_effort high');

    llm.push({ sse: [delta({ content: 'b' }, 'stop')] });
    await run(['--no-tools', '--no-memory', '--reasoning=none', 'q']);
    assert.equal(llm.requests.at(-1).body.reasoning_effort, 'none', 'флаг важнее llm.json');

    const bad = await run(['--no-tools', '--no-memory', '--reasoning=turbo', 'q']);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /--reasoning: уровень рассуждений «turbo» неизвестен\. Можно: none, minimal, low, medium, high, xhigh/);

    llm.push({ sse: [delta({ content: 'c' }, 'stop')] }, { sse: [delta({ content: 'd' }, 'stop')] }, { sse: [delta({ content: 'e' }, 'stop')] });
    const from = llm.requests.length;
    const r = await run(['--no-tools', '--no-memory'], {}, '/think\n/think low\nq1\n/think nope\n/think default\nq2\n/think none\nq3\n/exit\n');
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^Модель: strata \(mock\), рассуждения: high\./);
    assert.match(r.out, /Рассуждения: high\. Сменить: \/think none\|minimal\|low\|medium\|high\|xhigh\|default\n/);
    assert.match(r.out, /Рассуждения: low\n/);
    assert.match(r.out, /\/think: уровень рассуждений «nope» неизвестен/);
    const efforts = llm.requests.slice(from).filter((x) => x.url === '/v1/chat/completions').map((x) => x.body.reasoning_effort);
    assert.deepEqual(efforts, ['low', 'high', 'none'], '/think default возвращает уровень модели из llm.json');
});

test('--models — список моделей сервера', async () => {
    const r = await run(['--models']);
    assert.equal(r.out, 'srv-a\nsrv-b\n');
});

test('llm: список из storage/llm.json, пароль прокси скрыт', async () => {
    const r = await run(['llm']);
    assert.equal(r.code, 0);
    assert.match(r.out, /^\* /m, 'выбранная помечена');
    assert.match(r.out, /Разово другая модель: --model=NAME/);
    assert.match(r.out, /\* strata\n[^\n]*\n[^\n]*\n {4}рассуждения: high\n/, 'уровень рассуждений модели виден в списке');
    assert.ok(!/:[^*\s@]+@/.test(r.out.split('\n').filter((l) => l.includes('прокси')).join('\n')));
});

test('test --list — тесты агента из storage/tests.json', async () => {
    const r = await run(['test', '--list']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^chat_basic {12}Простой ответ без инструментов\n/);
    assert.match(r.out, /\nsandbox_fib {11}\S.*\[sandbox\]\n/);
    const bad = await run(['test', 'no_such_test']);
    assert.deepEqual([bad.code, bad.out], [1, 'Нет тестов: no_such_test\n']);
});

test('сервер недоступен — ошибка и код 1', async () => {
    const r = await run(['q'], { LOCAI_BASE_URL: 'http://127.0.0.1:1' });
    assert.equal(r.code, 1);
    assert.match(r.err, /^Ошибка: Сервер модели недоступен/);
});

test('parseArgs и formatStats', () => {
    assert.deepEqual(parseArgs(['--model=x', 'a', '--no-think', 'b']), { flags: { model: 'x', 'no-think': true }, args: ['a', 'b'] });
    const r = new Response({ finishReason: 'stop', seconds: 2, usage: { prompt_tokens: 1, completion_tokens: 10 } });
    assert.equal(formatStats(r, 100, 1000, 50), '[2.0 с · finish: stop · токены: 1 → 10 · 5.0 ток/с · контекст ~100 / 1000 · сжато −50 симв.]');
    assert.equal(formatStats(new Response({ seconds: 0.04 })), '[0.0 с · finish: —]');
});
