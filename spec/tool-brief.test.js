// Краткая запись вызова инструмента для окна (lib/tools/brief.js) и подписи всех инструментов storage/tool.json
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../config.js';
import { describeCall, fill, resultSummary } from '../lib/tools/brief.js';
import { ToolRegistry } from '../lib/tools/registry.js';

test('fill: значения, необязательные части [ … ] выпадают целиком при пустом параметре', () => {
    assert.equal(fill('"{pattern}"[ в "{path}"]', { pattern: 'TODO', path: 'lib' }), '"TODO" в "lib"');
    assert.equal(fill('"{pattern}"[ в "{path}"]', { pattern: 'TODO' }), '"TODO"');
    assert.equal(fill('[{file}: ]{mode}[ § "{heading}"]', { mode: 'append', heading: '' }), 'append');
    assert.equal(fill('"{text}"', { text: 'много\n  строк\tв одной' }), '"много строк в одной"');
    assert.equal(fill('{n}', { n: 5 }), '5');
    assert.equal(fill('{x}', { x: 'я'.repeat(80) }), 'я'.repeat(59) + '…', 'значение до 60 символов');
});

test('describeCall: label, шаблон, default параметра, без шаблона — первый обязательный, неизвестный инструмент', () => {
    const tool = (extra) => ({
        name: 'list_dir', description: 'd', handler: 'x',
        params: { path: { type: 'path', default: '.' }, deep: { type: 'integer', required: true } }, ...extra,
    });
    assert.deepEqual(describeCall(tool({ label: 'Содержимое директории', brief: '["{path}"]' }), 'list_dir', '{}'),
        { label: 'Содержимое директории', brief: '"."' }, 'пусто в вызове — default');
    assert.deepEqual(describeCall(tool({ label: 'Л', brief: '["{path}"]' }), 'list_dir', '{"path":"src"}').brief, '"src"');
    assert.deepEqual(describeCall(tool({}), 'list_dir', '{"deep":2}'), { label: 'list_dir', brief: '"2"' }, 'без шаблона — первый обязательный');
    assert.deepEqual(describeCall(null, 'nope', '{"a":1}'), { label: 'nope', brief: '' });
    assert.deepEqual(describeCall(tool({ brief: '"{path}"' }), 'list_dir', 'не json').brief, '"."', 'неверный JSON — как без аргументов');
    assert.equal([...describeCall(tool({ brief: '{path} {path} {path}' }), 'list_dir', JSON.stringify({ path: 'x'.repeat(60) })).brief].length, 120);
});

test('resultSummary: размер в символах или первая строка ошибки', () => {
    assert.equal(resultSummary('привет'), '6 симв.');
    assert.equal(resultSummary('Ошибка: нет файла\nподробности'), 'Ошибка: нет файла');
});

test('storage/tool.json: у каждого инструмента label и brief, краткая запись как в окне', () => {
    const config = loadConfig({ env: {} });
    const registry = new ToolRegistry(config.tools_file, config.allowed_commands);
    for (const t of registry.all()) {
        assert.ok(t.label && t.brief, `у «${t.name}» есть label и brief`);
        assert.deepEqual(registry.validate(t, t.name), [], t.name);
    }
    const line = (name, args, result) => {
        const { label, brief } = describeCall(registry.get(name), name, JSON.stringify(args));
        return `[${label}] ${brief} → ${resultSummary(result)}`;
    };
    assert.equal(line('doc_outline', { path: 'ISSUE.md' }, 'x'.repeat(303)), '[Чтение оглавления] "ISSUE.md" → 303 симв.');
    assert.equal(line('list_dir', { path: '.' }, 'x'.repeat(1136)), '[Содержимое директории] "." → 1136 симв.');
    assert.equal(line('search', { pattern: 'TODO', path: 'lib' }, 'a'), '[Поиск] "TODO" в "lib" → 1 симв.');
    assert.equal(line('sandbox_run', { code: '<?php', filename: 'a.php' }, 'a'), '[Запуск кода в песочнице] "a.php" → 1 симв.');
});
