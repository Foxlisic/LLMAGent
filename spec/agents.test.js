// Свои агенты (agents/, lib/agents/registry.js) и агент mindmap: обзор без модели, запуск из консоли
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../config.js';
import { listAgents, pickAgent } from '../lib/agents/registry.js';
import { unwrap } from '../agents/mindmap/index.js';
import { factsText, scanProject } from '../agents/mindmap/scan.js';
import { delta, startMockLlm } from './helpers/mock-llm.js';
import { tmpDir } from './helpers/tmp.js';

const CLI = fileURLToPath(new URL('../cli/locai.js', import.meta.url));

/** @type {Awaited<ReturnType<typeof startMockLlm>>} */
let llm;
before(async () => {
    llm = await startMockLlm({ models: ['mock'] });
});
after(() => llm.close());

/** Маленький проект в духе Laravel */
function fixture(t) {
    const root = tmpDir(t, 'locai-mindmap-');
    const files = {
        'composer.json': '{"name": "acme/shop", "require": {"laravel/framework": "^11.0"}}',
        'README.md': '# Shop\nМагазин.',
        'artisan': '#!/usr/bin/env php\n<?php require __DIR__."/bootstrap/app.php";',
        'public/index.php': '<?php require __DIR__."/../bootstrap/app.php";',
        'routes/web.php': "<?php Route::get('/', [HomeController::class, 'index']);",
        'app/Http/Controllers/HomeController.php': '<?php class HomeController { function index() { return User::all(); } }',
        'app/Models/User.php': '<?php class User {}',
        'vendor/laravel/x.php': '<?php // зависимость',
        'node_modules/x/index.js': '//',
    };
    for (const [f, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        fs.writeFileSync(path.join(root, f), text);
    }
    return root;
}

test('агенты: список из agents/ (agent.json + index.js), выбор по номеру и имени', () => {
    const agents = listAgents(path.join(ROOT, 'agents'));
    assert.deepEqual(agents.map((a) => a.name), ['mindmap']);
    assert.match(agents[0].title, /mindmap/);
    assert.equal(pickAgent(agents, '1')?.name, 'mindmap');
    assert.equal(pickAgent(agents, 'mindmap')?.name, 'mindmap');
    assert.equal(pickAgent(agents, '2'), null);
    assert.deepEqual(listAgents(path.join(ROOT, 'nope')), []);
});

test('mindmap: обзор без модели — языки, точки входа, роутинг, слои; зависимости пропущены', (t) => {
    const f = scanProject(fixture(t));
    assert.equal(f.files, 7);
    assert.deepEqual(f.languages, [{ name: 'PHP', files: 4 }]);
    assert.deepEqual(f.entries.sort(), ['artisan', 'public/index.php']);
    assert.deepEqual(f.routes, ['routes/web.php']);
    assert.deepEqual(f.layers.map((l) => l.path).sort(), ['app/Http/Controllers', 'app/Models']);
    assert.deepEqual(f.manifests.map((m) => m.path).sort(), ['README.md', 'artisan', 'composer.json']);
    const text = factsText(f);
    assert.match(text, /laravel\/framework/);
    assert.ok(!text.includes('node_modules/x'));
    assert.equal(unwrap('```markdown\n# A\nтекст\n```'), '# A\nтекст');
    assert.equal(unwrap('# A'), '# A');
});

test('mindmap из консоли: agents 1 → папка → исследование с инструментами чтения → OVERVIEW.md', async (t) => {
    const root = fixture(t);
    const from = llm.requests.length;
    llm.push(
        { sse: [delta({ tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'read_file', arguments: '{"path":"routes/web.php"}' } }] }, 'tool_calls')] },
        { sse: [delta({ content: '- Laravel; вход public/index.php; маршрут / → HomeController@index → User' }), delta({}, 'stop')] },
        { sse: [delta({ content: '```markdown\n# shop — обзор архитектуры\n## Кратко\nМагазин на Laravel.\n```' }), delta({}, 'stop')] },
    );
    const r = await new Promise((resolve) => {
        const p = spawn(process.execPath, [CLI, 'agents', '1', '--no-think'], {
            env: { ...process.env, LOCAI_BASE_URL: llm.url, LOCAI_MODEL: 'mock', LOCAI_PROXY: '' },
        });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.stderr.on('data', (d) => (out += d));
        p.on('close', (code) => resolve({ code, out }));
        p.stdin.end(`${path.join(root, 'nope')}\n${root}\n`);
    });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Нет такой папки: .*nope/);
    assert.match(r.out, /Обзор: 7 файлов; PHP 4; точки входа: artisan, public\/index\.php/);
    assert.match(r.out, /\[tool\] read_file \{"path":"routes\/web\.php"\}/);
    assert.match(r.out, /Готово: .*OVERVIEW\.md/);
    const overview = fs.readFileSync(path.join(root, 'OVERVIEW.md'), 'utf8');
    assert.match(overview, /^# shop — обзор архитектуры\n## Кратко\nМагазин на Laravel\.\n\n---\n_Составлено агентом mindmap \(LocAI\), \d{4}-\d\d-\d\d\._\n$/);

    const [first, , third] = llm.requests.slice(from).map((x) => x.body);
    assert.match(first.messages[0].content, /^Ты — агент-картограф кода/);
    assert.match(first.messages[1].content, /Кандидаты в точки входа: artisan, public\/index\.php/);
    const names = first.tools.map((x) => x.function.name);
    assert.ok(names.includes('read_file') && names.includes('search'));
    for (const banned of ['memory_update', 'note', 'pandoc_convert', 'sandbox_start', 'show_image']) assert.ok(!names.includes(banned), banned);
    assert.match(third.messages.at(-1).content, /^Теперь напиши итоговый файл OVERVIEW\.md/);

    // уже есть — спросит про перезапись; «n» и пустая папка — отмена
    const again = await new Promise((resolve) => {
        const p = spawn(process.execPath, [CLI, 'agents', 'mindmap'], { env: { ...process.env, LOCAI_BASE_URL: llm.url, LOCAI_MODEL: 'mock' } });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.on('close', (code) => resolve({ code, out }));
        p.stdin.end(`${root}\nn\n\n`);
    });
    assert.equal(again.code, 1);
    assert.match(again.out, /OVERVIEW\.md уже есть — перезаписать\? \(y\/N\)/);
    assert.match(again.out, /Отменено/);
});

