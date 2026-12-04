// Песочница без Docker-демона: подставной docker (spec/fixtures/fake-docker.js). Правила сетей профиля
// и то, что эталон (sandbox-golden.test.js) не покрывает: отказы, лимиты, осиротевшие песочницы, выход, консоль.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ROOT, loadConfig } from '../config.js';
import { ProjectExporter, SandboxError, SandboxManager, copyWarnings, normalize, pick, processAlive, stripWorkspace } from '../lib/sandbox/index.js';
import { SandboxTools } from '../lib/tools/sandbox-tools.js';
import { ToolRegistry, ToolRunner } from '../lib/tools/index.js';
import { fakeDocker } from './helpers/fake-docker.js';
import { tmpDir } from './helpers/tmp.js';

const cfg = loadConfig({ env: {} });
const CLI = fileURLToPath(new URL('../cli/locai.js', import.meta.url));

/** docker.json с профилем на основе настоящего, но со своими полями */
function managerWith(t, fields = {}, top = {}) {
    const dir = fs.realpathSync(tmpDir(t));
    const real = JSON.parse(fs.readFileSync(cfg.docker_file, 'utf8'));
    const file = path.join(dir, 'docker.json');
    fs.writeFileSync(file, JSON.stringify({ ...real, ...top, profiles: { php: { ...real.profiles.php, ...fields } } }));
    return new SandboxManager(file, ROOT, path.join(dir, 'sandboxes'));
}

