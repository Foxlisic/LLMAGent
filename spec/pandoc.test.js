// pandoc_convert на подставных pandoc и docker: перенос test/pandoc_tool.php (режим host) и
// test/pandoc_docker.php (режим docker) — правила, изоляция docker run, уборка, консоль `pandoc check`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ROOT, loadConfig } from '../config.js';
import { SandboxManager } from '../lib/sandbox/index.js';
import { HANDLERS, PandocTools, ToolRegistry, ToolRunner } from '../lib/tools/index.js';
import { fakeDocker } from './helpers/fake-docker.js';
import { fakePandoc } from './helpers/fake-pandoc.js';
import { tmpDir } from './helpers/tmp.js';

const cfg = loadConfig({ env: {} });
const CLI = fileURLToPath(new URL('../cli/locai.js', import.meta.url));
const registry = () => new ToolRegistry(cfg.tools_file, cfg.allowed_commands);

function project(t) {
    const root = fs.realpathSync(tmpDir(t, 'locai-pdtest-'));
    for (const d of ['docs', '.git/hooks', 'storage']) fs.mkdirSync(path.join(root, d), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs/guide.md'), '# Гайд\n\nтекст **гайда**\n');
    fs.writeFileSync(path.join(root, 'docs/second.md'), '# Второй\n');
    fs.writeFileSync(path.join(root, 'docs/report.pdf'), 'старый pdf');
    fs.writeFileSync(path.join(root, 'storage/pandoc.css'), 'body {} /* CSS-MARKER */\n');
    return root;
}

/** Временных файлов рядом с результатами и папок результата в /tmp не осталось */
function clean(root) {
    const tmpFiles = fs.readdirSync(root, { recursive: true }).filter((f) => String(f).endsWith('.tmp'));
    return tmpFiles.length === 0;
}
const tempDirs = () => fs.readdirSync(os.tmpdir()).filter((d) => /^locai-pandoc-[0-9a-f]{12}$/.test(d)).sort();

/**
 * Своя временная папка (TMPDIR) на тест: папки результата pandoc появляются только в ней, параллельные файлы
 * тестов (pandoc-golden) свои создают в другом месте — сравнение «до/после» не ловит чужие.
 * @param {import('node:test').TestContext} t
 */
function ownTmp(t) {
    const dir = fs.realpathSync(tmpDir(t, 'locai-pdtmp-'));
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = dir;
    t.after(() => {
        if (saved === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = saved;
    });
}

/** @param {ToolRunner} runner */
const caller = (runner) => (/** @type {object} */ args) => runner.run('pandoc_convert', JSON.stringify(args), 4000);

/** Подставной pandoc: FAKE_PANDOC_LOG на время теста */
function withPandoc(t) {
    const fake = fakePandoc(t);
    const saved = process.env.FAKE_PANDOC_LOG;
    process.env.FAKE_PANDOC_LOG = fake.logFile;
    t.after(() => {
        if (saved === undefined) delete process.env.FAKE_PANDOC_LOG;
        else process.env.FAKE_PANDOC_LOG = saved;
        delete process.env.FAKE_PANDOC_FAIL;
    });
    return fake;
}

test('реестр: pandoc_convert привязан к pandoc.convert, своих стилей, движка и аргументов модель не передаёт', () => {
    const r = registry();
    const tool = r.get('pandoc_convert');
    assert.equal(tool?.handler, 'pandoc.convert');
    assert.ok(HANDLERS.includes('pandoc.convert'));
    for (const p of ['css', 'engine', 'command']) assert.equal(tool?.params?.[p], undefined, p);
    assert.notDeepEqual(r.validate({ name: 'pandoc_convert', description: 'x', handler: 'pandoc.convert' }), []);
    assert.notDeepEqual(r.validate({ name: 'bad_tool', description: 'x', handler: 'pandoc.evil' }), []);
});

test('host: без pandoc инструмента у модели нет; с pandoc — честное описание и подсказка', async (t) => {
    const root = project(t);
    const fake = withPandoc(t);
    const css = path.join(root, 'storage/pandoc.css');
    const runner = new ToolRunner(registry(), root, 5);
    const quiet = new PandocTools(root, { mode: 'host', bin: path.join(fake.bin, 'no-such-pandoc'), css });
    assert.equal(await quiet.available(), false);
    await quiet.register(runner);
    assert.ok(!runner.names().includes('pandoc_convert'));

    await new PandocTools(root, { mode: 'host', bin: fake.pandoc, css, pdf_engine: fake.weasyprint }).register(runner);
    assert.ok(runner.names().includes('pandoc_convert'));
    const desc = runner.apiTools().find((x) => x.function.name === 'pandoc_convert')?.function.description ?? '';
    assert.match(desc, /pdf/);
    assert.match(desc, /html/);
    for (const f of ['docx', 'epub', 'latex', 'doc', 'odt', 'rtf']) assert.doesNotMatch(desc, new RegExp(`\\b${f}\\b`, 'i'), f);
    assert.match(desc, /явной просьбе/);
    assert.match(desc, /storage\/pandoc\.css/);
    assert.match(runner.hints(), /pandoc_convert/);
    assert.throws(() => new PandocTools('/нет/такой'), /Корень проекта не найден/);
});

test('host: отказы до запуска pandoc, аргументы pandoc, перезапись, сбой не портит файл, уборка', async (t) => {
    const root = project(t);
    const fake = withPandoc(t);
    const runner = new ToolRunner(registry(), root, 5);
    const tools = new PandocTools(root, { mode: 'host', bin: fake.pandoc, css: path.join(root, 'storage/pandoc.css'), pdf_engine: fake.weasyprint, timeout: 10 });
    await tools.register(runner);
    const call = caller(runner);
    ownTmp(t);
    const before = tempDirs();

    for (const args of [{ paths: '../x.md' }, { paths: '/etc/passwd' }, { paths: 'docs' }, { paths: 'docs/guide.md', format: 'epub' },
        { paths: 'docs/guide.md', format: 'html', output: '../o.html' }, { paths: 'docs/guide.md', format: 'html', output: '.git/x.html' }]) {
        assert.match(await call(args), /^Ошибка/, JSON.stringify(args));
    }
    assert.deepEqual(fake.log(), [], 'до отклонённых вызовов pandoc не запускался');

    const api = JSON.stringify(runner.apiTools());
    assert.match(await call({ paths: 'docs/guide.md', format: 'html' }), /^Готово \(pandoc на хосте/);
    const argv = fake.log()[0];
    assert.ok(argv.includes('--standalone') && argv.includes('--embed-resources'), 'самодостаточный html');
    assert.ok(argv.includes(`--resource-path=${root}/docs`) && argv.includes(`--css=${root}/storage/pandoc.css`));
    assert.ok(argv.includes('--from=markdown') && argv.includes('--to=html5') && argv.at(-1) === `${root}/docs/guide.md`);
    assert.match(fs.readFileSync(path.join(root, 'docs/guide.html'), 'utf8'), /CSS-MARKER[\s\S]*Гайд/);

    await call({ paths: 'docs/second.md' });
    assert.ok(fake.log()[1].includes(`--pdf-engine=${fake.weasyprint}`), 'pdf по умолчанию, движок из настроек');
    assert.doesNotMatch(await call({ paths: 'docs/guide.md', format: 'html' }), /уже есть/, 'свой результат обновляется без overwrite');
    assert.match(await call({ paths: 'docs/guide.md', output: 'docs/report.pdf', overwrite: 0 }), /уже есть в проекте.*overwrite=1/);

    process.env.FAKE_PANDOC_FAIL = '1';
    assert.match(await call({ paths: 'docs/guide.md', output: 'docs/report.pdf', overwrite: 1 }), /pandoc \(код 2\)/);
    assert.equal(fs.readFileSync(path.join(root, 'docs/report.pdf'), 'utf8'), 'старый pdf', 'сбой не испортил файл');
    process.env.FAKE_PANDOC_FAIL = '';
    assert.match(await call({ paths: 'docs/guide.md', output: 'docs/report.pdf', overwrite: 1 }), /^Готово/);
    assert.match(fs.readFileSync(path.join(root, 'docs/report.pdf'), 'utf8'), /^to=pdf/);
    assert.deepEqual(tools.created().sort(), ['docs/guide.html', 'docs/report.pdf', 'docs/second.pdf']);

    fs.renameSync(fake.pandoc, fake.pandoc + '.moved');
    assert.match(await call({ paths: 'docs/second.md', format: 'html' }), /^Ошибка: pandoc не установлен на хосте/);
    fs.renameSync(fake.pandoc + '.moved', fake.pandoc);

    assert.equal(JSON.stringify(runner.apiTools()), api, 'описание инструментов не меняется между вызовами');
    assert.ok(clean(root), 'временных файлов в проекте нет');
    assert.deepEqual(tempDirs(), before, 'временные папки результата удалены');
});

test('host: check() — версии, форматы, стили; без движка — только html', async (t) => {
    const root = project(t);
    const fake = withPandoc(t);
    const css = path.join(root, 'storage/pandoc.css');
    const ok = await new PandocTools(root, { mode: 'host', bin: fake.pandoc, css, pdf_engine: fake.weasyprint, timeout: 10, max_files: 4 }).check();
    assert.deepEqual(ok, { mode: 'host', image: '', docker: null, bin: fake.pandoc, pandoc: 'pandoc 9.99', engine: fake.weasyprint,
        engine_version: 'weasyprint 9.99', css, css_ok: true, formats: ['pdf', 'html'], timeout: 10, max_files: 4 });
    const noEngine = new PandocTools(root, { mode: 'host', bin: fake.pandoc, css: path.join(root, 'nope.css'), pdf_engine: 'no-such-engine' });
    assert.equal(noEngine.engineReady(), false);
    const c = await noEngine.check();
    assert.deepEqual([c.formats, c.css_ok], [['html'], false]);
    assert.match(noEngine.description(), /Сейчас доступен только html: PDF-движок no-such-engine на хосте не найден/);
    assert.match(noEngine.description(), /Свои стили не заданы \(файл .*nope\.css не найден\)/);
    assert.deepEqual((await new PandocTools(root, { mode: 'host', bin: 'no-such-pandoc' }).check()).formats, []);
    assert.equal(new PandocTools(root, { mode: 'host', bin: fake.pandoc, pdf_engine: '' }).engineReady(), true, 'пустой движок — движок pandoc');
});

test('docker: образ и лимиты из docker.json; без образа — ошибка настроек или инструмента нет', async (t) => {
    const so = PandocTools.sandboxOptions(new SandboxManager(cfg.docker_file, ROOT, cfg.sandbox_dir));
    assert.match(so.image, /^locai\/php-sandbox:/);
    assert.ok(so.memory !== '' && so.pids > 0 && so.bin === 'docker');
    const root = project(t);
    assert.throws(() => new PandocTools(root, { mode: 'docker' }), /не задан образ/);

    fakeDocker(t, { FAKE_DOCKER_NO_IMAGE: '1' });
    const none = new PandocTools(root, { mode: 'docker', docker: { image: 'locai/php-sandbox:8.3' } });
    const runner = new ToolRunner(registry(), root, 5);
    await none.register(runner);
    assert.ok(!runner.names().includes('pandoc_convert'), 'без образа инструмент модели не предлагается');
    const c = await none.check();
    assert.deepEqual([c.docker, c.pandoc, c.formats], ['Docker version 99.0', null, []]);
});

test('docker run: без сети, только чтение, без прав, не root, лимиты, отдельная папка результата', async (t) => {
    const root = project(t);
    const fake = withPandoc(t);
    const d = fakeDocker(t, { FAKE_DOCKER_IMAGE_PATH: fake.bin });
    const css = path.join(root, 'storage/pandoc.css');
    const tools = new PandocTools(root, { mode: 'docker', css, timeout: 20,
        docker: { image: 'locai/php-sandbox:8.3', memory: '512m', cpus: 1, pids: 128 } });
    const runner = new ToolRunner(registry(), root, 5);
    await tools.register(runner);
    assert.match(tools.description(), /контейнере/);
    assert.doesNotMatch(tools.description() + runner.hints(), /на хосте/);
    ownTmp(t);
    const before = tempDirs();

    assert.match(await caller(runner)({ paths: 'docs/guide.md', format: 'html' }), /^Готово \(pandoc в контейнере/);
    const run = d.log().find((e) => e.args[0] === 'run')?.args ?? [];
    const flat = ` ${run.join(' ')} `;
    for (const pair of ['--network none', '--cap-drop ALL', '--security-opt no-new-privileges', '--memory 512m', '--memory-swap 512m',
        '--pids-limit 128', '--cpus 1', '--workdir /project/docs locai/php-sandbox:8.3 timeout -k 5 20 pandoc']) {
        assert.ok(flat.includes(` ${pair} `), pair);
    }
    assert.ok(run.includes('--rm') && run.includes('--read-only'));
    const user = run[run.indexOf('--user') + 1];
    assert.ok(user && !user.startsWith('0:'), `не root: ${user}`);
    assert.ok(run.includes(`type=bind,source=${root},target=/project,readonly`), 'проект только на чтение');
    const outMount = run.find((a) => a.includes('target=/out')) ?? '';
    assert.ok(outMount && !outMount.includes('readonly') && !outMount.includes(root), 'результат — во временной папке вне проекта');
    assert.ok(run.includes(`type=bind,source=${css},target=/style/pandoc.css,readonly`), 'стили — отдельный файл только на чтение');
    assert.doesNotMatch(flat, /privileged|docker\.sock|--volume| -v /);
    for (const a of ['/project/docs/guide.md', '--output=/out/result.html', '--css=/style/pandoc.css', '--resource-path=/project/docs']) {
        assert.ok(run.includes(a), a);
    }
    assert.match(fs.readFileSync(path.join(root, 'docs/guide.html'), 'utf8'), /^to=html5\ncss=body \{\} \/\* CSS-MARKER/);
    assert.ok(clean(root));
    assert.deepEqual(tempDirs(), before);

    const c = await tools.check();
    assert.deepEqual([c.docker, c.pandoc, c.engine_version, c.formats], ['Docker version 99.0', 'pandoc 9.99', 'weasyprint 9.99', ['pdf', 'html']]);
    const checkRun = d.log().filter((e) => e.args[0] === 'run').at(-1)?.args ?? [];
    assert.ok(!checkRun.some((a) => a.includes('target=/out')), 'проверка версий — без папки результата');
    assert.ok(checkRun.at(-1) === '--version' && checkRun.at(-2) === 'weasyprint');
});

/** @param {string[]} args @param {Record<string, string>} env @param {string} [input] */
function cli(args, env, input = '') {
    return new Promise((resolve) => {
        const p = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, LOCAI_PROXY: '', ...env } });
        let out = '';
        let err = '';
        p.stdout.on('data', (x) => (out += x));
        p.stderr.on('data', (x) => (err += x));
        p.on('close', (code) => resolve({ code, out, err }));
        p.stdin.end(input);
    });
}

test('консоль: pandoc check — готово / образ не собран / неизвестная подкоманда', async (t) => {
    const fake = fakePandoc(t);
    const d = fakeDocker(t, { FAKE_DOCKER_IMAGE_PATH: fake.bin });
    const ok = await cli(['pandoc', 'check'], d.env);
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /^режим: docker — одноразовый контейнер из образа locai\/php-sandbox:\S+ \(проект только на чтение, без сети\)\n/);
    assert.match(ok.out, /\ndocker: Docker version 99\.0\npandoc: pandoc 9\.99\nдвижок PDF: weasyprint — weasyprint 9\.99\n/);
    assert.match(ok.out, /\nформаты: pdf, html\nлимиты: до 10 файлов за вызов, 60 с на конвертацию\n$/);

    // диалог: инструмент подключается и при --no-sandbox (это не песочница модели)
    const dialog = await cli(['--no-sandbox', '--no-memory'], { ...d.env, LOCAI_BASE_URL: 'http://127.0.0.1:9', LOCAI_MODEL: 'mock' }, '/exit\n');
    assert.match(dialog.out, /Инструменты: [^\n]*pandoc_convert/, dialog.err);
    const d2 = fakeDocker(t, { FAKE_DOCKER_NO_IMAGE: '1' });
    const none = await cli(['pandoc', 'check'], d2.env);
    assert.equal(none.code, 1);
    assert.match(none.out, /pandoc: НЕТ \(образ не собран\?\)[\s\S]*Собери образ: node cli\/locai\.js sandbox build/);

    const noImage = await cli(['--no-sandbox', '--no-memory'], { ...d2.env, LOCAI_BASE_URL: 'http://127.0.0.1:9', LOCAI_MODEL: 'mock' }, '/exit\n');
    assert.match(noImage.out, /Инструменты: [^\n]*memory_update/);
    assert.doesNotMatch(noImage.out, /pandoc_convert/);

    const usage = await cli(['pandoc', 'nope'], d2.env);
    assert.deepEqual([usage.code, usage.out], [1, 'node cli/locai.js pandoc check\n']);
});
