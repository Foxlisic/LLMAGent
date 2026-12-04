// Сверка песочницы с PHP: один сценарий инструментов sandbox_* через подставной docker — одинаковые
// ответы модели, одинаковые вызовы docker, одинаковый compose-файл и одинаковый результат переноса в проект.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ROOT, loadConfig } from '../config.js';
import { SandboxManager } from '../lib/sandbox/index.js';
import { SandboxTools } from '../lib/tools/sandbox-tools.js';
import { ToolRegistry, ToolRunner } from '../lib/tools/index.js';
import { fakeDocker } from './helpers/fake-docker.js';
import { HAS_PHP, php } from './helpers/php.js';
import { tmpDir } from './helpers/tmp.js';

const skip = HAS_PHP ? false : 'нет php — сверка с PHP-версией пропущена';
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
    ['sandbox_export', { path: 'link_dir/x.php' }],
    ['sandbox_export', { path: '/etc/passwd' }],
    ['sandbox_exec', { id: 'ffffff', command: 'ls' }],
    ['sandbox_stop', {}],
    ['sandbox_exec', { command: 'ls' }],
].map(([n, a]) => [n, JSON.stringify(a)]);

/** Проект: файлы, .git (не копируется), симлинк наружу */
function project(t) {
    const root = fs.realpathSync(tmpDir(t, 'locai-sbproj-'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, 'src/a.php'), '<?php echo 1;');
    fs.writeFileSync(path.join(root, '.git/HEAD'), 'ref');
    fs.symlinkSync('/tmp', path.join(root, 'link_dir'));
    return root;
}

/** Нормализация: случайный id, пути временных папок, pid владельца, время запуска */
function norm(s, { proj, dock }) {
    return String(s)
        .replaceAll(proj, 'PROJ').replaceAll(dock, 'DOCK')
        .replace(/(?<![a-f0-9])[a-f0-9]{6}(?![a-f0-9])/g, 'ID')
        .replace(/locai-(docker|sbproj)-\w+/g, 'TMP')
        .replace(/"locai\.owner": "\d+"/g, '"locai.owner": "PID"').replace(/"locai\.started": "\d+"/g, '"locai.started": "T"')
        .replace(/"cpus": 1\.0/g, '"cpus": 1');
}

test('sandbox_*: те же ответы, вызовы docker, compose и перенос, что у PHP', { skip }, async (t) => {
    // --- PHP ---
    const phpProj = project(t);
    const phpDock = fakeDocker(t);
    const fromPhp = php(`$m = new LocAI\\Sandbox\\SandboxManager($config['docker_file'], ${JSON.stringify(ROOT)}, ${JSON.stringify(phpDock.sandboxDir)});
        $runner = new LocAI\\Tools\\ToolRunner(new LocAI\\Tools\\ToolRegistry($config['tools_file'], $config['allowed_commands']), ${JSON.stringify(phpProj)}, 5);
        $log = []; $tools = new LocAI\\Tools\\SandboxTools($m, $runner->root(), function ($s) use (&$log) { $log[] = $s; });
        $tools->register($runner); $out = [];
        foreach (json_decode(${JSON.stringify(JSON.stringify(CALLS))}, true) as [$n, $a]) { $out[] = $runner->run($n, $a, 8000); }
        echo json_encode(['out' => $out, 'log' => $log, 'api' => $runner->apiTools(), 'hints' => $runner->hints()], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);`, phpDock.env);
    const phpDockerLog = phpDock.log();

    // --- Node ---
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

    // Сценарий должен реально проходить, а не одинаково ломаться в обеих версиях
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
    ok(12, /^Ошибка: (Нет такого файла|Папка link_dir)/);
    ok(13, /^Ошибка: Переносить можно только из \/tmp\/workspace: \/etc\/passwd/);
    ok(14, /^Ошибка: Песочница ffffff не из этого сеанса/);
    ok(15, /остановлена, изменения в ней удалены/);
    assert.deepEqual(nodeDock.containers(), {}, 'контейнеров не осталось');

    const P = { proj: phpProj, dock: phpDock.dir };
    const N = { proj: nodeProj, dock: nodeDock.dir };
    assert.equal(JSON.stringify(runner.apiTools()), JSON.stringify(fromPhp.api), 'описание инструментов (sandbox_start по docker.json)');
    assert.equal(runner.hints(), fromPhp.hints);
    out.forEach((o, i) => assert.equal(norm(o, N), norm(fromPhp.out[i], P), `${CALLS[i][0]} ${CALLS[i][1]}`));
    assert.deepEqual(log.map((x) => norm(x, N)), fromPhp.log.map((x) => norm(x, P)), 'сообщения [sandbox]');

    const nodeDockerLog = nodeDock.log();
    assert.equal(nodeDockerLog.length, phpDockerLog.length, 'столько же вызовов docker');
    nodeDockerLog.forEach((e, i) => {
        const p = phpDockerLog[i];
        assert.deepEqual(e.args.map((a) => norm(a, N)), p.args.map((a) => norm(a, P)), `вызов docker №${i + 1}`);
        assert.equal(e.stdin, p.stdin, `stdin вызова №${i + 1}`);
        assert.equal(norm(e.compose ?? '', N), norm(p.compose ?? '', P), `compose вызова №${i + 1}`);
    });

    // Перенос в проект: одинаковые файлы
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
    assert.deepEqual(files(nodeProj), files(phpProj));
    assert.ok(files(nodeProj).includes('out/b.php: <?php echo "🦔";'), 'перенос с dest сработал');
});
