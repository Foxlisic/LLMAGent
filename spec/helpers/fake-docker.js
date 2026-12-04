// Подставной docker (spec/fixtures/fake-docker.js) в PATH: свой на каждый тест, с отдельным состоянием.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDir } from './tmp.js';

const FAKE = fileURLToPath(new URL('../fixtures/fake-docker.js', import.meta.url));

/**
 * @param {import('node:test').TestContext} t
 * @param {Record<string, string>} [extraEnv] FAKE_DOCKER_DOWN, FAKE_DOCKER_NO_IMAGE, FAKE_DOCKER_UP_FAIL
 */
export function fakeDocker(t, extraEnv = {}) {
    const dir = fs.realpathSync(tmpDir(t, 'locai-docker-'));
    const bin = path.join(dir, 'bin');
    const state = path.join(dir, 'state');
    fs.mkdirSync(bin);
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`);
    fs.chmodSync(path.join(bin, 'docker'), 0o755);
    const env = { PATH: `${bin}:${process.env.PATH}`, FAKE_DOCKER_STATE: state, ...extraEnv };
    // Node-код запускает docker через process.env — подменяем на время теста
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    t.after(() => {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    });
    return {
        dir,
        env,
        sandboxDir: path.join(dir, 'sandboxes'),
        /** @returns {{args: string[], stdin: ?string, compose: ?string}[]} */
        log: () => (fs.existsSync(path.join(state, 'log.jsonl'))
            ? fs.readFileSync(path.join(state, 'log.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
            : []),
        /** Файловая система контейнера на хосте */
        fsOf: (container) => path.join(state, 'fs', container),
        containers: () => JSON.parse(fs.existsSync(path.join(state, 'state.json')) ? fs.readFileSync(path.join(state, 'state.json'), 'utf8') : '{"containers":{}}').containers,
    };
}
