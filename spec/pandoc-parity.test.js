// Сверка pandoc_convert с PHP: один сценарий в режимах host и docker (подставные pandoc и docker) —
// одинаковые описание и подсказка, ответы модели, аргументы pandoc и docker run, check() и файлы проекта.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../config.js';
import { PandocTools, ToolRegistry, ToolRunner } from '../lib/tools/index.js';
import { fakeDocker } from './helpers/fake-docker.js';
import { fakePandoc } from './helpers/fake-pandoc.js';
import { HAS_PHP, php } from './helpers/php.js';
import { tmpDir } from './helpers/tmp.js';

const skip = HAS_PHP ? false : 'нет php — сверка с PHP-версией пропущена';
const cfg = loadConfig({ env: {} });

/** [аргументы, режим сбоя подставного pandoc] */
const HOST_CALLS = [
    [{ paths: '../etc/passwd' }],
    [{ paths: '/etc/passwd' }],
    [{ paths: 'docs/../notes.txt' }],
    [{ paths: 'notes.txt' }],
    [{ paths: 'docs' }],
    [{ paths: 'docs/no-such.md' }],
    [{ paths: '' }],
    [{ paths: ' , ,' }],
    [{ paths: 'docs/guide.md,docs/second.md,docs/guide.md,docs/second.md' }],
    [{ paths: 'docs/guide.md', format: 'docx' }],
    [{ paths: 'docs/guide.md', format: 'pdf', output: 'docs/guide.html' }],
    [{ paths: 'docs/guide.md', format: 'html', output: '.git/hooks/x.html' }],
    [{ paths: 'docs/guide.md, docs/second.md', output: 'a.html' }],
    [{ paths: 'docs/guide.md', format: 'html', output: 'docs/link.html' }],
    [{ paths: 'docs/guide.md', format: 'html', output: 'docs/dir.html' }],
    [{ paths: 'docs/guide.md', format: 'html' }],
    [{ paths: 'docs/second.md', format: 'PDF' }],
    [{ paths: 'docs/guide.md, docs/second.md', format: 'html' }],
    [{ paths: 'docs/guide.md', format: 'pdf', output: 'docs/report.pdf' }],
    [{ paths: 'docs/guide.md', format: 'pdf', output: 'docs/report.pdf', overwrite: 1 }],
    [{ paths: 'docs/second.md', format: 'pdf', output: 'docs/report.pdf' }, '1'],
    [{ paths: 'docs/guide.md', format: 'html' }, '124'],
    [{ paths: 'docs/guide.md', format: 'html', output: 'out/new.html' }, 'empty'],
    [{ paths: 'docs/Тест.MD', format: 'html' }],
    [{ paths: 'docs/guide.md', format: 'html', output: 'out/deep/guide.html' }],
    [{ paths: 'docs/exact.md, docs/big.md', format: 'html' }],
    [{ paths: './', format: 'html' }],
];
/** Без PDF-движка: только html */
const NO_ENGINE_CALLS = [
    [{ paths: 'docs/guide.md', format: 'pdf', output: 'x/guide.pdf' }],
    [{ paths: 'docs/guide.md', format: 'html', output: 'x/guide.html' }],
];
const DOCKER_CALLS = [
    [{ paths: 'docs/guide.md', format: 'html' }],
    [{ paths: 'docs/guide.md', format: 'pdf' }],
    [{ paths: 'docs/guide.md', format: 'pdf', output: 'docs/report.pdf', overwrite: '1' }, '1'],
    [{ paths: 'docs/guide.md', format: 'html' }, '124'],
];

