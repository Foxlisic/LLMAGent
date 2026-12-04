// Эталон ядра агента: то, что видит модель, — системный промпт, описание инструментов, оценка контекста,
// обрезка памяти, сжатие, сводка, архив, ответы doc_*/memory_update и файлы после правок.
// Эталоны записаны, когда Node совпадал с PHP байт в байт (иначе меняется поведение модели и кеш Strata).
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../config.js';
import { ChatAgent, ChatArchive, ChatFolder, ProjectMemory, compact } from '../lib/agent/index.js';
import { Client } from '../lib/llm/index.js';
import { DocTools, MemoryTools, ToolRegistry, ToolRunner } from '../lib/tools/index.js';
import { golden } from './helpers/golden.js';
import { tmpDir } from './helpers/tmp.js';

const cfg = loadConfig({ env: {} });

/** Агент с фиксированными настройками (как в CLI) */
function agentAt(root) {
    const runner = new ToolRunner(new ToolRegistry(cfg.tools_file, cfg.allowed_commands), root, 5);
    new DocTools(runner.root()).register(runner);
    new MemoryTools(runner.root(), cfg.memory_edit_files, cfg.memory_file, cfg.memory_max_bytes).register(runner);
    return new ChatAgent(new Client({ base_url: 'http://127.0.0.1:9', model: 'm' }))
        .setContext(128000, 0.8).setContextNotice(true).setCompaction(2000).setFolding(0.6, 0.3, 2, false)
        .useMemory(ProjectMemory.load(root)).useTools(runner, 64);
}

const MEMORY = '# MEMORY.md — эталонная память\n\n## 1. What\n\nСкелет агента 🦔 / путь.\n\n## 5. Invariants\n\n1. Первый.\n';

test('системный промпт (база + память + подсказки инструментов), инструменты и оценка контекста — как в эталоне', (t) => {
    const root = fs.realpathSync(tmpDir(t));
    fs.writeFileSync(path.join(root, 'MEMORY.md'), MEMORY);
    const agent = agentAt(root);
    golden('agent-system', {
        system: agent.messages()[0].content,
        tools: JSON.parse(JSON.stringify(agent._tools?.apiTools())),
        used: agent.contextUsed(),
        limit: agent.contextLimit(),
    });
});

test('ProjectMemory: обрезка большой памяти и describe() — как в эталоне', (t) => {
    const root = fs.realpathSync(tmpDir(t));
    fs.writeFileSync(path.join(root, 'MEMORY.md'), 'Ёжик 🦔 строка памяти\n'.repeat(400));
    const m = ProjectMemory.load(root, 'MEMORY.md', 1000);
    golden('agent-memory', [m?.text, m?.describe().replaceAll(root, 'ROOT'), m?.appendTo('База')]);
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

test('ContextCompactor: история после сжатия и числа — как в эталоне', () => {
    golden('agent-compact', compact(HISTORY, 2000, [5, 6, 7, 8, 9, 10, 11, 12, 13]));
});

test('ChatFolder и ChatArchive: сводка, промпт для итога, render и search — как в эталоне', async () => {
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
    golden('agent-fold', {
        err, seen, folded: f.message(), foldedNoLlm: f2.message(), render3: a.render(3), render4: a.render(4),
        hits: [...a.search('ДОКУМЕНТАЦИИ/путь')], turnStarts: ChatFolder.turnStarts(HISTORY),
    });
});

test('DocTools и MemoryTools: ответы и файлы после правок — как в эталоне', async (t) => {
    const root = fs.realpathSync(tmpDir(t));
    fs.mkdirSync(path.join(root, 'docs'));
    fs.writeFileSync(path.join(root, 'docs/guide.md'), '# Guide\nintro\n## Install\nrun\n```bash\n# not a heading\n```\n## Config\nset\n### Config: db\ndsn\n## Usage  ##\nphp\n');
    fs.writeFileSync(path.join(root, 'MEMORY.md'), '# MEMORY\n\n## 1. What\n\nСкелет.\n\n## 5. Invariants\n\n1. Первый.\n\n## 9. History\n\nСм. JOURNAL.md.\n');
    fs.writeFileSync(path.join(root, 'JOURNAL.md'), '# JOURNAL\n\nВступление.\n\n## 2026-12-03\n\n- старая\n');
    const calls = [
        ['doc_outline', { path: 'docs/guide.md' }],
        ['doc_section', { path: 'docs/guide.md', heading: 'config' }],
        ['doc_section', { path: 'docs/guide.md', line: 11 }],
        ['doc_section', { path: 'docs/guide.md', heading: 'nope' }],
        ['doc_section', { path: 'docs/guide.md', heading: 'Install' }],
        ['memory_update', { mode: 'replace', heading: 'What', content: '## 1. What\n\nСкелет 🦔.\n' }],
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
    ];
    const agent = agentAt(root);
    const out = [];
    for (const [n, a] of calls) {
        out.push({ call: `${n} ${JSON.stringify(a).slice(0, 120)}`, result: (await agent._tools?.run(String(n), JSON.stringify(a), 8000))?.replaceAll(root, 'ROOT') });
    }
    for (const f of ['MEMORY.md', 'JOURNAL.md', 'ISSUE.md']) {
        out.push({ file: f, content: fs.existsSync(path.join(root, f)) ? fs.readFileSync(path.join(root, f), 'utf8') : false });
    }
    golden('agent-doc-memory', out);
});