test('консоль: agents — список; неизвестный — ошибка', async () => {
    const list = await new Promise((resolve) => {
        const p = spawn(process.execPath, [CLI, 'agents', 'nope'], { env: { ...process.env, LOCAI_BASE_URL: llm.url, LOCAI_MODEL: 'mock' } });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.on('close', (code) => resolve({ code, out }));
        p.stdin.end('');
    });
    assert.equal(list.code, 1);
    assert.match(list.out, /Нет агента «nope»/);
});

test('диалог: /agents → номер → папка → агент работает, потом диалог продолжается', async (t) => {
    const root = fixture(t);
    llm.push(
        { sse: [delta({ content: 'заметки' }), delta({}, 'stop')] },
        { sse: [delta({ content: '# shop — обзор архитектуры' }), delta({}, 'stop')] },
        { sse: [delta({ content: 'снова диалог' }), delta({}, 'stop')] },
    );
    const r = await new Promise((resolve) => {
        const p = spawn(process.execPath, [CLI, '--no-memory', '--no-sandbox'], { env: { ...process.env, LOCAI_BASE_URL: llm.url, LOCAI_MODEL: 'mock', LOCAI_PROXY: '' } });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.stderr.on('data', (d) => (out += d));
        p.on('close', (code) => resolve({ code, out }));
        p.stdin.end(`/agents\n1\n${root}\nпривет\n/exit\n`);
    });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Агенты:\n {2}1\. mindmap/);
    assert.match(r.out, /Готово: .*OVERVIEW\.md/);
    assert.match(r.out, /снова диалог/);
    assert.ok(fs.existsSync(path.join(root, 'OVERVIEW.md')));
});
