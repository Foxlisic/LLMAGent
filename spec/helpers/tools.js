// Временный tool.json и проект для тестов инструментов.
import fs from 'node:fs';
import path from 'node:path';
import { ToolRegistry } from '../../lib/tools/registry.js';
import { tmpDir } from './tmp.js';

export const ALLOWED = ['rg', 'cat', 'head', 'tail', 'wc', 'ls', 'file'];

/**
 * @param {import('node:test').TestContext} t
 * @param {object[]} tools
 */
export function registryWith(t, tools) {
    const file = path.join(tmpDir(t, 'locai-tools-'), 'tool.json');
    fs.writeFileSync(file, JSON.stringify({ tools }));
    return { file, registry: new ToolRegistry(file, ALLOWED) };
}

/** Набор инструментов как в storage/tool.json, но короче */
export const BASIC = [
    { name: 'read_file', description: 'Прочитать файл', command: ['cat', '--', '{path}'], max_file_bytes: 100,
        params: { path: { type: 'path', description: 'Путь', required: true } } },
    { name: 'head_file', description: 'Начало файла', command: ['head', '-n', '{lines}', '--', '{path}'],
        params: { path: { type: 'path', description: 'Путь', required: true }, lines: { type: 'integer', description: 'Строк', default: 3 } } },
    { name: 'search', description: 'Поиск', command: ['rg', '--line-number', '--no-heading', '--', '{pattern}', '{path}'],
        params: { pattern: { type: 'string', description: 'Шаблон', required: true }, path: { type: 'path', description: 'Где', default: '.' } } },
    { name: 'list_dir', description: 'Список', disabled: 1, command: ['ls', '-la', '--', '{path}'],
        params: { path: { type: 'path', description: 'Папка', default: '.' } } },
    { name: 'note', description: 'Заметка', handler: 'agent.note', params: { text: { type: 'string', description: 'Текст', required: true } } },
];

/** Проект с файлами для вызовов */
export function project(t) {
    const root = tmpDir(t, 'locai-proj-');
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.txt'), 'один\nдва\nтри\nчетыре\n');
    fs.writeFileSync(path.join(root, 'big.txt'), 'x'.repeat(500));
    fs.writeFileSync(path.join(root, 'bin.dat'), Buffer.from([0x41, 0, 0x42]));
    fs.writeFileSync(path.join(root, 'emoji.txt'), '🦔'.repeat(10));
    const outside = tmpDir(t, 'locai-out-');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'секрет');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'));
    return { root: fs.realpathSync(root), outside };
}
