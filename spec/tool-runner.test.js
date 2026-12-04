import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ToolFailure } from '../lib/tools/failure.js';
import { ToolRunner, toInt, truncate } from '../lib/tools/runner.js';
import { commandExists } from '../lib/support/process.js';
import { BASIC, project, registryWith } from './helpers/tools.js';

/** @param {import('node:test').TestContext} t */
/** search — это rg: без него (песочница со старым образом, голая система) такие проверки пропускаются */
const NO_RG = commandExists('rg') ? false : 'нет rg (ripgrep) — проверки search пропущены';

/** @param {import('node:test').TestContext} t */
function setup(t, tools = BASIC, timeout = 5) {
    const { registry } = registryWith(t, tools);
    const p = project(t);
    const runner = new ToolRunner(registry, p.root, timeout);
    const call = (name, args = {}, max = 8000) => runner.run(name, typeof args === 'string' ? args : JSON.stringify(args), max);
    return { ...p, registry, runner, call };
}

test('корень: realpath, несуществующий — ошибка', (t) => {
    const { runner, root } = setup(t);
    assert.equal(runner.root(), root);
    const { registry } = registryWith(t, []);
    assert.throws(() => new ToolRunner(registry, '/нет/такой/папки'), /Корень проекта не найден/);
});

test('disable: выключенные в сеансе инструменты модель не видит, вызов — ошибка; tool.json не меняется', async (t) => {
    const { runner, registry, call } = setup(t);
    runner.disable(['read_file']);
    assert.ok(!runner.names().includes('read_file') && runner.names().includes('head_file'));
    assert.ok(!runner.apiTools().some((x) => x.function.name === 'read_file'));
    assert.match(await call('read_file', { path: 'src/a.txt' }), /^Ошибка: Инструмент «read_file» отключён/);
    assert.ok(registry.names().includes('read_file'));
});

test('команда: путь от корня, необязательный параметр по умолчанию, целое', async (t) => {
    const { call } = setup(t);
    assert.equal(await call('read_file', { path: 'src/a.txt' }), 'один\nдва\nтри\nчетыре\n');
    assert.equal(await call('head_file', { path: 'src/a.txt' }), 'один\nдва\nтри\n', 'lines по умолчанию 3');
    assert.equal(await call('head_file', { path: './src/../src/a.txt', lines: '2' }), 'один\nдва\n');
    assert.equal(await call('head_file', { path: 'src/a.txt', lines: 1 }), 'один\n');
});

test('search (rg): path по умолчанию «.», путь от корня', { skip: NO_RG }, async (t) => {
    const { call } = setup(t);
    assert.equal(await call('search', { pattern: 'два' }), './src/a.txt:2:два\n', 'path по умолчанию «.» — как в PHP');
    assert.equal(await call('search', { pattern: 'два', path: 'src' }), 'src/a.txt:2:два\n');
});

test('rg без совпадений — «Ничего не найдено.»', { skip: NO_RG }, async (t) => {
    const { call } = setup(t);
    assert.equal(await call('search', { pattern: 'нет-такого-текста' }), 'Ничего не найдено.');
});

test('ошибки параметров: текст для модели + список других инструментов', async (t) => {
    const { call } = setup(t);
    const others = '\nДругие инструменты: head_file, search.'; // note без обработчика не предлагается
    assert.equal(await call('read_file', {}), 'Ошибка: Не указан обязательный параметр «path»' + others);
    assert.equal(await call('read_file', { path: '' }), 'Ошибка: Не указан обязательный параметр «path»' + others);
    assert.equal(await call('read_file', { path: ['a'] }), 'Ошибка: Параметр «path» должен быть строкой или числом' + others);
    assert.match(await call('head_file', { path: 'src/a.txt', lines: '2.5' }), /^Ошибка: Параметр «lines» должен быть целым числом/);
    assert.match(await call('head_file', { path: 'src/a.txt', lines: '05' }), /целым числом/, 'ведущий ноль — как FILTER_VALIDATE_INT');
    assert.match(await call('read_file', 'не json'), /^Ошибка: Аргументы должны быть JSON-объектом/);
    assert.match(await call('read_file', '"строка"'), /JSON-объектом/);
    assert.equal(await call('read_file', '  '), 'Ошибка: Не указан обязательный параметр «path»' + others, 'пустые аргументы = {}');
    assert.match(await call('nope'), /^Ошибка: Неизвестный инструмент «nope»\nДругие инструменты: read_file/);
    assert.match(await call('list_dir'), /^Ошибка: Инструмент «list_dir» отключён/);
});