function project(t) {
    const root = fs.realpathSync(tmpDir(t, 'locai-sbproj-'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.php'), '<?php echo 1;');
    return root;
}

test('docker.json проекта проходит проверку; сети проверяются при загрузке', (t) => {
    const real = new SandboxManager(cfg.docker_file, ROOT, cfg.sandbox_dir);
    assert.ok(real.networkOptions().allowed.includes(real.networkOptions().default));
    assert.deepEqual(managerWith(t, { network: 'none', network_allowed: ['none'] }).networkOptions(), { default: 'none', allowed: ['none'] });
    const bad = [
        [{ network_allowed: ['host'] }, 'сеть «host» недопустима'],
        [{ network_allowed: ['none', 'bridge', 'locai-net'] }, 'сеть «locai-net» недопустима'],
        [{ network_allowed: [] }, 'network_allowed — непустой список'],
        [{ network: 'bridge', network_allowed: ['none'] }, 'network «bridge» не входит в network_allowed'],
    ];
    for (const [fields, msg] of bad) {
        assert.throws(() => managerWith(t, fields), (e) => e instanceof SandboxError && e.message.includes(msg), msg);
    }
    assert.throws(() => pick('bridge', ['none'], 'сеть'), /Разрешено: none/);
    assert.throws(() => new SandboxManager('/нет.json', ROOT, '/tmp'), /Нет файла настроек песочницы/);
    assert.throws(() => real.profile('nope'), /Нет профиля «nope»\. Есть: php/);
    assert.equal(SandboxManager.networkLabel('none'), 'без интернета');
    assert.match(SandboxManager.networkLabel('bridge'), /127\.0\.0\.1/);
});

test('compose: сеть всегда явная, нет privileged/cap_add/devices, проект только на чтение', (t) => {
    const m = managerWith(t);
    for (const network of ['none', 'bridge']) {
        const c = m._compose('abcdef', m.profile(), '8.3', 'img:8.3', network, '/srv/p', 42);
        const s = c.services.sandbox;
        assert.equal(s.network_mode, network);
        assert.equal(s.labels['locai.network'], network);
        assert.equal(s.labels['locai.owner'], '42');
        for (const k of ['privileged', 'cap_add', 'devices', 'tmpfs', 'network']) {
            assert.equal(s[k], undefined, k);
        }
        assert.deepEqual(s.cap_drop, ['ALL']);
        assert.deepEqual(s.volumes, [{ type: 'bind', source: '/srv/p', target: '/project', read_only: true }]);
    }
});

test('описание sandbox_start следует docker.json: только none — без обещаний интернета', (t) => {
    const runner = new ToolRunner(new ToolRegistry(cfg.tools_file, cfg.allowed_commands), ROOT, 5);
    new SandboxTools(managerWith(t, { network: 'none', network_allowed: ['none'] }), ROOT).register(runner);
    const start = runner.apiTools().find((x) => x.function.name === 'sandbox_start');
    assert.ok(start && !start.function.description.includes('bridge'));
    const net = start.function.parameters.properties.network.description;
    assert.ok(net.includes('none') && net.includes('нельзя') && !net.includes('с интернетом'));

    const r2 = new ToolRunner(new ToolRegistry(cfg.tools_file, cfg.allowed_commands), ROOT, 5);
    new SandboxTools(managerWith(t, { network: 'none', network_allowed: ['none', 'bridge'] }), ROOT).register(r2);
    const s2 = r2.apiTools().find((x) => x.function.name === 'sandbox_start');
    assert.match(s2?.function.description ?? '', /Сети: none, bridge \(по умолчанию none\)\./);
    assert.match(s2?.function.parameters.properties.network.description ?? '', /bridge — с интернетом.*по умолчанию none/);
});

test('профиль сеанса (свойства в окне): описание sandbox_start — по нему; неизвестный — ошибка сразу', (t) => {
    const dir = fs.realpathSync(tmpDir(t));
    const real = JSON.parse(fs.readFileSync(cfg.docker_file, 'utf8'));
    const file = path.join(dir, 'docker.json');
    const net = { network: 'bridge', network_allowed: ['none', 'bridge'] };
    fs.writeFileSync(file, JSON.stringify({ ...real, profiles: { php: real.profiles.php, web: { ...real.profiles.php, ...net } } }));
    const m = new SandboxManager(file, ROOT, path.join(dir, 'sandboxes'));
    const runner = new ToolRunner(new ToolRegistry(cfg.tools_file, cfg.allowed_commands), ROOT, 5);
    new SandboxTools(m, ROOT).useProfile('web').register(runner);
    assert.match(runner.apiTools().find((x) => x.function.name === 'sandbox_start')?.function.description ?? '',
        /по умолчанию bridge/);
    assert.throws(() => new SandboxTools(m, ROOT).useProfile('nope'), /Нет профиля «nope»/);
});

test('Docker недоступен: понятная ошибка; list при старте агента не роняет его', async (t) => {
    fakeDocker(t, { FAKE_DOCKER_DOWN: '1' });
    const m = managerWith(t);
    await assert.rejects(m.start({}, project(t)), /^SandboxError: Docker недоступен: Cannot connect to the Docker daemon/);
    const tools = new SandboxTools(m, ROOT);
    await tools.cleanup(); // молча
    assert.deepEqual(await m.list(), []);
});

test('запуск: сборка образа, если его нет; лимит контейнеров; сбой compose up — откат', async (t) => {
    const d = fakeDocker(t, { FAKE_DOCKER_NO_IMAGE: '1' });
    const m = managerWith(t, {}, { max_containers: 1 });
    const proj = project(t);
    const log = [];
    const info = await m.start({ owner: 0 }, proj, (s) => log.push(s));
    assert.match(log[0], /^Образа locai\/php-sandbox:8\.3 нет — собираю/);
    assert.ok(d.log().some((e) => e.args[0] === 'build' && e.args.includes('PHP_VERSION=8.3')));
    assert.equal(info.status, 'running');
    assert.equal(info.project, proj);
    assert.ok(fs.existsSync(path.join(d.fsOf(info.container), 'tmp/workspace/src/a.php')), 'проект скопирован в workspace');
    await assert.rejects(m.start({}, proj), /Уже запущено песочниц: 1 \(лимит 1\): [a-f0-9]{6}\. Остановите лишние\./);
    assert.equal(await m.stop(info.id), true);
    assert.equal(await m.stop(info.id), false, 'второй раз — такой не было');
    assert.ok(!fs.existsSync(path.join(m.stateDir, info.id)), 'compose-файл и папка удалены');

    const d2 = fakeDocker(t, { FAKE_DOCKER_UP_FAIL: '1' });
    await assert.rejects(m.start({}, proj), /^SandboxError: docker compose up: Error response from daemon: up failed/);
    assert.deepEqual(d2.containers(), {});
    assert.deepEqual(fs.readdirSync(m.stateDir), [], 'после сбоя ничего не осталось');
    await assert.rejects(m.start({ php: '7.4' }, proj), /Недопустимо \(версия PHP\): «7\.4»\. Разрешено: 8\.3, 8\.2/);
    await assert.rejects(m.start({ network: 'host' }, proj), /Недопустимо \(сеть\): «host»/);
    await assert.rejects(m.start({}, '/нет/такой'), /Папка проекта не найдена/);
});

test('exec: код, таймаут (124), убит (137), лимит из профиля; putFile: лимит и пустой путь', async (t) => {
    const d = fakeDocker(t);
    const m = managerWith(t, { exec_timeout: 5, exec_timeout_max: 7, put_max_bytes: 10 });
    const { id } = await m.start({}, project(t));
    t.after(() => m.stop(id));
    assert.deepEqual(await m.exec(id, 'echo ok; exit 2').then((r) => [r.code, r.out, r.timedOut, r.killed]), [2, 'ok\n', false, false]);
    assert.equal((await m.exec(id, 'exit 124')).timedOut, true);
    assert.equal((await m.exec(id, 'kill -9 $$')).killed, true, '137 быстрее таймаута — нехватка памяти');
    await m.exec(id, 'true', 100);
    const last = d.log().filter((e) => e.args[0] === 'exec').at(-1);
    assert.deepEqual(last.args.slice(4, 8), ['timeout', '-k', '2', '7'], 'таймаут не больше exec_timeout_max');
    await assert.rejects(m.putFile(id, 'a.txt', '12345678901'), /Файл слишком большой: 11 байт \(лимит 10\)/);
    await assert.rejects(m.putFile(id, '  ', 'x'), /Пустой или неверный путь/);
    await assert.rejects(m.exec('zzzzzz', 'ls'), /Неверный id песочницы: zzzzzz/);
});

test('перенос в проект: лимиты, симлинки и файлы-вместо-папок отклоняются до записи', async (t) => {
    fakeDocker(t);
    const m = managerWith(t, { export_max_files: 2, export_max_bytes: 100 });
    const proj = project(t);
    const { id, container } = await m.start({}, proj);
    t.after(() => m.stop(id));
    const ws = path.join(process.env.FAKE_DOCKER_STATE, 'fs', container, 'tmp/workspace');
    fs.mkdirSync(path.join(ws, 'many'));
    for (const f of ['1', '2', '3']) fs.writeFileSync(path.join(ws, 'many', f), 'x');
    fs.writeFileSync(path.join(ws, 'big.txt'), 'x'.repeat(200));
    fs.mkdirSync(path.join(ws, 'out'));
    fs.writeFileSync(path.join(ws, 'out/f.txt'), 'new');
    fs.mkdirSync(path.join(ws, 'vendor'));
    fs.writeFileSync(path.join(ws, 'vendor/v.php'), 'v');
    const ex = new ProjectExporter(m, proj);
    await assert.rejects(ex.export(id, 'many', null), /Слишком много файлов: 3 \(лимит 2\)/);
    await assert.rejects(ex.export(id, 'big.txt', null), /Слишком большой объём: 200 байт \(лимит 100\)/);
    await assert.rejects(ex.export(id, 'vendor', null), /нет файлов для переноса \(исключаются: \.git, node_modules, vendor\)/);

    fs.symlinkSync('/tmp', path.join(proj, 'out'));
    await assert.rejects(ex.export(id, 'out', null), /Папка out в пути out\/f\.txt — симлинк/);
    fs.unlinkSync(path.join(proj, 'out'));
    fs.writeFileSync(path.join(proj, 'out'), 'file');
    await assert.rejects(ex.export(id, 'out', null), /В проекте out — файл, а нужна папка/);
    fs.unlinkSync(path.join(proj, 'out'));
    fs.mkdirSync(path.join(proj, 'out/f.txt'), { recursive: true });
    await assert.rejects(ex.export(id, 'out', null), /out\/f\.txt в проекте — папка/);
    fs.rmSync(path.join(proj, 'out'), { recursive: true });

    fs.chmodSync(path.join(proj, 'src/a.php'), 0o640);
    fs.writeFileSync(path.join(ws, 'src/a.php'), '<?php echo 2;');
    const r = await ex.export(id, 'src', null);
    assert.deepEqual(r.replaced, ['src/a.php']);
    assert.equal(fs.statSync(path.join(proj, 'src/a.php')).mode & 0o777, 0o640, 'права заменённого файла сохранены');
    assert.deepEqual(fs.readdirSync(path.join(proj, 'src')), ['a.php'], 'временных файлов не осталось');

    assert.equal(normalize('a/./b//c', 'x'), 'a/b/c');
    assert.equal(normalize('', 'x'), '.');
    assert.throws(() => normalize('a\\b', 'x'), /Недопустимый x/);
    assert.equal(stripWorkspace('/tmp/workspace', '/tmp/workspace/'), '.');
});

test('осиротевшие песочницы: владелец умер — удаляются, жив — остаются, ручные не трогаются', async (t) => {
    const d = fakeDocker(t);
    const m = managerWith(t, {}, { max_containers: 3 });
    const proj = project(t);
    const dead = await m.start({ owner: 2_000_000_000 }, proj);
    const alive = await m.start({ owner: process.pid }, proj);
    const manual = await m.start({ owner: 0 }, proj);
    assert.deepEqual(await m.cleanup(), [dead.id]);
    assert.deepEqual(Object.keys(d.containers()).sort(), [alive.container, manual.container].sort());
    assert.equal(processAlive(process.pid), true, 'процесс node — живой владелец (не только php)');
    assert.equal(processAlive(2_000_000_000), false);
    assert.equal(await m.stopAll(), 2);
});

test('SandboxTools.shutdown останавливает только песочницы своего сеанса; sandbox_run — разовая', async (t) => {
    const d = fakeDocker(t);
    const m = managerWith(t, {}, { max_containers: 2 });
    const other = await m.start({ owner: 0 }, project(t));
    const runner = new ToolRunner(new ToolRegistry(cfg.tools_file, cfg.allowed_commands), project(t), 5);
    const log = [];
    const tools = new SandboxTools(m, runner.root(), (s) => log.push(s));
    tools.register(runner);
    assert.match(await runner.run('sandbox_run', '{"code":"<?php","command":"echo hi"}', 8000),
        /^Выполнено во временной песочнице, она уже остановлена\. Команда: echo hi\nКод выхода: 0\n--- stdout ---\nhi$/);
    assert.match(log.join('\n'), /остановлена \(разовый запуск\)/);
    await runner.run('sandbox_start', '{}', 8000);
    assert.equal((await tools.activeIds()).length, 1);
    await tools.shutdown();
    assert.deepEqual(Object.keys(d.containers()), [other.container], 'чужая (ручная) песочница осталась');
    assert.match(log.at(-1) ?? '', /остановлена \(выход\)$/);
});

test('copyWarnings: файлы без прав и прочие ошибки tar', () => {
    assert.deepEqual(copyWarnings('tar: ./a.key: Cannot open: Permission denied\ntar: Exiting with failure status due to previous errors\n'),
        ['не скопированы — нет прав на чтение у пользователя песочницы (uid 1000): a.key']);
    assert.deepEqual(copyWarnings('что-то ещё'), ['при копировании: что-то ещё']);
    assert.deepEqual(copyWarnings(''), []);
});

/** @param {string[]} args @param {Record<string,string>} env @param {string} [input] */
function cli(args, env, input = '') {
    return new Promise((resolve) => {
        const p = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env } });
        let out = '';
        let err = '';
        p.stdout.on('data', (x) => (out += x));
        p.stderr.on('data', (x) => (err += x));
        p.on('close', (code) => resolve({ code, out, err }));
        p.stdin.end(input);
    });
}

