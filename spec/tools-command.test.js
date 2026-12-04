import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { ToolsCommand, joinCommand, splitCommand } from '../cli/tools-command.js';
import { ToolRegistry } from '../lib/tools/registry.js';
import { ALLOWED, BASIC, registryWith } from './helpers/tools.js';

/**
 * @param {ToolRegistry} registry
 * @param {string[]} args
 * @param {string} [input] ответы построчно
 */
async function cmd(registry, args, input = '') {
    const inp = new PassThrough();
    const out = new PassThrough();
    let text = '';
    out.on('data', (d) => (text += d));
    inp.end(input);
    const code = await new ToolsCommand(registry, { input: inp, output: out }).run(args);
    return { code, text };
}

test('list: все инструменты, отключённые помечены, параметры и лимиты', async (t) => {
    const { registry } = registryWith(t, BASIC);
    const { code, text } = await cmd(registry, ['list']);
    assert.equal(code, 0);
    assert.match(text, /\nread_file\n  Прочитать файл\n  команда:  cat -- \{path\}\n  \{path\}: path, обязательный — Путь\n  лимиты:   вывод до 8000 симв\., файл до 100 байт\n/);
    assert.match(text, /\nlist_dir \(отключён\)\n/);
    assert.match(text, /\{lines\}: integer, необязательный, по умолчанию 3 — Строк/);
    assert.match(text, /обработчик: agent\.note \(встроенный\)/);
    assert.match(text, /Разрешённые программы: rg, cat, head, tail, wc, ls, file\n$/);
    assert.ok(!text.includes('\x1b['), 'не терминал — без цвета');
});

test('add: вопрос-ответ, параметры из команды, сохранение', async (t) => {
    const { registry, file } = registryWith(t, BASIC);
    const answers = ['count_words', 'Сколько слов в файле', '', 'wc -w -- {path}',
        'path', 'Файл', 'y', '', '5000', 'y'].join('\n') + '\n';
    const { code, text } = await cmd(registry, ['add'], answers);
    assert.equal(code, 0, text);
    assert.match(text, /Сохранено\n$/);
    assert.deepEqual(new ToolRegistry(file, ALLOWED).get('count_words'), {
        name: 'count_words', description: 'Сколько слов в файле', disabled: 0, command: ['wc', '-w', '--', '{path}'],
        params: { path: { type: 'path', description: 'Файл', required: true } }, max_output_chars: 8000, max_file_bytes: 5000,
    });
});

test('add: ошибки проверки — не сохраняется; конец ввода — отмена', async (t) => {
    const { registry } = registryWith(t, BASIC);
    const r = await cmd(registry, ['add'], ['search', 'дубль', '', 'bash -c {x}', 'string', 'x', 'y', '', ''].join('\n') + '\n');
    assert.equal(r.code, 1);
    assert.match(r.text, /Не сохранено:\n  Инструмент «search» уже есть\n  Программа «bash» не в списке разрешённых/);
    const cut = await cmd(registry, ['add'], 'name_only\n');
    assert.equal(cut.code, 1);
    assert.match(cut.text, /Ввод закончился — отменено\n$/);
    assert.equal(registry.get('name_only'), null);
});

test('edit: Enter оставляет значения, переименование, обработчик без команды', async (t) => {
    const { registry } = registryWith(t, BASIC);
    const r = await cmd(registry, ['edit', 'head_file'], [
        'first_lines', '', '', '', // имя, описание, активен, команда
        '', '', 'n', '7', // {lines}: тип, описание, необязательный, по умолчанию 7
        '', '', '', // {path}: тип, описание, обязательный
        '', '', 'y', // вывод, размер файла, сохранить
    ].join('\n') + '\n');
    assert.equal(r.code, 0, r.text);
    assert.equal(registry.get('head_file'), null);
    assert.deepEqual(registry.get('first_lines')?.params?.lines, { type: 'integer', description: 'Строк', required: false, default: '7' });
    assert.deepEqual(registry.get('first_lines')?.command, ['head', '-n', '{lines}', '--', '{path}']);
    const h = await cmd(registry, ['edit', 'note'], ['', 'Новая заметка', 'n', '', '', '', '', 'y'].join('\n') + '\n');
    assert.equal(h.code, 0, h.text);
    assert.equal(registry.get('note')?.handler, 'agent.note');
    assert.equal(registry.get('note')?.disabled, 1);
    assert.equal((await cmd(registry, ['edit', 'nope'])).code, 1);
});

test('label/brief: видны в list, переживают edit', async (t) => {
    const { registry } = registryWith(t, BASIC.map((x) => (x.name === 'read_file' ? { ...x, label: 'Чтение файла', brief: '"{path}"' } : x)));
    assert.match((await cmd(registry, ['list'])).text, /\nread_file\n  Прочитать файл\n  в окне:   \[Чтение файла\] "\{path\}"\n/);
    const r = await cmd(registry, ['edit', 'read_file'], ['', 'Файл целиком', '', '', '', '', '', '', '', 'y'].join('\n') + '\n');
    assert.equal(r.code, 0, r.text);
    assert.deepEqual([registry.get('read_file')?.description, registry.get('read_file')?.label, registry.get('read_file')?.brief],
        ['Файл целиком', 'Чтение файла', '"{path}"']);
});

test('remove (с подтверждением), enable/disable, справка', async (t) => {
    const { registry } = registryWith(t, BASIC);
    assert.match((await cmd(registry, ['remove', 'search'], '\n')).text, /Отменено/);
    assert.ok(registry.get('search'));
    assert.match((await cmd(registry, ['remove', 'search'], 'да\n')).text, /Удалено/);
    assert.equal(registry.get('search'), null);
    assert.match((await cmd(registry, ['enable', 'list_dir'])).text, /«list_dir» включён/);
    assert.match((await cmd(registry, ['disable', 'read_file'])).text, /«read_file» отключён/);
    assert.deepEqual(registry.names(), ['head_file', 'list_dir', 'note']);
    assert.equal((await cmd(registry, ['enable', 'nope'])).code, 1);
    const u = await cmd(registry, ['remove']);
    assert.equal(u.code, 1);
    assert.match(u.text, /tools disable NAME/);
});

test('splitCommand / joinCommand', () => {
    assert.deepEqual(splitCommand(`rg -n -- {pattern} 'a b' "c d" ''`), ['rg', '-n', '--', '{pattern}', 'a b', 'c d', '']);
    assert.equal(joinCommand(['rg', 'a b', '', '{p}']), "rg 'a b' '' {p}");
});