test('пути: вне корня, через симлинк наружу, несуществующий, абсолютный внутри', async (t) => {
    const { call, root, outside } = setup(t);
    assert.match(await call('read_file', { path: '../etc/passwd' }), /^Ошибка: Путь (не найден|вне проекта)/);
    assert.match(await call('read_file', { path: '/etc/passwd' }), /^Ошибка: Путь вне проекта: \/etc\/passwd/);
    assert.match(await call('read_file', { path: 'link.txt' }), /^Ошибка: Путь вне проекта: link\.txt/, 'симлинк наружу');
    assert.match(await call('read_file', { path: path.join(outside, 'secret.txt') }), /вне проекта/);
    assert.match(await call('read_file', { path: 'нет.txt' }), /^Ошибка: Путь не найден: нет\.txt/);
    assert.equal(await call('read_file', { path: path.join(root, 'src/a.txt') }), 'один\nдва\nтри\nчетыре\n');
    assert.equal(setup(t).runner.resolvePath('.'), '.');
});

test('лимит размера файла и папка вместо файла', async (t) => {
    const { call } = setup(t);
    assert.match(await call('read_file', { path: 'big.txt' }),
        /^Ошибка: Файл big\.txt слишком большой: 500 Б при лимите 100 Б\. Целиком его открыть нельзя — найди нужные места другим инструментом \(например, поиском с path=big\.txt\)\./);
    assert.match(await call('read_file', { path: 'src' }), /^Ошибка: src — это папка, а не файл/);
});

test('бинарный файл не читается', async (t) => {
    const { call } = setup(t, [{ ...BASIC[0], max_file_bytes: undefined }]);
    assert.equal(await call('read_file', { path: 'bin.dat' }), 'Ошибка: Похоже на бинарный файл — такие не читаем');
});

test('обрезка вывода: по границе строки, в символах (эмодзи — один символ)', async (t) => {
    const { call, root } = setup(t, [{ ...BASIC[0], max_file_bytes: undefined }]);
    fs.writeFileSync(path.join(root, 'lines.txt'), Array.from({ length: 50 }, (_, i) => `строка ${i}`).join('\n'));
    const out = await call('read_file', { path: 'lines.txt' }, 100);
    assert.match(out, /^строка 0\n[\s\S]*\n\n\[Обрезано: показано \d+ строк, всего \d+ символов\. Сузь запрос — точнее шаблон или путь\.\]$/);
    assert.ok(!out.split('\n\n[')[0].endsWith('стр'), 'не посреди строки');
    assert.equal(await call('read_file', { path: 'emoji.txt' }, 8000), '🦔'.repeat(10));
});

test('truncate и toInt отдельно (как mb_* и FILTER_VALIDATE_INT в PHP)', () => {
    assert.equal(truncate('abc', 5, false), 'abc');
    assert.equal(truncate('🦔🦔🦔', 3, false), '🦔🦔🦔');
    assert.equal(truncate('🦔🦔🦔🦔', 2, false), '🦔🦔\n\n[Обрезано: показано 1 строк, всего 4 символов. Сузь запрос — точнее шаблон или путь.]');
    assert.equal(truncate('aaaa\nbbbbbbbb', 8, false).split('\n\n')[0], 'aaaa\nbbb', 'перевод строки раньше половины — не режем по нему');
    assert.equal(truncate('aaaaaa\nbb', 8, false).split('\n\n')[0], 'aaaaaa');
    assert.match(truncate('a', 5, true), /вывод был длиннее/);
    for (const [v, want] of [[5, 5], ['5', 5], [' -7 ', -7], ['+3', 3], ['0', 0], ['-0', 0], [1.0, 1], ['05', null], ['1.0', null], ['1e3', null], [2.5, null], ['', null], [true, 1], [false, null]]) {
        assert.equal(toInt(v), want, JSON.stringify(v));
    }
});