test('консоль: sandbox start / exec / put / list / stop', async (t) => {
    const d = fakeDocker(t);
    const proj = project(t);
    const start = await cli(['sandbox', 'start', `--root=${proj}`], d.env);
    assert.equal(start.code, 0, start.err);
    const id = /Песочница ([a-f0-9]{6}) запущена/.exec(start.out)?.[1] ?? '';
    assert.match(start.out, /владелец: {2}вручную \(sandbox start\)/);
    const put = await cli(['sandbox', 'put', id, 'x/y.txt'], d.env, 'данные');
    assert.match(put.out, /^Записано: x\/y\.txt \(12 байт\)/);
    const exec = await cli(['sandbox', 'exec', id, 'cat x/y.txt; exit 3'], d.env);
    assert.equal(exec.code, 1);
    assert.equal(exec.out, 'данные');
    assert.match(exec.err, /\[код выхода: 3\]/);
    assert.match((await cli(['sandbox', 'list'], d.env)).out, new RegExp(`${id} {2}\\(running\\)`));
    assert.match((await cli(['sandbox', 'stop', id], d.env)).out, /остановлена/);
    assert.match((await cli(['sandbox', 'list'], d.env)).out, /Песочниц нет/);
    const usage = await cli(['sandbox', 'nope'], d.env);
    assert.equal(usage.code, 1);
    assert.match(usage.out, /сети: {6}none по умолчанию; разрешено: none, bridge/);
});

