import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandExists, passthru, run } from '../lib/support/process.js';

const node = process.execPath;
const js = (code) => [node, '-e', code];

test('run: код выхода, stdout и stderr, без shell', async () => {
    const r = await run(js('process.stdout.write("out;$(id)"); process.stderr.write("err"); process.exit(3)'));
    assert.deepEqual([r.code, r.out, r.err, r.timedOut, r.cut], [3, 'out;$(id)', 'err', false, false]);
    const echo = await run(['echo', '$HOME', '*', ';', 'ls']);
    assert.equal(echo.out, '$HOME * ; ls\n', 'аргументы не раскрываются shell');
});

test('run: stdin — null это /dev/null, строка — на вход', async () => {
    assert.equal((await run(js('let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write("["+s+"]"))'))).out, '[]');
    assert.equal((await run(['cat'], { stdin: 'привет' })).out, 'привет');
});

test('run: таймаут убивает процесс, отдаёт накопленное', async () => {
    const t0 = Date.now();
    const r = await run(js('process.stdout.write("начало\\n"); setTimeout(()=>{}, 10000)'), { timeout: 0.3 });
    assert.ok(Date.now() - t0 < 3000);
    assert.equal(r.timedOut, true);
    assert.equal(r.out, 'начало\n');
    assert.equal(r.code, 143, 'SIGTERM → 128+15, как в shell');
});

test('run: лимит вывода обрезает и останавливает процесс', async () => {
    const r = await run(js('const b="x".repeat(65536); setInterval(()=>process.stdout.write(b), 1)'), { maxBytes: 100_000, timeout: 5 });
    assert.equal(r.cut, true);
    assert.equal(r.timedOut, false);
    assert.ok(r.outBytes.length > 100_000 && r.outBytes.length < 1_000_000);
});

test('run: битый UTF-8 не ломает текст, cwd учитывается', async () => {
    const r = await run(js('process.stdout.write(Buffer.from([0x41, 0xff, 0x42]))'));
    assert.equal(r.out, 'A�B');
    assert.equal((await run(['pwd'], { cwd: '/tmp' })).out.trim(), '/tmp');
});

test('run: несуществующая программа — ошибка запуска', async () => {
    await assert.rejects(run(['нет-такой-программы-123']), /Не удалось запустить нет-такой-программы-123/);
});

test('commandExists и passthru', async () => {
    assert.ok(commandExists('ls'));
    assert.ok(commandExists(node));
    assert.ok(!commandExists('нет-такой-программы-123'));
    assert.ok(!commandExists('/etc/passwd'), 'не исполняемый');
    assert.ok(!commandExists('ls', ''), 'пустой PATH');
    assert.equal(await passthru(js('process.exit(4)')), 4);
});