test('таймаут команды', async (t) => {
    const { registry } = registryWith(t, [{ name: 'slow', description: 'd', command: ['tail', '-f', '--', '{path}'], params: { path: { type: 'path', required: true } } }]);
    const p = project(t);
    const runner = new ToolRunner(registry, p.root, 0.3);
    assert.match(await runner.run('slow', '{"path":"src/a.txt"}', 8000), /^один\n[\s\S]*\[Обрезано: показано \d+ строк, вывод был длиннее/,
        'вывод был — отдаём его с пометкой');
    fs.writeFileSync(path.join(p.root, 'empty.txt'), '');
    assert.equal(await runner.run('slow', '{"path":"empty.txt"}', 8000), 'Ошибка: Команда не уложилась в 0.3 с — сузь запрос');
});

test('программа не установлена, ошибка команды без вывода', async (t) => {
    const { registry } = registryWith(t, [
        { name: 'listing', description: 'd', command: ['ls', '--', '{path}'], params: { path: { type: 'string', required: true } } },
    ]);
    const p = project(t);
    const runner = new ToolRunner(registry, p.root);
    // Текст ошибки ls зависит от системы: язык (cannot access / невозможно получить доступ) и экранирование
    // не-ASCII имён в локали C. Проверяем только то, что от неё не зависит: код, программа, путь (латиницей).
    assert.match(await runner.run('listing', '{"path":"missing-dir"}', 8000), /^Ошибка: код 2: ls: .*missing-dir/);
    registry.tools.get('listing').command = ['нет-такой-программы', '{path}'];
    assert.match(await runner.run('listing', '{"path":"x"}', 8000), /^Ошибка: Программа «нет-такой-программы» не установлена/);
});

test('обработчики: регистрация, описание, подсказки, ошибки', async (t) => {
    const { runner, call } = setup(t);
    assert.deepEqual(runner.names(), ['read_file', 'head_file', 'search'], 'без обработчика note не предлагается');
    assert.equal(await call('note', { text: 'x' }).then((s) => s.split('\n')[0]), 'Ошибка: Инструмент сейчас недоступен (не подключён обработчик agent.note)');

    let seen = null;
    runner.addHandler('agent.note', async (v, max) => {
        seen = [v, max];
        if (v.text === 'boom') throw new Error('сломалось');
        if (v.text === 'tool') throw new ToolFailure('для модели');
        if (v.text === 'bug') throw new TypeError('ошибка программы');
        return v.text === 'empty' ? '' : 'Сохранено: ' + v.text;
    }, 'Подсказка про заметки');
    runner.describeHandler('agent.note', 'Точное описание', { text: 'Что запомнить', nope: 'x' });
    runner.describeHandler('doc.outline', 'не подключён — игнор');

    assert.deepEqual(runner.names(), ['read_file', 'head_file', 'search', 'note']);
    assert.equal(runner.hints(), 'Подсказка про заметки');
    const note = runner.apiTools().find((x) => x.function.name === 'note');
    assert.equal(note?.function.description, 'Точное описание');
    assert.deepEqual(note?.function.parameters.properties, { text: { type: 'string', description: 'Что запомнить' } });

    assert.equal(await call('note', { text: 'привет' }, 300), 'Сохранено: привет');
    assert.deepEqual(seen, [{ text: 'привет' }, 300]);
    assert.equal(await call('note', { text: 'empty' }), '(пустой вывод)');
    assert.match(await call('note', { text: 'boom' }), /^Ошибка: сломалось\nДругие инструменты:/);
    assert.match(await call('note', { text: 'tool' }), /^Ошибка: для модели/);
    await assert.rejects(call('note', { text: 'bug' }), TypeError, 'ошибка программы не прячется от разработчика');
    assert.equal(await call('note', { text: 'x'.repeat(500) }, 50), 'Сохранено: ' + 'x'.repeat(89)
        + '\n\n[Обрезано: показано 1 строк, всего 511 символов. Сузь запрос — точнее шаблон или путь.]', 'лимит не меньше 100');
});

test('setPrompts: подсказка обработчика заменяется своей по ключу; без своей — встроенная', async (t) => {
    const { loadConfig } = await import('../config.js');
    const { ToolRegistry } = await import('../lib/tools/registry.js');
    const { DocTools, HINT } = await import('../lib/tools/doc-tools.js');
    const cfg = loadConfig({ env: {} });
    const { root } = project(t);
    const runner = new ToolRunner(new ToolRegistry(cfg.tools_file, cfg.allowed_commands), root, 5);
    new DocTools(runner.root()).register(runner);
    assert.equal(runner.hints(), HINT);
    runner.setPrompts({ docs: 'Свои правила для .md.' });
    assert.equal(runner.hints(), 'Свои правила для .md.');
});
