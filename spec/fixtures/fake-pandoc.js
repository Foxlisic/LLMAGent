#!/usr/bin/env node
// Подставной pandoc / PDF-движок для тестов pandoc_convert (PHP и Node): `fake-pandoc.js ИМЯ аргументы…`.
//
// --version → «ИМЯ 9.99». Иначе пишет argv строкой JSON в FAKE_PANDOC_LOG и создаёт файл --output с
// формат/стили/исходник (по нему видно, что дошло до pandoc). FAKE_PANDOC_FAIL=1 — ошибка (код 2),
// FAKE_PANDOC_FAIL=124 — «не успел» (код 124), FAKE_PANDOC_FAIL=empty — код 0, но файла нет.
import fs from 'node:fs';

const [name, ...args] = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') {
    process.stdout.write(`${name} 9.99\n`);
    process.exit(0);
}
if (process.env.FAKE_PANDOC_LOG) {
    fs.appendFileSync(process.env.FAKE_PANDOC_LOG, JSON.stringify(args) + '\n');
}
const fail = process.env.FAKE_PANDOC_FAIL ?? '';
if (fail === '1') {
    process.stderr.write('pandoc: ошибка разбора\n');
    process.exit(2);
}
if (fail === '124') {
    process.exit(124);
}
if (fail === 'empty') {
    process.exit(0);
}
let out = null;
let to = null;
let css = null;
let input = null;
for (const a of args) {
    if (a.startsWith('--output=')) out = a.slice(9);
    else if (a.startsWith('--to=')) to = a.slice(5);
    else if (a.startsWith('--css=')) css = a.slice(6);
    else if (!a.startsWith('--')) input = a;
}
if (out === null) {
    process.stderr.write('fake pandoc: нет --output\n');
    process.exit(3);
}
const read = (p) => (p !== null && fs.existsSync(p) && fs.statSync(p).isFile() ? fs.readFileSync(p, 'utf8') : '-');
fs.writeFileSync(out, `to=${to}\ncss=${read(css)}\ninput=${read(input)}`);
