// @ts-check
import fs from 'node:fs';
import { TestRunner } from '../lib/testing/test-runner.js';
import { len, sub, trim } from '../lib/support/text.js';

/**
 * node cli/locai.js test [NAME ...] [--list] — прогон тестов из storage/tests.json на модели;
 * отчёт — в storage/test-results/ (как src/Cli/TestCommand.php).
 *
 * @typedef {{write(s: string): unknown}} Writer
 */
export class TestCommand {
    /**
     * @param {TestRunner} runner
     * @param {string} testsFile
     * @param {string} resultsDir
     * @param {?string} root
     * @param {{out?: Writer, tty?: boolean}} [io]
     */
    constructor(runner, testsFile, resultsDir, root, { out = process.stdout, tty = Boolean(process.stdout.isTTY) } = {}) {
        this.runner = runner;
        this.testsFile = testsFile;
        this.resultsDir = resultsDir;
        this.root = root;
        this.out = out;
        this.tty = tty;
    }

    /**
     * Вывод хода прогона — передаётся в TestRunner
     * @param {boolean} tty
     * @param {Writer} [out]
     * @returns {import('../lib/testing/test-runner.js').Out}
     */
    static printer(tty, out = process.stdout) {
        const c = (/** @type {string} */ code, /** @type {string} */ s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
        return (kind, text) => {
            const line = {
                title: () => '\n' + c('1', `▶ ${text}`),
                tool: () => c('2', `  [tool] ${text}`),
                sandbox: () => c('2', `  [sandbox] ${text}`),
                answer: () => '  ответ: ' + short(text),
                pass: () => '  ' + c('32', text),
                fail: () => '  ' + c('31', text),
                skip: () => '  ' + c('90', `SKIP: ${text}`),
            }[kind]?.() ?? `  ${text}`;
            out.write(line + '\n');
        };
    }

    /**
     * @param {string[]} names
     * @param {boolean} listOnly
     */
    async run(names, listOnly) {
        const w = (/** @type {string} */ s) => this.out.write(s);
        let tests = TestRunner.load(this.testsFile);

        if (listOnly) {
            for (const t of tests) {
                const req = t.requires !== undefined ? ' [' + t.requires.join(', ') + ']' : '';
                w(String(t.name).padEnd(22) + (t.description ?? '') + req + '\n');
            }
            return 0;
        }

        if (names.length > 0) {
            const known = tests.map((t) => t.name);
            const unknown = names.filter((n) => !known.includes(n));
            if (unknown.length > 0) {
                w('Нет тестов: ' + unknown.join(', ') + '\n');
                return 1;
            }
            tests = tests.filter((t) => names.includes(t.name));
        }

        const results = [];
        const started = performance.now();
        for (const test of tests) {
            results.push(await this.runner.run(test, this.root));
        }

        const count = { pass: 0, fail: 0, skip: 0 };
        for (const r of results) {
            count[/** @type {'pass'|'fail'|'skip'} */ (r.status)]++;
        }
        w('\n' + '─'.repeat(50) + '\n');
        for (const r of results) {
            const [mark, color] = r.status === 'pass' ? ['PASS', '32'] : r.status === 'fail' ? ['FAIL', '31'] : ['SKIP', '90'];
            w(this._color(color, mark.padEnd(6)) + r.name.padEnd(22) + r.seconds.toFixed(1).padStart(6) + ' с\n');
        }
        w(`\nИтого: ${count.pass} прошло, ${count.fail} упало, ${count.skip} пропущено за ${((performance.now() - started) / 1000).toFixed(0)} с\n`);

        const report = this._saveReport(results);
        w(`Отчёт: ${report}\n`);
        return count.fail > 0 ? 1 : 0;
    }

    /** @param {object[]} results */
    _saveReport(results) {
        fs.mkdirSync(this.resultsDir, { recursive: true, mode: 0o775 });
        const now = new Date();
        const p2 = (/** @type {number} */ n) => String(n).padStart(2, '0');
        const stamp = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}-${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`
            + '-' + String(now.getMilliseconds()).padStart(3, '0');
        const file = `${this.resultsDir}/${stamp}.json`;
        fs.writeFileSync(file, JSON.stringify({ date: isoLocal(now), results }, null, 4) + '\n');
        return file;
    }

    /**
     * @param {string} code
     * @param {string} s
     */
    _color(code, s) {
        return this.tty ? `\x1b[${code}m${s}\x1b[0m` : s;
    }
}

/** @param {string} s */
function short(s) {
    s = trim(s).replace(/\s+/gu, ' ');
    return len(s) > 300 ? sub(s, 0, 300) + '…' : (s === '' ? '(пусто)' : s);
}

/**
 * Дата как date('c') в PHP: 2026-12-04T08:55:00+03:00
 * @param {Date} d
 */
function isoLocal(d) {
    const p2 = (/** @type {number} */ n) => String(Math.abs(n)).padStart(2, '0');
    const off = -d.getTimezoneOffset();
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`
        + (off >= 0 ? '+' : '-') + p2(Math.trunc(off / 60)) + ':' + p2(off % 60);
}
