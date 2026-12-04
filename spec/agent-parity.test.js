// Сверка ядра агента с PHP: то, что видит модель, должно совпадать байт в байт.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ROOT, loadConfig } from '../config.js';
import { ChatAgent, ChatArchive, ChatFolder, ProjectMemory, compact } from '../lib/agent/index.js';
import { Client } from '../lib/llm/index.js';
import { DocTools, MemoryTools, ToolRegistry, ToolRunner } from '../lib/tools/index.js';
import { HAS_PHP, php } from './helpers/php.js';
import { tmpDir } from './helpers/tmp.js';

const skip = HAS_PHP ? false : 'нет php — сверка с PHP-версией пропущена';
const cfg = loadConfig({ env: {} });
const J = 'JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES';
const lit = (v) => `json_decode(${JSON.stringify(JSON.stringify(v))}, true)`;

/** Агент Node с теми же настройками, что PHP-скрипт ниже */
function nodeAgent(root) {
    const runner = new ToolRunner(new ToolRegistry(cfg.tools_file, cfg.allowed_commands), root, 5);
    new DocTools(runner.root()).register(runner);
    new MemoryTools(runner.root(), cfg.memory_edit_files, cfg.memory_file, cfg.memory_max_bytes).register(runner);
    return new ChatAgent(new Client({ base_url: 'http://127.0.0.1:9', model: 'm' }))
        .setContext(128000, 0.8).setCompaction(2000).setFolding(0.6, 0.3, 2, false)
        .useMemory(ProjectMemory.load(root)).useTools(runner, 64);
}
const phpAgent = (root) => `
    $runner = new LocAI\\Tools\\ToolRunner(new LocAI\\Tools\\ToolRegistry($config['tools_file'], $config['allowed_commands']), ${JSON.stringify(root)}, 5);
    (new LocAI\\Tools\\DocTools($runner->root()))->register($runner);
    (new LocAI\\Tools\\MemoryTools($runner->root(), $config['memory_edit_files'], $config['memory_file'], $config['memory_max_bytes']))->register($runner);
    $agent = (new LocAI\\Agent\\ChatAgent(new LocAI\\Llm\\Client(['base_url' => 'http://127.0.0.1:9', 'model' => 'm'])))
        ->setContext(128000, 0.8)->setCompaction(2000)->setFolding(0.6, 0.3, 2, false)
        ->useMemory(LocAI\\Agent\\ProjectMemory::load(${JSON.stringify(root)}))->useTools($runner, 64);
    $m = new ReflectionMethod($agent, 'messages'); $m->setAccessible(true);`;

test('системный промпт (база + память + инструменты + подсказки) и описание инструментов — как в PHP', { skip }, () => {
    const fromPhp = php(`${phpAgent(ROOT)} echo json_encode(['system' => $m->invoke($agent)[0]['content'],
        'tools' => $runner->apiTools(), 'used' => $agent->contextUsed(), 'limit' => $agent->contextLimit()], ${J});`);
    const agent = nodeAgent(ROOT);
    assert.equal(agent.messages()[0].content, fromPhp.system);
    assert.equal(JSON.stringify(agent._tools.apiTools()), JSON.stringify(fromPhp.tools));
    assert.equal(agent.contextUsed(), fromPhp.used, 'оценка занятого контекста совпадает');
    assert.equal(agent.contextLimit(), fromPhp.limit);
});

test('ProjectMemory: обрезка большой памяти и describe() — как в PHP', { skip }, (t) => {
    const root = fs.realpathSync(tmpDir(t));
    fs.writeFileSync(path.join(root, 'MEMORY.md'), 'Ёжик 🦔 строка памяти\n'.repeat(400));
    const fromPhp = php(`$m = LocAI\\Agent\\ProjectMemory::load(${JSON.stringify(root)}, 'MEMORY.md', 1000);
        echo json_encode([$m->text, $m->describe(), $m->appendTo('База')], ${J});`);
    const m = ProjectMemory.load(root, 'MEMORY.md', 1000);
    assert.deepEqual([m?.text, m?.describe(), m?.appendTo('База')], fromPhp);
});

