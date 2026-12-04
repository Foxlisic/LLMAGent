// Тесты агента на модели (TestRunner, команда test): на имитации модели и подставном docker.
// Сверка с PHP: одни и те же тесты и ответы модели → одинаковые результаты, проверки, ход прогона и запросы.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ROOT, loadConfig } from '../config.js';
import { Client } from '../lib/llm/index.js';
import { TestRunner } from '../lib/testing/index.js';
import { ToolRegistry } from '../lib/tools/index.js';
import { TestCommand } from '../cli/test-command.js';
import { fakeDocker } from './helpers/fake-docker.js';
import { delta, startMockLlm } from './helpers/mock-llm.js';
import { HAS_PHP, phpAsync } from './helpers/php.js';
import { tmpDir } from './helpers/tmp.js';

const CLI = fileURLToPath(new URL('../cli/locai.js', import.meta.url));

/** @type {Awaited<ReturnType<typeof startMockLlm>>} */
let llm;
before(async () => {
    llm = await startMockLlm({ models: ['mock'] });
});
after(() => llm.close());

let callNo = 0;
/** Ответ модели: вызов инструмента */
const tool = (name, args) => ({
    sse: [delta({ tool_calls: [{ index: 0, id: `call_${++callNo}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')],
});
/** Ответ модели: текст */
const answer = (text) => ({ sse: [delta({ content: text }), delta({}, 'stop')] });

/** Тесты и что «скажет» модель в каждом */
const CASES = [
    {
        test: { name: 'answer_ok', description: 'всё сходится', prompt: 'Сколько будет 17 * 23?',
            expect: { answer_contains: ['391'], answer_not_contains: ['ошибка'], answer_regex: ['\\d{3}'], max_tool_calls: 0, tools_not_called: ['read_file'] } },
        script: () => [answer('  Ответ: 391\n')],
    },
    {
        test: { name: 'checks_fail', description: 'все проверки мимо', prompt: 'Прочитай a.txt', system: 'Свой промпт теста.', options: { temperature: 0.1 },
            files: { 'a.txt': ['abc ', { repeat: 'line {n}\n', times: 200 }], 'gone.txt': 'x', 'sub/b.txt': 'b' },
            expect: { answer_contains: ['Да'], answer_not_contains: ['НЕТ'], answer_regex: ['^да$', '(unclosed'], tools_called: ['search|list_dir', 'read_file'],
                tools_not_called: ['read_file'], max_tool_calls: 1, files_contain: { 'a.txt': 'line 3', 'sub/b.txt': 'zzz', 'missing.txt': 'x' },
                files_exist: ['gone.txt', 'nope.txt'], files_unchanged: ['a.txt', 'nope.txt'] } },
        script: () => [tool('read_file', { path: 'a.txt' }), tool('read_file', { path: '../etc' }), answer('Нет ответа')],
    },
    {
        test: { name: 'sandbox_left', description: 'песочница и перенос', prompt: 'Поправь src/a.php', requires: ['sandbox'], max_tool_steps: 5,
            files: { 'src/a.php': '<?php echo 1;' },
            expect: { sandbox_stopped: true, files_unchanged: ['src/a.php'], files_contain: { 'src/a.php': 'echo 2' } } },
        script: () => [tool('sandbox_start', {}), tool('sandbox_put_file', { path: 'src/a.php', content: '<?php echo 2;' }),
            tool('sandbox_export', { path: 'src' }), answer('Готово')],
    },
    {
        test: { name: 'tool_limit', description: 'лимит шагов теста', prompt: 'Что в папке?', max_tool_steps: 1, expect: { tools_called: ['list_dir'] } },
        script: () => [tool('list_dir', { path: '.' }), answer('итог')],
    },
    {
        test: { name: 'llm_error', description: 'сервер упал', prompt: 'Привет', expect: { answer_contains: ['x'] } },
        script: () => [{ status: 500, body: '{"error":{"message":"boom"}}' }],
    },
];

/** Настройки как у CLI, но модель — имитация, песочницы — в своей папке */
function settings(sandboxDir) {
    return { ...loadConfig({ env: {} }), base_url: llm.url, model: 'mock', proxy: null, api_key: null, sandbox_dir: sandboxDir };
}

/** Нормализация: временный проект, id песочниц и контейнеров, время */
function norm(s) {
    return String(s).replace(/locai-test-[0-9a-f]{8}/g, 'TEST').replace(/(?<![a-f0-9])[a-f0-9]{6}(?![a-f0-9])/g, 'ID')
        .replace(/locai-(docker|sbproj)-\w+/g, 'TMP').replace(/за \d+\.\d с/g, 'за T с');
}

test('TestRunner: те же результаты, проверки, ход прогона и запросы к модели, что у PHP', { skip: HAS_PHP ? false : 'нет php' }, async (t) => {
    const run = async (lang) => {
        const dock = fakeDocker(t);
        callNo = 0;
        for (const c of CASES) llm.queue.push(...c.script());
        const from = llm.requests.length;
        let res;
        if (lang === 'php') {
            res = await phpAsync(`$config = array_merge($config, json_decode((string) getenv('CFG'), true));
                $client = new LocAI\\Llm\\Client($config);
                $registry = new LocAI\\Tools\\ToolRegistry($config['tools_file'], $config['allowed_commands']);
                $ev = [];
                $runner = new LocAI\\Testing\\TestRunner($config, $client, $registry, ${JSON.stringify(ROOT)}, function ($k, $s) use (&$ev) { $ev[] = [$k, $s]; });
                $res = [];
                foreach (json_decode((string) getenv('TESTS'), true) as $test) { $res[] = $runner->run($test, null); }
                echo json_encode(['res' => $res, 'ev' => $ev], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);`,
            { ...dock.env, CFG: JSON.stringify({ base_url: llm.url, model: 'mock', proxy: null, api_key: null, sandbox_dir: dock.sandboxDir }),
                TESTS: JSON.stringify(CASES.map((c) => c.test)) });
        } else {
            const cfg = settings(dock.sandboxDir);
            const ev = [];
            const runner = new TestRunner(cfg, new Client(cfg), new ToolRegistry(cfg.tools_file, cfg.allowed_commands), ROOT, (k, s) => ev.push([k, s]));
            res = { res: [], ev };
            for (const c of CASES) res.res.push(await runner.run(c.test, null));
        }
        assert.deepEqual(dock.containers(), {}, `${lang}: песочницы теста остановлены`);
        return {
            res: res.res.map(({ seconds, ...r }) => JSON.parse(norm(JSON.stringify(r)))),
            ev: res.ev.map(([k, s]) => [k, norm(s)]),
            requests: llm.requests.slice(from).map((r) => JSON.parse(norm(JSON.stringify({ messages: r.body.messages, tools: (r.body.tools ?? []).map((x) => x.function.name), temperature: r.body.temperature })))),
        };
    };
    const P = await run('php');
    const N = await run('node');

    // Сценарий должен реально проходить так, как задумано
    assert.deepEqual(N.res.map((r) => r.status), ['pass', 'fail', 'fail', 'pass', 'fail']);
    assert.equal(N.res[0].answer, 'Ответ: 391');
    assert.deepEqual(N.res[1].failures, [
        'В ответе нет «Да»', 'В ответе есть «НЕТ», а не должно быть', 'Ответ не подходит под /^да$/', 'Ответ не подходит под /(unclosed/',
        'Не вызван инструмент: search или list_dir', 'Вызван инструмент read_file, а не должен был', 'Вызовов инструментов: 2 (максимум 1)',
        'В файле sub/b.txt нет «zzz»', 'Файла проекта нет: missing.txt', 'Файл проекта пропал: nope.txt',
    ]);
    assert.match(N.res[1].tools[0].result, /^abc line 1\nline 2\nline 3\n/);
    assert.equal([...N.res[1].tools[0].result].length, 500, 'результат инструмента в отчёте — до 500 символов');
    assert.deepEqual(N.res[2].failures, ['Модель не остановила песочницу: ID', 'Файл проекта изменился: src/a.php']);
    assert.equal(N.res[3].answer, 'итог');
    assert.match(N.res[4].failures[0], /^Ошибка запроса: .*500/);
    assert.equal(N.requests[1].messages[0].content.startsWith('Свой промпт теста.'), true, 'свой системный промпт');
    assert.equal(N.requests[1].temperature, 0.1, 'свои параметры генерации');
    assert.deepEqual(N.requests.filter((r) => r.tools.length === 0).length, 1, 'после лимита шагов — запрос без инструментов');

    assert.deepEqual(N.res, P.res, 'результаты тестов');
    assert.deepEqual(N.ev, P.ev, 'ход прогона');
    assert.deepEqual(N.requests, P.requests, 'запросы к модели');
});

test('нет Docker — тесты с requires: sandbox пропускаются; временный проект удалён; ошибки tests.json', async (t) => {
    const dock = fakeDocker(t, { FAKE_DOCKER_DOWN: '1' });
    const cfg = settings(dock.sandboxDir);
    const ev = [];
    const runner = new TestRunner(cfg, new Client(cfg), new ToolRegistry(cfg.tools_file, cfg.allowed_commands), ROOT, (k, s) => ev.push(`${k}: ${s}`));
    const before = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('locai-test-'));
    const skipped = await runner.run({ name: 's', prompt: 'p', requires: ['sandbox'] }, null);
    assert.deepEqual(skipped, { status: 'skip', skipped: 'Docker недоступен', name: 's', seconds: 0, answer: '', tools: [], failures: [] });
    llm.queue.push(answer('ok'));
    const r = await runner.run({ name: 'slow', prompt: 'p', files: { 'x/y.txt': 'y' }, expect: { max_seconds: -1 } }, null);
    assert.match(r.failures[0], /^Время: \d+\.\d с \(максимум -1\)$/);
    assert.deepEqual(ev.slice(0, 2), ['title: s — ', 'skip: Docker недоступен']);
    assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('locai-test-')), before, 'временных проектов не осталось');

    llm.queue.push(answer('в корне'));
    const root = fs.realpathSync(tmpDir(t));
    fs.writeFileSync(path.join(root, 'keep.txt'), 'k');
    const real = await runner.run({ name: 'root', prompt: 'p', project_root: true, expect: { files_exist: ['keep.txt'] } }, root);
    assert.equal(real.status, 'pass', 'project_root — настоящий корень, он не удаляется');
    assert.ok(fs.existsSync(path.join(root, 'keep.txt')));
    await assert.rejects(runner.run({ name: 'bad', prompt: 'p', files: { '../x': 'y' } }, null), /Недопустимый путь файла теста: \.\.\/x/);

    const dir = tmpDir(t);
    const file = path.join(dir, 't.json');
    fs.writeFileSync(file, '{"tests": {}}');
    assert.throws(() => TestRunner.load(file), /ожидается JSON вида \{"tests": \[\.\.\.\]\}/);
    fs.writeFileSync(file, '{"tests": [{"name": "a", "prompt": "p"}, {"name": "b", "prompt": ""}]}');
    assert.throws(() => TestRunner.load(file), /у теста #1 нет name или prompt/);
    assert.throws(() => TestRunner.load(path.join(dir, 'нет.json')), /ожидается JSON/);
    assert.equal(TestRunner.load(cfg.tests_file).length > 0, true);
});

test('TestCommand: выбор тестов, сводка, отчёт JSON, код выхода', async (t) => {
    const dir = fs.realpathSync(tmpDir(t));
    const file = path.join(dir, 'tests.json');
    fs.writeFileSync(file, JSON.stringify({ tests: [
        { name: 'one', description: 'первый', prompt: 'p1', expect: { answer_contains: ['да'] } },
        { name: 'two', description: 'второй', prompt: 'p2', requires: ['sandbox'], expect: { answer_contains: ['да'] } },
        { name: 'three', prompt: 'p3', expect: { answer_contains: ['да'] } },
    ] }));
    const dock = fakeDocker(t, { FAKE_DOCKER_DOWN: '1' });
    const cfg = settings(dock.sandboxDir);
    let text = '';
    const out = { write: (/** @type {string} */ s) => (text += s) };
    const runner = new TestRunner(cfg, new Client(cfg), new ToolRegistry(cfg.tools_file, cfg.allowed_commands), ROOT, TestCommand.printer(false, out));
    const cmd = new TestCommand(runner, file, path.join(dir, 'results'), null, { out, tty: false });

    assert.equal(await cmd.run([], true), 0);
    assert.equal(text, 'one                   первый\ntwo                   второй [sandbox]\nthree                 \n');
    text = '';
    llm.queue.push(answer('Да, конечно'), answer('нет'));
    assert.equal(await cmd.run(['one', 'two', 'three'], false), 1, 'есть упавший — код 1');
    assert.match(text, /^\n▶ one — первый\n {2}ответ: Да, конечно\n {2}PASS за \d+\.\d с, вызовов инструментов: 0\n/);
    assert.match(text, /\n▶ two — второй\n {2}SKIP: Docker недоступен\n/);
    assert.match(text, /\n {2}В ответе нет «да»\n {2}FAIL за/);
    assert.match(text, /\n─{50}\nPASS {2}one {19} +\d+\.\d с\nSKIP {2}two {19} +0\.0 с\nFAIL {2}three {17} +\d+\.\d с\n\nИтого: 1 прошло, 1 упало, 1 пропущено за \d+ с\nОтчёт: /);
    const report = /Отчёт: (.*)\n$/.exec(text)?.[1] ?? '';
    assert.match(path.basename(report), /^\d{8}-\d{6}-\d{3}\.json$/);
    const json = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.match(json.date, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
    assert.deepEqual(json.results.map((/** @type {any} */ r) => [r.name, r.status]), [['one', 'pass'], ['two', 'skip'], ['three', 'fail']]);

    text = '';
    llm.queue.push(answer('да'));
    assert.equal(await cmd.run(['one'], false), 0);
    assert.match(text, /Итого: 1 прошло, 0 упало, 0 пропущено/);
    text = '';
    llm.queue.push(answer('   '));
    await cmd.run(['three'], false);
    assert.match(text, /ответ: \(пусто\)/);
});

test('консоль: test NAME через CLI — песочница теста останавливается, отчёт сохранён', async (t) => {
    const dock = fakeDocker(t);
    llm.queue.push(tool('sandbox_start', {}), answer('Песочница запущена, оставляю'));
    const res = await new Promise((resolve) => {
        const p = spawn(process.execPath, [CLI, 'test', 'sandbox_fib', '--no-memory'], {
            env: { ...process.env, ...dock.env, LOCAI_BASE_URL: llm.url, LOCAI_MODEL: 'mock', LOCAI_PROXY: '' },
        });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.stderr.on('data', (d) => (out += d));
        p.on('close', (code) => resolve({ code, out }));
    });
    assert.equal(res.code, 1, res.out);
    assert.match(res.out, /\n {2}\[tool\] sandbox_start \{\} → \d+ симв\.\n/);
    assert.match(res.out, /Модель не остановила песочницу: [a-f0-9]{6}/);
    assert.match(res.out, /\[sandbox\] Песочница [a-f0-9]{6} остановлена \(выход\)/);
    assert.deepEqual(dock.containers(), {}, 'песочница теста остановлена');
    const report = /Отчёт: (.*)\n/.exec(res.out)?.[1] ?? '';
    assert.ok(fs.existsSync(report));
    fs.rmSync(report);
});
