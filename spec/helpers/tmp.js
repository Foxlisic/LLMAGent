// Временная папка на тест, удаляется после него.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** @param {import('node:test').TestContext} t */
export function tmpDir(t, prefix = 'locai-spec-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}