const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const HISTORY = [
    { role: 'user', content: 'изучи README' },
    { role: 'assistant', content: '', tool_calls: [call('c1', 'read_file', { path: 'README.md' })] },
    { role: 'tool', tool_call_id: 'c1', content: '\n\n# Заголовок 🦔 ' + 'строка документации/путь\n'.repeat(300) },
    { role: 'assistant', content: '', tool_calls: [
        call('c2', 'note', { text: 'важный факт '.repeat(60) }),
        call('c3', 'sandbox_put_file', { path: 'a/b.php', content: '<?php echo "🦔"; '.repeat(40) }),
    ] },
    { role: 'tool', tool_call_id: 'c2', content: 'Заметка сохранена.' },
    { role: 'tool', tool_call_id: 'c3', content: 'Ошибка: нет песочницы\nДругие инструменты: x.' },
    { role: 'assistant', content: 'Готово. Итог: всё прочитано.' },
    { role: 'user', content: 'второй вопрос   с   пробелами' },
    { role: 'assistant', content: 'Ответ на второй' },
];

test('ContextCompactor: та же история после сжатия, те же числа', { skip }, () => {
    const fromPhp = php(`echo json_encode(LocAI\\Agent\\ContextCompactor::compact(${lit(HISTORY)}, 2000, [5, 6, 7, 8, 9, 10, 11, 12, 13]), ${J});`);
    assert.equal(JSON.stringify(compact(HISTORY, 2000, [5, 6, 7, 8, 9, 10, 11, 12, 13])), JSON.stringify(fromPhp));
});

test('ChatFolder и ChatArchive: сводка, промпт для итога, render и search — как в PHP', { skip }, async () => {
    const fromPhp = php(`$a = new LocAI\\Agent\\ChatArchive(); $ids = [];
        foreach (${lit(HISTORY)} as $msg) { $ids[] = $a->add($msg); }
        $f = new LocAI\\Agent\\ChatFolder(0.6, 0.3, 2, true); $seen = '';
        $err = $f->absorb(array_slice(${lit(HISTORY)}, 0, 7), array_slice($ids, 0, 7), $a, function ($p) use (&$seen) { $seen = $p; return " Итог от модели #2 "; });
        $f2 = new LocAI\\Agent\\ChatFolder(0.6, 0.3, 2, false); $f2->absorb(${lit(HISTORY)}, $ids, $a, null);
        $hits = []; foreach ($a->search('ДОКУМЕНТАЦИИ/путь') as $id => $s) { $hits[] = [$id, $s]; }
        echo json_encode([$err, $seen, $f->message(), $f2->message(), $a->render(3), $a->render(4), $hits, ChatFolder::class, LocAI\\Agent\\ChatFolder::turnStarts(${lit(HISTORY)})], ${J});`);
    const a = new ChatArchive();
    const ids = HISTORY.map((m) => a.add(m));
    const f = new ChatFolder(0.6, 0.3, 2, true);
    let seen = '';
    const err = await f.absorb(HISTORY.slice(0, 7), ids.slice(0, 7), a, async (p) => {
        seen = p;
        return ' Итог от модели #2 ';
    });
    const f2 = new ChatFolder(0.6, 0.3, 2, false);
    await f2.absorb(HISTORY, ids, a, null);
    const hits = [...a.search('ДОКУМЕНТАЦИИ/путь')];
    assert.deepEqual([err, seen, f.message(), f2.message(), a.render(3), a.render(4), hits], fromPhp.slice(0, 7));
    assert.deepEqual(ChatFolder.turnStarts(HISTORY), fromPhp[8]);
});