/** Проект: исходники, чужой pdf, .git, симлинк и папка с именем результата, стили */
function project(t) {
    const root = fs.realpathSync(tmpDir(t, 'locai-pdproj-'));
    for (const d of ['docs/dir.html', '.git/hooks', 'storage']) fs.mkdirSync(path.join(root, d), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs/guide.md'), '# Гайд\n\nтекст **гайда**\n');
    fs.writeFileSync(path.join(root, 'docs/second.md'), '# Второй\n\nещё текст\n');
    fs.writeFileSync(path.join(root, 'docs/Тест.MD'), '# Тест\n');
    fs.writeFileSync(path.join(root, 'notes.txt'), 'не markdown\n');
    fs.writeFileSync(path.join(root, 'docs/report.pdf'), 'старый pdf');
    fs.writeFileSync(path.join(root, 'storage/pandoc.css'), 'body {} /* CSS-MARKER */\n');
    fs.symlinkSync('../notes.txt', path.join(root, 'docs/link.html'));
    // результат ровно 1024 байта (граница «Б»/«КБ») и побольше
    const head = 'to=html5\ncss=body {} /* CSS-MARKER */\n\ninput='.length;
    fs.writeFileSync(path.join(root, 'docs/exact.md'), 'x'.repeat(1024 - head));
    fs.writeFileSync(path.join(root, 'docs/big.md'), 'y'.repeat(5000));
    return root;
}

/** @param {string} root @param {import('./helpers/fake-pandoc.js')} [_] */
function setups(root, fake, mode) {
    const css = path.join(root, 'storage/pandoc.css');
    return mode === 'host'
        ? [
            { root, opts: { mode: 'host', bin: fake.pandoc, css, pdf_engine: fake.weasyprint, timeout: 10, max_files: 3 }, calls: HOST_CALLS },
            { root, opts: { mode: 'host', bin: fake.pandoc, css: path.join(root, 'nope.css'), pdf_engine: 'no-such-engine' }, calls: NO_ENGINE_CALLS },
        ]
        : [
            { root, opts: { mode: 'docker', css, pdf_engine: 'weasyprint', timeout: 20, docker: { bin: 'docker', image: 'locai/php-sandbox:8.3', memory: '512m', cpus: 1, pids: 128 } }, calls: DOCKER_CALLS },
            { root: path.join(root, 'a,b'), opts: { mode: 'docker', docker: { image: 'locai/php-sandbox:8.3' } }, calls: [[{ paths: 'x.md', format: 'html' }]] },
        ];
}

const PHP_SCENARIO = `use LocAI\\Tools\\{PandocTools, ToolRegistry, ToolRunner};
$registry = new ToolRegistry($config['tools_file'], $config['allowed_commands']);
$res = [];
foreach (json_decode((string) getenv('SCENARIO'), true) as $s) {
    $runner = new ToolRunner($registry, $s['root'], 5);
    $p = new PandocTools($s['root'], $s['opts']);
    $p->register($runner);
    $api = array_values(array_filter($runner->apiTools(), static fn ($t) => $t['function']['name'] === 'pandoc_convert'));
    $out = [];
    foreach ($s['calls'] as $c) {
        putenv('FAKE_PANDOC_FAIL=' . ($c[1] ?? ''));
        $out[] = $runner->run('pandoc_convert', json_encode($c[0], JSON_UNESCAPED_UNICODE), 4000);
    }
    putenv('FAKE_PANDOC_FAIL=');
    $res[] = ['api' => json_encode($api, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES), 'hints' => $runner->hints(),
        'out' => $out, 'check' => $p->check(), 'created' => $p->created()];
}
echo json_encode($res, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);`;

/** То же на Node */
async function nodeScenario(list) {
    const registry = new ToolRegistry(cfg.tools_file, cfg.allowed_commands);
    const res = [];
    for (const s of list) {
        const runner = new ToolRunner(registry, s.root, 5);
        const p = new PandocTools(s.root, s.opts);
        await p.register(runner);
        const api = runner.apiTools().filter((x) => x.function.name === 'pandoc_convert');
        const out = [];
        for (const [args, fail] of s.calls) {
            process.env.FAKE_PANDOC_FAIL = fail ?? '';
            out.push(await runner.run('pandoc_convert', JSON.stringify(args), 4000));
        }
        delete process.env.FAKE_PANDOC_FAIL;
        res.push({ api: JSON.stringify(api), hints: runner.hints(), out, check: await p.check(), created: p.created() });
    }
    return res;
}

/** Файлы проекта: путь → содержимое (симлинки и папки — отметкой) */
function files(root) {
    const list = [];
    const walk = (d) => {
        for (const f of fs.readdirSync(d, { withFileTypes: true })) {
            const full = path.join(d, f.name);
            if (f.isSymbolicLink()) list.push(path.relative(root, full) + ' -> link');
            else if (f.isDirectory()) { list.push(path.relative(root, full) + '/'); walk(full); }
            else list.push(path.relative(root, full) + ': ' + fs.readFileSync(full, 'utf8'));
        }
    };
    walk(root);
    return list.sort();
}

/** Нормализация: корень проекта, временные папки и имена контейнеров, папка подставного pandoc */
function norm(s, root, fake) {
    return String(s).replaceAll(root, 'PROJ').replaceAll(fake, 'FAKE')
        .replace(/locai-pandoc-check-[0-9a-f]{6}/g, 'CHECK').replace(/\/tmp\/locai-pandoc-[0-9a-f]{12}/g, 'OUT')
        .replace(/locai-pandoc-[0-9a-f]{8}/g, 'NAME');
}

for (const mode of ['host', 'docker']) {
    test(`pandoc_convert (${mode}): те же ответы, аргументы pandoc${mode === 'docker' ? ' и docker' : ''} и файлы, что у PHP`, { skip }, async (t) => {
        const run = async (lang) => {
            const root = project(t);
            fs.mkdirSync(path.join(root, 'a,b'));
            fs.writeFileSync(path.join(root, 'a,b/x.md'), '# x');
            const fake = fakePandoc(t);
            const dock = mode === 'docker' ? fakeDocker(t, { FAKE_DOCKER_IMAGE_PATH: fake.bin }) : null;
            const list = setups(root, fake, mode);
            const env = { ...(dock?.env ?? {}), FAKE_PANDOC_LOG: fake.logFile };
            let res;
            if (lang === 'php') {
                res = php(PHP_SCENARIO, { ...env, SCENARIO: JSON.stringify(list) });
            } else {
                const saved = process.env.FAKE_PANDOC_LOG;
                process.env.FAKE_PANDOC_LOG = fake.logFile;
                try {
                    res = await nodeScenario(list);
                } finally {
                    if (saved === undefined) delete process.env.FAKE_PANDOC_LOG;
                    else process.env.FAKE_PANDOC_LOG = saved;
                }
            }
            const n = (x) => norm(x, root, path.dirname(fake.bin));
            return {
                res: res.map((r) => ({ ...r, api: n(r.api), hints: n(r.hints), out: r.out.map(n), check: JSON.parse(n(JSON.stringify(r.check))) })),
                pandoc: fake.log().map((a) => a.map(n)),
                docker: (dock?.log() ?? []).map((e) => e.args.map(n)),
                files: files(root).map(n),
            };
        };
        const P = await run('php');
        const N = await run('node');

        // Сценарий должен реально проходить, а не одинаково ломаться в обеих версиях
        const out = N.res[0].out;
        if (mode === 'host') {
            assert.match(out[15], /^Готово \(pandoc на хосте, формат html\):\n- docs\/guide\.html — \d+ Б \(из docs\/guide\.md\)\nОформление: storage\/pandoc\.css\./);
            assert.match(out[16], /формат pdf\):\n- docs\/second\.pdf/);
            assert.match(out[19], /^Готово.*\n- docs\/report\.pdf/);
            assert.match(out[20], /^Ошибка: pandoc \(код 2\): pandoc: ошибка разбора\nПроверь, что установлен движок PDF/);
            assert.match(out[21], /^Ошибка: pandoc не успел за 10 с: docs\/guide\.md/);
            assert.match(out[22], /^Ошибка: pandoc \(код 0\): pandoc не создал файл/);
            assert.match(out[23], /- docs\/Тест\.html/);
            assert.ok(N.files.includes('docs/guide.html: to=html5\ncss=body {} /* CSS-MARKER */\n\ninput=# Гайд\n\nтекст **гайда**\n'));
            assert.ok(N.files.includes('out/deep/guide.html: to=html5\ncss=body {} /* CSS-MARKER */\n\ninput=# Гайд\n\nтекст **гайда**\n'));
            assert.deepEqual(N.res[0].check.formats, ['pdf', 'html']);
            assert.match(out[25], /- docs\/exact\.html — 1\.0 КБ .*\n- docs\/big\.html — 4\.9 КБ/);
            assert.deepEqual(N.res[1].check.formats, ['html']);
            assert.match(N.res[1].api, /Сейчас доступен только html/);
            assert.match(N.res[1].out[0], /^Ошибка: PDF-движок «no-such-engine» не найден/);
            assert.match(N.res[1].out[1], /^Готово.*\n- x\/guide\.html/);
        } else {
            assert.match(out[0], /^Готово \(pandoc в контейнере, формат html\)/);
            assert.match(out[1], /- docs\/guide\.pdf/);
            assert.match(out[2], /^Ошибка: pandoc \(код 2\): pandoc: ошибка разбора\nПроверка образа/);
            assert.match(out[3], /не успел за 20 с/);
            assert.match(N.res[1].out[0], /^Ошибка: Путь с запятой или кавычкой нельзя смонтировать/);
            assert.equal(N.res[0].check.pandoc, 'pandoc 9.99');
            assert.equal(N.res[0].check.engine_version, 'weasyprint 9.99');
            assert.ok(N.docker.some((a) => a[0] === 'run' && a.includes('/project/docs/guide.md')));
        }
        assert.ok(N.files.includes('docs/report.pdf: старый pdf') === (mode === 'docker'), 'чужой pdf заменён только с overwrite');

        assert.equal(N.res.length, P.res.length);
        N.res.forEach((r, i) => {
            const p = P.res[i];
            assert.equal(r.api, p.api, 'описание pandoc_convert');
            assert.equal(r.hints, p.hints, 'подсказка');
            r.out.forEach((o, j) => assert.equal(o, p.out[j], `вызов ${JSON.stringify(setups('', { pandoc: '', weasyprint: '' }, mode)[i].calls[j])}`));
            assert.deepEqual(r.check, p.check, 'check()');
            assert.deepEqual(r.created, p.created, 'created()');
        });
        assert.deepEqual(N.pandoc, P.pandoc, 'аргументы pandoc');
        assert.deepEqual(N.docker, P.docker, 'вызовы docker');
        assert.deepEqual(N.files, P.files, 'файлы проекта');
    });
}
