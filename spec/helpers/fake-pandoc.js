// Подставные pandoc и weasyprint (spec/fixtures/fake-pandoc.js) в отдельной папке: для режима host — путь
// к ним в настройках, для режима docker — FAKE_DOCKER_IMAGE_PATH («программы образа» подставного docker).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDir } from './tmp.js';

const FAKE = fileURLToPath(new URL('../fixtures/fake-pandoc.js', import.meta.url));

/** @param {import('node:test').TestContext} t */
export function fakePandoc(t) {
    const dir = fs.realpathSync(tmpDir(t, 'locai-fakepandoc-'));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    for (const name of ['pandoc', 'weasyprint']) {
        fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} ${name} "$@"\n`);
        fs.chmodSync(path.join(bin, name), 0o755);
    }
    const log = path.join(dir, 'argv.jsonl');
    return {
        bin,
        pandoc: path.join(bin, 'pandoc'),
        weasyprint: path.join(bin, 'weasyprint'),
        logFile: log,
        /** @returns {string[][]} argv каждого вызова pandoc (кроме --version) */
        log: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    };
}