test('DocTools и MemoryTools: одинаковые ответы и одинаковые файлы после правок', { skip }, async (t) => {
    const mk = () => {
        const root = fs.realpathSync(tmpDir(t));
        fs.mkdirSync(path.join(root, 'docs'));
        fs.writeFileSync(path.join(root, 'docs/guide.md'), '# Guide\nintro\n## Install\nrun\n```bash\n# not a heading\n```\n## Config\nset\n### Config: db\ndsn\n## Usage  ##\nphp\n');
        fs.writeFileSync(path.join(root, 'MEMORY.md'), '# MEMORY\n\n## 1. What\n\nСкелет.\n\n## 5. Invariants\n\n1. Первый.\n\n## 9. History\n\nСм. JOURNAL.md.\n');
        fs.writeFileSync(path.join(root, 'JOURNAL.md'), '# JOURNAL\n\nВступление.\n\n## 2026-12-03\n\n- старая\n');
        return root;
    };
    const calls = [
        ['doc_outline', { path: 'docs/guide.md' }],
        ['doc_section', { path: 'docs/guide.md', heading: 'config' }],
        ['doc_section', { path: 'docs/guide.md', line: 11 }],
        ['doc_section', { path: 'docs/guide.md', heading: 'nope' }],
        ['doc_section', { path: 'docs/guide.md', heading: 'Install' }],
        ['memory_update', { mode: 'replace', heading: 'What', content: '## 1. What\n\nСкелет PHP 🦔.\n' }],
        ['memory_update', { mode: 'append', heading: 'Invariants', content: '2. Второй.' }],
        ['memory_update', { mode: 'prepend', line: '9', content: '0. Нулевой.' }],
        ['memory_update', { mode: 'append', heading: 'History', content: 'Ещё.' }],
        ['memory_update', { mode: 'create', content: '## 10. Notes\n\nкоротко' }],
        ['memory_update', { mode: 'create', content: '## 10. Notes\n\nдубль' }],
        ['memory_update', { mode: 'replace', heading: 'Notes', content: '## 11. Не так\n\nx' }],
        ['memory_update', { file: 'JOURNAL.md', mode: 'prepend', heading: '2026-12-03', content: '- новая' }],
        ['memory_update', { file: 'JOURNAL.md', mode: 'create', heading: '2026-12-03', content: '## 2026-12-04\n\n- завтра' }],
        ['memory_update', { file: 'ISSUE.md', mode: 'create', content: '# ISSUE\n\n## Open\n\n- B1' }],
        ['memory_update', { file: 'README.md', mode: 'append', heading: 'x', content: 'y' }],
        ['memory_update', { mode: 'append', heading: 'Notes', content: 'длинно '.repeat(5000) }],
        ['read_chat_message', { id: 1 }],
    ].map(([n, a]) => [n, JSON.stringify(a)]);
    const files = ['MEMORY.md', 'JOURNAL.md', 'ISSUE.md'];

    const phpRoot = mk();
    const fromPhp = php(`${phpAgent(phpRoot)} $out = [];
        foreach (${lit(calls)} as [$n, $a]) { $out[] = $runner->run($n, $a, 8000); }
        foreach (${lit(files)} as $f) { $out[] = @file_get_contents(${JSON.stringify(phpRoot)} . '/' . $f); }
        echo json_encode($out, ${J});`);

    const nodeRoot = mk();
    const agent = nodeAgent(nodeRoot);
    const out = [];
    for (const [n, a] of calls) {
        out.push(await agent._tools.run(n, a, 8000));
    }
    for (const f of files) {
        out.push(fs.existsSync(path.join(nodeRoot, f)) ? fs.readFileSync(path.join(nodeRoot, f), 'utf8') : false);
    }
    const norm = (s) => (typeof s === 'string' ? s.replaceAll(phpRoot, 'ROOT').replaceAll(nodeRoot, 'ROOT') : s);
    out.forEach((x, i) => assert.equal(norm(x), norm(fromPhp[i]), i < calls.length ? `${calls[i][0]} ${calls[i][1]}` : files[i - calls.length]));
});
