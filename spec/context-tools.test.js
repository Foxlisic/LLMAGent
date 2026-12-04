// Перенос test/context_compaction.php, test/chat_folding.php, test/memory_tool.php (те же случаи).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../config.js';
import { ChatArchive, ChatFolder, STUB_PREFIX, compact } from '../lib/agent/index.js';
import { DocTools, MemoryTools, ToolRegistry, ToolRunner } from '../lib/tools/index.js';
import { tmpDir } from './helpers/tmp.js';

const cfg = loadConfig({ env: {} });
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const BIG = 'строка документации\n'.repeat(400);

test('сжатие: что и когда убирается', () => {
    const history = [
        { role: 'user', content: 'изучи README' },
        { role: 'assistant', content: '', tool_calls: [call('c1', 'read_file', { path: 'README.md' })] },
        { role: 'tool', tool_call_id: 'c1', content: BIG },
    ];
    assert.equal(compact(history, 2000)[0][2].content, BIG, 'результат, который модель ещё не видела, не трогается');

    history.push({ role: 'assistant', content: '', tool_calls: [
        call('c2', 'note', { text: 'важный факт '.repeat(60) }),
        call('c3', 'sandbox_put_file', { path: 'a.php', content: '<?php echo 1; '.repeat(100) }),
    ] }, { role: 'tool', tool_call_id: 'c2', content: 'Заметка сохранена.' }, { role: 'tool', tool_call_id: 'c3', content: 'Файл a.php записан.' });
    let [h, removed, count] = compact(history, 2000);
    assert.ok(h[2].content.startsWith(STUB_PREFIX) && h[2].content.includes('read_file') && h[2].content.includes('README.md'));
    assert.ok([...h[2].content].length < 600, 'пометка короткая');
    assert.ok(removed > 7000 && count === 1);
    assert.equal(h[3], history[3], 'аргументы последнего ответа модели не трогаются');
    assert.equal(history[2].content, BIG, 'исходная история не меняется');

    history.push({ role: 'assistant', content: 'Готово' });
    [h] = compact(history, 2000);
    const args = JSON.parse(h[3].tool_calls[1].function.arguments);
    assert.ok(args.content.startsWith(STUB_PREFIX) && args.path === 'a.php', 'длинный content выполненного put_file убран, path оставлен');
    assert.deepEqual(h[3].tool_calls[0], history[3].tool_calls[0], 'аргументы note не сжимаются никогда');
    assert.equal(h[4].content, 'Заметка сохранена.');

    const [h2, removed2] = compact(h, 2000);
    assert.deepEqual([h2, removed2], [h, 0], 'повторное сжатие ничего не меняет');
    assert.deepEqual(compact(history, 0), [history, 0, 0], '0 — сжатие выключено');
});

/** @param {import('node:test').TestContext} t */
function docs(t) {
    const root = fs.realpathSync(tmpDir(t));
    fs.mkdirSync(path.join(root, 'docs'));
    fs.writeFileSync(path.join(root, 'docs/guide.md'), ['# Guide', 'intro', '## Install', 'run composer', '```bash', '# not a heading', '```',
        '## Config', 'set env', '### Config: database', 'dsn=sqlite', '## Usage', 'php bin/chat.php'].join('\n'));
    fs.writeFileSync(path.join(root, 'plain.txt'), 'no headings\nat all\n');
    const runner = new ToolRunner(new ToolRegistry(cfg.tools_file, cfg.allowed_commands), root, 5);
    new DocTools(runner.root()).register(runner);
    return { root, runner, run: (n, a) => runner.run(n, JSON.stringify(a), 8000) };
}

