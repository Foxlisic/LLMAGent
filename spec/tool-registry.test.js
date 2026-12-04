import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { loadConfig } from '../config.js';
import { DEFAULT_MAX_OUTPUT, HANDLERS, ToolRegistry, placeholders } from '../lib/tools/registry.js';
import { ALLOWED, BASIC, registryWith } from './helpers/tools.js';

test('storage/tool.json проекта загружается и проходит проверку', () => {
    const cfg = loadConfig({ env: {} });
    const reg = new ToolRegistry(cfg.tools_file, cfg.allowed_commands);
    assert.ok(reg.names().includes('read_file'));
    assert.ok(reg.all().length >= reg.names().length);
});

test('загрузка, активные, get, isEnabled', (t) => {
    const { registry } = registryWith(t, BASIC);
    assert.deepEqual(registry.all().map((x) => x.name), ['read_file', 'head_file', 'search', 'list_dir', 'note']);
    assert.deepEqual(registry.names(), ['read_file', 'head_file', 'search', 'note']);
    assert.equal(registry.get('nope'), null);
    assert.equal(ToolRegistry.isEnabled({ name: 'a', description: 'b', disabled: 0 }), true);
    assert.equal(ToolRegistry.isEnabled({ name: 'a', description: 'b', disabled: true }), false);
});

test('validate: имя, описание, disabled, программа, плейсхолдеры, типы, лимиты', (t) => {
    const { registry } = registryWith(t, BASIC);
    const v = (tool, old = null) => registry.validate(tool, old);
    assert.deepEqual(v({ name: 'Bad-Name', description: '', disabled: 2, command: ['bash', '-c', '{x}'], params: { y: { type: 'float' } }, max_output_chars: 50 }), [
        'Имя «Bad-Name»: только латиница в нижнем регистре, цифры и _, от 2 символов',
        'Нужно описание — по нему модель выбирает инструмент',
        'disabled: 0 или 1',
        'Программа «bash» не в списке разрешённых: rg, cat, head, tail, wc, ls, file (storage/config.json → allowed_commands)',
        'В команде есть {x}, но нет параметра «x»',
        'Параметр «y»: тип должен быть string|integer|path',
        'Параметр «y» не используется в команде',
        'max_output_chars должен быть не меньше 100',
    ]);
    assert.deepEqual(v({ name: 'search', description: 'd', command: ['rg'] }), ['Инструмент «search» уже есть']);
    assert.deepEqual(v({ name: 'search', description: 'd', command: ['rg'] }, 'search'), [], 'при редактировании своё имя можно');
    assert.deepEqual(v({ name: 'x1', description: 'd' }), ['Пустая команда']);
    assert.deepEqual(v({ name: 'x1', description: 'd', handler: 'evil.run', command: ['ls'] }), [
        `Неизвестный обработчик «evil.run». Есть: ${HANDLERS.join(', ')}`, 'Нужно что-то одно: command или handler']);
    assert.deepEqual(v({ name: 'x1', description: 'd', handler: 'doc.outline', params: { p: { type: 'path' } } }), [], 'у обработчика параметры не в команде');
    const outline = { name: 'x1', description: 'd', handler: 'doc.outline', params: { p: { type: 'path' } } };
    assert.deepEqual(v({ ...outline, label: 'Оглавление', brief: '"{p}"[, {q}]' }), ['brief: нет параметра «q»']);
    assert.deepEqual(v({ ...outline, label: 5, brief: [] }), ['label: строка', 'brief: строка']);
});

test('save / rename / remove / setEnabled пишут файл атомарно', (t) => {
    const { registry, file } = registryWith(t, BASIC);
    registry.save({ name: 'tail_file', description: 'Конец', command: ['tail', '--', '{path}'], params: { path: { type: 'path', required: true } } });
    registry.save({ ...registry.get('read_file'), name: 'cat_file' }, 'read_file');
    assert.deepEqual(registry.all().map((x) => x.name), ['head_file', 'search', 'list_dir', 'note', 'tail_file', 'cat_file'],
        'переименованный — в конце, как в PHP');
    assert.ok(registry.setEnabled('list_dir', true));
    assert.equal(registry.setEnabled('nope', true), false);
    assert.ok(registry.remove('note'));
    assert.equal(registry.remove('note'), false);
    const reread = new ToolRegistry(file, ALLOWED);
    assert.deepEqual(reread.names(), ['head_file', 'search', 'list_dir', 'tail_file', 'cat_file']);
    assert.equal(reread.get('list_dir')?.disabled, 0);
    assert.ok(!fs.existsSync(file + '.tmp'));
    assert.throws(() => registry.save({ name: 'x', description: '' }), /Имя «x».*\nНужно описание/s);
});

test('сохранение не меняет формат tool.json проекта (команда в одну строку)', (t) => {
    const cfg = loadConfig({ env: {} });
    const { file } = registryWith(t, []);
    fs.copyFileSync(cfg.tools_file, file);
    const reg = new ToolRegistry(file, cfg.allowed_commands);
    reg.setEnabled(reg.all()[0].name, ToolRegistry.isEnabled(reg.all()[0]));
    assert.equal(fs.readFileSync(file, 'utf8'), fs.readFileSync(cfg.tools_file, 'utf8'));
});

test('apiTools: только активные, типы, обязательные, значение по умолчанию в описании', (t) => {
    const { registry } = registryWith(t, BASIC);
    const api = registry.apiTools();
    assert.deepEqual(api.map((x) => x.function.name), ['read_file', 'head_file', 'search', 'note']);
    assert.deepEqual(api[1], {
        type: 'function',
        function: {
            name: 'head_file', description: 'Начало файла',
            parameters: { type: 'object', required: ['path'], properties: {
                path: { type: 'string', description: 'Путь' },
                lines: { type: 'integer', description: 'Строк (по умолчанию: 3)' },
            } },
        },
    });
    const { registry: empty } = registryWith(t, [{ name: 'xx', description: 'd', command: ['ls'] }]);
    assert.equal(JSON.stringify(empty.apiTools()[0].function.parameters), '{"type":"object","properties":{},"required":[]}',
        'пустые параметры — объект {}, не массив');
});

test('ошибки файла и placeholders', (t) => {
    assert.throws(() => new ToolRegistry('/нет/tool.json', ALLOWED), /Нет файла инструментов/);
    const { file } = registryWith(t, []);
    fs.writeFileSync(file, '{"tools": 1}');
    assert.throws(() => new ToolRegistry(file, ALLOWED), /ожидается JSON вида/);
    fs.writeFileSync(file, JSON.stringify({ tools: [{ name: 'bad', description: 'd', command: ['bash'] }] }));
    assert.throws(() => new ToolRegistry(file, ALLOWED), /инструмент «bad»:\nПрограмма «bash»/);
    assert.deepEqual(placeholders(['a', '{x}', '{x}', 'pre{y}', '{Z}', '{z_1}']), ['x', 'z_1']);
    assert.equal(DEFAULT_MAX_OUTPUT, 8000);
});
