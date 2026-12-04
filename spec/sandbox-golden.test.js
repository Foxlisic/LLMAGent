// Эталон песочницы: один сценарий инструментов sandbox_* через подставной docker — ответы модели, вызовы
// docker (аргументы, stdin, compose-файл) и результат переноса в проект. Эталон записан, когда Node
// совпадал с PHP байт в байт.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ROOT, loadConfig } from '../config.js';
import { SandboxManager } from '../lib/sandbox/index.js';
import { SandboxTools } from '../lib/tools/sandbox-tools.js';
import { ToolRegistry, ToolRunner } from '../lib/tools/index.js';
import { fakeDocker } from './helpers/fake-docker.js';
import { golden } from './helpers/golden.js';
import { tmpDir } from './helpers/tmp.js';

const cfg = loadConfig({ env: {} });

const CALLS = [
    ['sandbox_exec', { command: 'ls' }],
    ['sandbox_start', {}],
    ['sandbox_start', {}],
    ['sandbox_exec', { command: 'cat src/a.php && echo err >&2 && exit 3' }],
    ['sandbox_put_file', { path: 'new/b.php', content: '<?php echo "🦔";' }],
    ['sandbox_exec', { command: 'cat new/b.php; ls -a' }],
    ['sandbox_put_file', { path: 'src/a.php', content: '<?php echo 2;' }],
    ['sandbox_run', { code: '<?php echo "run";', filename: 'r.php', command: 'cat r.php' }],
    ['sandbox_export', { path: 'src' }],
    ['sandbox_export', { path: '/tmp/workspace/new', dest: 'out' }],
    ['sandbox_export', { path: 'src' }],
    ['sandbox_export', { path: '../etc' }],
    ['sandbox_export', { path: 'nope/x.php' }],
    ['sandbox_export', { path: '/etc/passwd' }],
    ['sandbox_exec', { id: 'ffffff', command: 'ls' }],
    ['sandbox_stop', {}],
    ['sandbox_exec', { command: 'ls' }],
].map(([n, a]) => [n, JSON.stringify(a)]);

/** Проект: файлы и .git (не копируется). Симлинков нет: как их копирует tar, зависит от его версии на хосте
 * (подставной docker выполняет команды хоста); отказ переносить симлинк проверяет sandbox.test.js */
function project(t) {
    const root = fs.realpathSync(tmpDir(t, 'locai-sbproj-'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, 'src/a.php'), '<?php echo 1;');
    fs.writeFileSync(path.join(root, '.git/HEAD'), 'ref');
    return root;
}

/** Нормализация: случайный id, пути временных папок, pid владельца, время запуска */
function norm(s, { proj, dock }) {
    return String(s)
        .replaceAll(proj, 'PROJ').replaceAll(dock, 'DOCK')
        // pid и время — до правила «6 hex-символов = id»: шестизначный pid (123456) — тоже hex
        .replace(/"locai\.owner": "\d+"/g, '"locai.owner": "PID"').replace(/"locai\.started": "\d+"/g, '"locai.started": "T"')
        .replace(/(?<![a-f0-9])[a-f0-9]{6}(?![a-f0-9])/g, 'ID')
        .replace(/locai-(docker|sbproj)-\w+/g, 'TMP')
        // ROOT не подменяем: путь проекта-хоста в ответы песочных инструментов не попадает
        // (проект в тесте — временная папка PROJ), а при запуске тестов внутри песочницы
        // ROOT == profile.workspace == /tmp/workspace и подмена ломала эталон.
}

test('sandbox_*: ответы, вызовы docker, compose и перенос — как в эталоне', async (t) => {
    const nodeProj = project(t);
    const nodeDock = fakeDocker(t);
    const runner = new ToolRunner(new ToolRegistry(cfg.tools_file, cfg.allowed_commands), nodeProj, 5);
    const log = [];
    const tools = new SandboxTools(new SandboxManager(cfg.docker_file, ROOT, nodeDock.sandboxDir), runner.root(), (s) => log.push(s));
    tools.register(runner);
    const out = [];
    for (const [n, a] of CALLS) {
        out.push(await runner.run(n, a, 8000));
    }

    // Сценарий должен реально проходить, а не одинаково ломаться
    const ok = (i, re) => assert.match(out[i], re, `${CALLS[i][0]} ${CALLS[i][1]}`);
    ok(0, /^Ошибка: Песочница не запущена — сначала вызови sandbox_start/);
    ok(1, /^Песочница [a-f0-9]{6} запущена: PHP 8\.3, сеть: none\. Сети нет/);
    ok(2, /уже запущена/);
    ok(3, /^Код выхода: 3\n--- stderr ---\nerr\n--- stdout ---\n<\?php echo 1;$/);
    ok(5, /<\?php echo "🦔";[\s\S]*\nnew\n/);
    assert.ok(!out[5].includes('.git'), '.git в песочницу не копируется');
    ok(7, /^Выполнено в песочнице [a-f0-9]{6} \(файл r\.php остался в ней\)\. Команда: cat r\.php\nКод выхода: 0/);
    ok(8, /^Перенесено в проект: добавлено 0, заменено 1, без изменений 0 \(13 Б\)\.\n~ src\/a\.php\n/);
    ok(9, /добавлено 1, заменено 0[\s\S]*\n\+ out\/b\.php\n/);
    ok(10, /без изменений 1[\s\S]*Файлы в проекте уже совпадают с песочницей\./);
    ok(11, /^Ошибка: Недопустимый путь в песочнице \(выход за пределы через \.\.\)/);
    ok(12, /^Ошибка: Нет такого файла или папки в песочнице: nope\/x\.php \(find: '\.\/nope\/x\.php': No such file or directory\)/);
    ok(13, /^Ошибка: Переносить можно только из \/tmp\/workspace: \/etc\/passwd/);
    ok(14, /^Ошибка: Песочница ffffff не из этого сеанса/);
    ok(15, /остановлена, изменения в ней удалены/);
    assert.deepEqual(nodeDock.containers(), {}, 'контейнеров не осталось');

    const N = { proj: nodeProj, dock: nodeDock.dir };
    const files = (root) => {
        const list = [];
        const walk = (d) => {
            for (const f of fs.readdirSync(d, { withFileTypes: true })) {
                const full = path.join(d, f.name);
                if (f.isSymbolicLink()) list.push(path.relative(root, full) + ' -> link');
                else if (f.isDirectory()) walk(full);
                else list.push(path.relative(root, full) + ': ' + fs.readFileSync(full, 'utf8'));
            }
        };
        walk(root);
        return list.sort();
    };
    assert.ok(files(nodeProj).includes('out/b.php: <?php echo "🦔";'), 'перенос с dest сработал');

    golden('sandbox-api', { api: JSON.parse(JSON.stringify(runner.apiTools())), hints: runner.hints() });
    golden('sandbox-run', {
        out: out.map((o, i) => ({ call: `${CALLS[i][0]} ${CALLS[i][1]}`, result: norm(o, N) })),
        log: log.map((x) => norm(x, N)),
        files: files(nodeProj),
    });
    golden('sandbox-docker', nodeDock.log().map((e) => ({
        args: e.args.map((a) => norm(a, N)),
        stdin: e.stdin,
        compose: e.compose === null ? null : JSON.parse(norm(e.compose, N)),
    })));
});