test('doc_outline / doc_section', async (t) => {
    const { run } = docs(t);
    const outline = await run('doc_outline', { path: 'docs/guide.md' });
    assert.match(outline, /^docs\/guide\.md: 13 строк, 5 разделов\./);
    assert.ok(!outline.includes('not a heading'), '# внутри блока кода — не заголовок');
    assert.match(outline, /\n {2}L3-7 ## Install \(\d+ симв\.\)/);
    assert.match(outline, /\n {2}L8-11 ## Config/);
    let s = await run('doc_section', { path: 'docs/guide.md', heading: 'usage' });
    assert.equal(s, 'docs/guide.md L12-13:\n## Usage\nphp bin/chat.php');
    s = await run('doc_section', { path: 'docs/guide.md', heading: 'Config' });
    assert.ok(s.includes('dsn=sqlite') && !s.includes('Usage'), 'точное совпадение важнее частичного');
    assert.match(await run('doc_section', { path: 'docs/guide.md', line: 11 }), /^docs\/guide\.md L10-11:/);
    assert.match(await run('doc_section', { path: 'docs/guide.md', heading: 'nope' }), /^Ошибка: Раздела «nope» в docs\/guide\.md нет\. Разделы: L1 Guide; L3 Install/);
    assert.match(await run('doc_section', { path: 'docs/guide.md', heading: 'config:' }), /L10-11/);
    assert.match(await run('doc_section', { path: 'docs/guide.md' }), /^Ошибка: Укажи heading/);
    assert.match(await run('doc_outline', { path: 'plain.txt' }), /заголовков нет/);
    assert.match(await run('doc_outline', { path: '../etc/passwd' }), /^Ошибка:/);
    assert.match(await run('doc_outline', { path: 'docs' }), /^Ошибка: docs — не файл/);
});

test('сворачивание: строки хода, заметки дословно, лимит строк', async () => {
    const a = new ChatArchive();
    const msgs = [];
    for (let i = 1; i <= 40; i++) {
        msgs.push({ role: 'user', content: `вопрос ${i}` });
        msgs.push({ role: 'assistant', content: '', tool_calls: [call(`n${i}`, 'note', { text: `факт ${i}` })] });
        msgs.push({ role: 'tool', tool_call_id: `n${i}`, content: 'Заметка сохранена.' });
        msgs.push({ role: 'assistant', content: '', tool_calls: [call(`r${i}`, 'read_file', { path: `f${i}.php` })] });
        msgs.push({ role: 'tool', tool_call_id: `r${i}`, content: i % 2 ? 'x'.repeat(100) : 'Ошибка: Путь не найден: f.php\nДругие…' });
    }
    const ids = msgs.map((m) => a.add(m));
    const f = new ChatFolder();
    assert.equal(await f.absorb(msgs, ids, a, null), null);
    const text = f.message()?.content ?? '';
    assert.match(text, /^\[Сводка начала диалога: сообщения #1–#200 убраны/);
    assert.match(text, /Итог:\n\(итог не составлен — см\. ход ниже\)/);
    assert.match(text, /Заметки \(note\):\n- #\d+ факт/);
    assert.match(text, /Ход \(#номер — что было\):\n… ещё 20 ранних строк — ищи через search_chat\n/);
    assert.match(text, /#200 read_file \{"path":"f40\.php"\} → ошибка: Путь не найден: f\.php Другие…/);
    assert.match(text, /#195 read_file \{"path":"f39\.php"\} → 100 симв\./);
    assert.ok(!text.includes('Заметка сохранена'), 'результаты note в ход не попадают');
    assert.equal(new ChatFolder(0.5, 0.9, 0).to(), 0.5, 'to не больше at');
    assert.equal(new ChatFolder(0.5, 0.3, 0).keepTurns(), 1);
});

/** @param {import('node:test').TestContext} t */
function memory(t, limit = 2000) {
    const root = fs.realpathSync(tmpDir(t));
    fs.writeFileSync(path.join(root, 'MEMORY.md'), '# MEMORY.md\n\n## 1. What\n\nСкелет.\n\n## 4. Constants\n\n- timeout 600\n\n```bash\n# не заголовок\n```\n\n### 4.1 Tools\n\n- max 8000\n\n## 9. History\n\nСм. JOURNAL.md.\n');
    fs.writeFileSync(path.join(root, 'README.md'), '# README\n');
    const runner = new ToolRunner(new ToolRegistry(cfg.tools_file, cfg.allowed_commands), root, 5);
    new MemoryTools(root, ['MEMORY.md', 'ISSUE.md', 'JOURNAL.md'], 'MEMORY.md', limit).register(runner);
    return { root, runner, run: (a) => runner.run('memory_update', JSON.stringify(a), 2000), mem: () => fs.readFileSync(path.join(root, 'MEMORY.md'), 'utf8') };
}

test('memory_update: правки разделов и защита', async (t) => {
    const { root, runner, run, mem } = memory(t);
    assert.ok(runner.names().includes('memory_update'));
    assert.ok(runner.hints().includes('ISSUE.md'));
    assert.match(runner.apiTools().find((x) => x.function.name === 'memory_update')?.function.parameters.properties.file.description ?? '',
        /^Файл: MEMORY\.md, ISSUE\.md, JOURNAL\.md \(по умолчанию MEMORY\.md\)$/);

    await run({ mode: 'replace', heading: 'Constants', content: '- timeout 60\n\n### 4.1 Tools\n\n- max 4000' });
    assert.ok(mem().includes('## 4. Constants\n\n- timeout 60\n\n### 4.1 Tools\n\n- max 4000\n\n## 9. History') && !mem().includes('не заголовок'));
    const before = mem();
    assert.match(await run({ mode: 'replace', heading: 'History', content: '## 6. Новый\n\nтекст' }), /^Ошибка: В content заголовок «6\. Новый» уровня 2/);
    assert.equal(mem(), before);

    for (const bad of ['README.md', '../MEMORY.md', '/etc/passwd', 'sub/MEMORY.md']) {
        assert.match(await run({ file: bad, mode: 'append', heading: 'x', content: 'y' }), /^Ошибка: Править можно только/, bad);
    }
    assert.match(await run({ mode: 'drop', heading: 'History', content: 'x' }), /^Ошибка: mode: replace \| append \| prepend \| create/);
    assert.match(await run({ file: 'ISSUE.md', mode: 'append', heading: 'x', content: 'y' }), /ещё нет — создай его разделом/);
    assert.match(await run({ mode: 'append', heading: 'History', content: 'длинно '.repeat(400) }), /^Ошибка: MEMORY\.md станет \d+ байт — больше лимита 2000/);
    assert.match(await run({ mode: 'append', heading: 'History', content: 'x'.repeat(16001) }), /content длиннее 16000 символов/);

    fs.symlinkSync(path.join(root, 'README.md'), path.join(root, 'ISSUE.md'));
    assert.match(await run({ file: 'ISSUE.md', mode: 'append', heading: 'README', content: 'x' }), /символьная ссылка/);
    assert.equal(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), '# README\n');
    assert.deepEqual(fs.readdirSync(root).filter((f) => f.endsWith('.tmp')), [], 'временных файлов не осталось');

    fs.chmodSync(path.join(root, 'MEMORY.md'), 0o640);
    await run({ mode: 'append', heading: 'What', content: 'ещё' });
    assert.equal(fs.statSync(path.join(root, 'MEMORY.md')).mode & 0o777, 0o640, 'права файла сохранены');

    const off = new ToolRunner(new ToolRegistry(cfg.tools_file, cfg.allowed_commands), root, 5);
    new MemoryTools(root, []).register(off);
    assert.ok(!off.names().includes('memory_update'), 'пустой список файлов — инструмента нет');
    assert.throws(() => new MemoryTools('/нет/такого'), /Корень проекта не найден/);
});
