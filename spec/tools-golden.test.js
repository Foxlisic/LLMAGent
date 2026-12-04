// Эталон: описание инструментов из storage/tool.json и ответы ToolRunner на вызовы (то, что видит модель).
// Только вызовы, чей вывод не зависит от системы (cat/head/tail и наши тексты); rg, ls, wc, file — нет:
// их вывод меняется от версии и языка системы (такие проверки — в tool-runner.test.js по кодам и путям).
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../config.js';
import { ToolRegistry } from '../lib/tools/registry.js';
import { ToolRunner } from '../lib/tools/runner.js';
import { golden } from './helpers/golden.js';
import { tmpDir } from './helpers/tmp.js';

const cfg = loadConfig({ env: {} });

test('apiTools из storage/tool.json — как в эталоне (порядок ключей тоже)', () => {
    golden('tools-api', JSON.parse(JSON.stringify(new ToolRegistry(cfg.tools_file, cfg.allowed_commands).apiTools())));
});

test('ToolRunner: ответы модели на вызовы — как в эталоне', async (t) => {
    const root = fs.realpathSync(tmpDir(t, 'locai-golden-'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.php'), Array.from({ length: 400 }, (_, i) => `<?php // строка ${i} 🦔`).join('\n'));
    fs.writeFileSync(path.join(root, 'small.txt'), 'один\nдва\n');
    fs.writeFileSync(path.join(root, 'bin.dat'), Buffer.from([1, 0, 2]));
    // путь за корнем, который точно есть (рядом, во временной папке), и которого точно нет
    const outside = fs.realpathSync(tmpDir(t, 'locai-golden-out-'));
    const out = (/** @type {string} */ s) => s.replaceAll(path.basename(outside), 'OUTSIDE');
    const calls = [
        ['read_file', { path: 'small.txt' }, 8000],
        ['read_file', { path: 'src/a.php' }, 8000],
        ['read_file', { path: 'src/a.php' }, 500],
        ['read_file', { path: 'bin.dat' }, 8000],
        ['read_file', { path: `../${path.basename(outside)}` }, 8000],
        ['read_file', { path: '../locai-golden-no-such-file' }, 8000],
        ['read_file', {}, 8000],
        ['head_file', { path: 'src/a.php', lines: '3' }, 8000],
        ['head_file', { path: 'src/a.php', lines: 'x' }, 8000],
        ['tail_file', { path: 'small.txt' }, 8000],
        ['nope', {}, 8000],
    ];
    const runner = new ToolRunner(new ToolRegistry(cfg.tools_file, cfg.allowed_commands), root, 5);
    const results = [];
    for (const [n, a, m] of calls) {
        results.push({ call: out(`${n} ${JSON.stringify(a)} ${m}`), result: out((await runner.run(String(n), JSON.stringify(a), Number(m))).replaceAll(root, 'ROOT')) });
    }
    golden('tools-run', results);
});
