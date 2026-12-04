// Сверка Node-версии с PHP: тексты для модели и результаты инструментов должны совпадать.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../config.js';
import { ToolRegistry } from '../lib/tools/registry.js';
import { ToolRunner } from '../lib/tools/runner.js';
import { HAS_PHP, php } from './helpers/php.js';
import { tmpDir } from './helpers/tmp.js';

const skip = HAS_PHP ? false : 'нет php — сверка с PHP-версией пропущена';
const cfg = loadConfig({ env: {} });

test('apiTools из storage/tool.json: то же описание инструментов, что у PHP (порядок ключей тоже)', { skip }, () => {
    const fromPhp = php(`$r = new LocAI\\Tools\\ToolRegistry($config['tools_file'], $config['allowed_commands']);
        echo json_encode($r->apiTools(), JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);`);
    const fromNode = new ToolRegistry(cfg.tools_file, cfg.allowed_commands).apiTools();
    assert.equal(JSON.stringify(fromNode), JSON.stringify(fromPhp));
});

test('ToolRunner: одинаковые ответы модели на одни и те же вызовы', { skip }, (t) => {
    const root = fs.realpathSync(tmpDir(t, 'locai-parity-'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.php'), Array.from({ length: 400 }, (_, i) => `<?php // строка ${i} 🦔`).join('\n'));
    fs.writeFileSync(path.join(root, 'small.txt'), 'один\nдва\n');
    fs.writeFileSync(path.join(root, 'bin.dat'), Buffer.from([1, 0, 2]));
    const calls = [
        ['read_file', { path: 'small.txt' }, 8000],
        ['read_file', { path: 'src/a.php' }, 8000],
        ['read_file', { path: 'src/a.php' }, 500],
        ['read_file', { path: 'bin.dat' }, 8000],
        ['read_file', { path: '../x' }, 8000],
        ['read_file', {}, 8000],
        ['head_file', { path: 'src/a.php', lines: '3' }, 8000],
        ['head_file', { path: 'src/a.php', lines: 'x' }, 8000],
        ['tail_file', { path: 'small.txt' }, 8000],
        ['count_lines', { path: 'src/a.php' }, 8000],
        ['search', { pattern: 'строка 1[0-2]\\b' }, 8000],
        ['search', { pattern: 'нет такого' }, 8000],
        ['search', { pattern: '(' }, 8000],
        ['list_dir', { path: 'src' }, 8000],
        ['nope', {}, 8000],
    ].map(([n, a, m]) => [n, JSON.stringify(a), m]);

    const fromPhp = php(`$r = new LocAI\\Tools\\ToolRunner(new LocAI\\Tools\\ToolRegistry($config['tools_file'], $config['allowed_commands']), ${JSON.stringify(root)}, 5);
        $out = []; foreach (json_decode(${JSON.stringify(JSON.stringify(calls))}, true) as [$n, $a, $m]) { $out[] = $r->run($n, $a, $m); }
        echo json_encode($out, JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);`);
    const runner = new ToolRunner(new ToolRegistry(cfg.tools_file, cfg.allowed_commands), root, 5);
    return Promise.all(calls.map(([n, a, m]) => runner.run(n, a, m))).then((fromNode) => {
        for (let i = 0; i < calls.length; i++) {
            // list_dir (ls -la) печатает время изменения — сравниваем без него
            const norm = (s) => (calls[i][0] === 'list_dir' ? s.replace(/\s+\w{3}\s+\d+\s+[\d:]+\s/g, ' T ') : s);
            assert.equal(norm(fromNode[i]), norm(fromPhp[i]), `${calls[i][0]} ${calls[i][1]}`);
        }
    });
});