test('образ песочницы: Node.js 22 + npm в той же песочнице, модель об этом знает', (t) => {
    const dockerfile = fs.readFileSync(path.join(ROOT, 'docker/php/Dockerfile'), 'utf8');
    const froms = [...dockerfile.matchAll(/^FROM (\S+)(?: AS (\w+))?$/gm)].map((m) => [m[1], m[2]]);
    assert.deepEqual(froms, [['node:${NODE_VERSION}-bookworm-slim', 'node'], ['php:${PHP_VERSION}-cli', undefined]], 'последняя стадия — php');
    assert.match(dockerfile, /^ARG NODE_VERSION=22$/m);
    assert.match(dockerfile, /COPY --from=node \/usr\/local\/bin\/node /);
    assert.match(dockerfile, /npm --version/);

    const runner = new ToolRunner(new ToolRegistry(cfg.tools_file, cfg.allowed_commands), ROOT, 5);
    new SandboxTools(managerWith(t), ROOT).register(runner);
    assert.match(runner.hints(), /PHP CLI, composer, sqlite, Node\.js \(npm\) и rg/);
    assert.match(dockerfile, /ripgrep/);
    assert.match(dockerfile, /rg --version/);
    assert.match(runner.hints(), /node_modules в песочницу не копируется: Node-проекту сначала нужен npm ci, а для него — сеть bridge/);
    assert.match(runner.hints(), /npm install\/ci/);
    const start = runner.apiTools().find((x) => x.function.name === 'sandbox_start');
    assert.match(start?.function.description ?? '', /Node\.js\/npm/);
    const exec = runner.apiTools().find((x) => x.function.name === 'sandbox_exec');
    assert.match(exec?.function.description ?? '', /node\/npm, rg/);
});
