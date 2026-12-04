#!/usr/bin/env node
// Подставной docker для тестов песочницы: без демона, но с состоянием.
//
// Состояние — папка FAKE_DOCKER_STATE: state.json (контейнеры, образы) и fs/<контейнер>/ — файловая система
// контейнера: /project → смонтированный проект (только чтение не эмулируется), остальное — внутри fs/.
// Каждый вызов пишется строкой JSON в FAKE_DOCKER_STATE/log.jsonl (argv + stdin), для эталонов (spec/golden/).
//
// Поддержано ровно то, что вызывает SandboxManager: version, image inspect, build, compose up/down,
// ps -aq --filter label=…, inspect, rm -f, exec [-i] [-w DIR] CONTAINER cmd…
// И то, что вызывает PandocTools: --version, run --rm … --mount … --workdir DIR IMAGE [timeout -k N T] cmd… —
// команда выполняется на хосте с путями контейнера, заменёнными на смонтированные папки; программы «образа»
// ищутся сначала в FAKE_DOCKER_IMAGE_PATH (там подставной pandoc).
// FAKE_DOCKER_DOWN=1 — «демон не отвечает»; FAKE_DOCKER_NO_IMAGE=1 — образа нет (build его «создаёт»).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const dir = process.env.FAKE_DOCKER_STATE;
const args = process.argv.slice(2);
const stdin = args.includes('-i') ? fs.readFileSync(0) : null;
const composeFile = args[0] === 'compose' ? args[args.indexOf('-f') + 1] : null;
const composeText = composeFile && fs.existsSync(composeFile) ? fs.readFileSync(composeFile, 'utf8') : null;
fs.appendFileSync(path.join(dir, 'log.jsonl'), JSON.stringify({ args, stdin: stdin?.toString('utf8') ?? null, compose: composeText }) + '\n');

const stateFile = path.join(dir, 'state.json');
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { containers: {}, images: [] };
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
const fail = (msg, code = 1) => {
    process.stderr.write(msg + '\n');
    process.exit(code);
};

if (process.env.FAKE_DOCKER_DOWN === '1') {
    fail('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?');
}

const [cmd, ...rest] = args;
if (cmd === '--version') {
    process.stdout.write('Docker version 99.0\n');
} else if (cmd === 'run') {
    /** @type {[string, string][]} цель в контейнере → папка хоста */
    const mounts = [];
    for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '--mount') {
            const o = Object.fromEntries(rest[i + 1].split(',').map((kv) => [kv.split('=')[0], kv.split('=').slice(1).join('=')]));
            mounts.push([o.target, o.source]);
        }
    }
    mounts.sort((a, b) => b[0].length - a[0].length);
    const w = rest.indexOf('--workdir');
    let command = rest.slice(w + 3);
    if (command[0] === 'timeout') command = command.slice(4);
    const host = (s) => {
        for (const [target, source] of mounts) {
            const m = new RegExp(`(^|=)${target.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(?=/|$)`).exec(s);
            if (m) return s.slice(0, m.index + m[1].length) + source + s.slice(m.index + m[0].length);
        }
        return s;
    };
    // как в контейнере: язык C (сообщения программ не зависят от языка хоста)
    const env = { ...process.env, LC_ALL: 'C', LANGUAGE: '', PATH: `${process.env.FAKE_DOCKER_IMAGE_PATH ?? ''}:${process.env.PATH}` };
    const r = spawnSync(command[0], command.slice(1).map(host), { cwd: host(rest[w + 1]), env });
    if (r.error) fail(`docker: exec: "${command[0]}": executable file not found in $PATH`, 127);
    process.stdout.write(r.stdout ?? '');
    process.stderr.write(r.stderr ?? '');
    process.exit(r.status ?? 137);
} else if (cmd === 'version') {
    process.stdout.write('27.0.0\n');
} else if (cmd === 'image' && rest[0] === 'inspect') {
    if (process.env.FAKE_DOCKER_NO_IMAGE === '1' && !state.images.includes(rest[1])) fail(`Error: No such image: ${rest[1]}`);
    process.stdout.write('[{}]\n');
} else if (cmd === 'build') {
    state.images.push(rest[rest.indexOf('-t') + 1]);
    save();
    process.stdout.write('built\n');
} else if (cmd === 'compose') {
    const file = rest[rest.indexOf('-f') + 1];
    const action = rest[rest.indexOf('-f') + 2];
    const compose = JSON.parse(fs.readFileSync(file, 'utf8'));
    const svc = compose.services.sandbox;
    if (action === 'up') {
        if (process.env.FAKE_DOCKER_UP_FAIL === '1') fail('Error response from daemon: up failed');
        state.containers[svc.container_name] = {
            Name: '/' + svc.container_name,
            State: { Status: 'running' },
            Config: { Image: svc.image, Labels: svc.labels },
            Mount: svc.volumes[0].source,
        };
        fs.mkdirSync(path.join(dir, 'fs', svc.container_name), { recursive: true });
    } else if (action === 'down') {
        delete state.containers[svc.container_name];
    }
    save();
} else if (cmd === 'ps') {
    const want = rest[rest.indexOf('--filter') + 1].replace(/^label=/, '').split('=');
    for (const [name, c] of Object.entries(state.containers)) {
        if (c.Config.Labels[want[0]] === want[1]) process.stdout.write(name + '\n');
    }
} else if (cmd === 'inspect') {
    const found = rest.map((n) => state.containers[n]).filter(Boolean);
    if (found.length !== rest.length) fail(`Error: No such object: ${rest.join(' ')}`);
    process.stdout.write(JSON.stringify(found.map(({ Mount, ...c }) => c)));
} else if (cmd === 'rm') {
    const name = rest[rest.length - 1];
    if (!state.containers[name]) fail(`Error: No such container: ${name}`);
    delete state.containers[name];
    save();
} else if (cmd === 'exec') {
    let i = 0;
    let workdir = '/';
    for (; i < rest.length; i++) {
        if (rest[i] === '-i') continue;
        if (rest[i] === '-w') { workdir = rest[++i]; continue; }
        break;
    }
    const name = rest[i];
    const c = state.containers[name];
    if (!c) fail(`Error: No such container: ${name}`);
    const root = path.join(dir, 'fs', name);
    // Пути контейнера → папки хоста: /project → проект, остальное абсолютное — внутри fs/<контейнер>
    // сначала /tmp контейнера, потом /project: путь проекта на хосте сам может лежать в /tmp
    const map = (s) => s.replace(/(^|[\s'"=])\/tmp\//g, `$1${root}/tmp/`).replaceAll('/project', c.Mount);
    const argv = rest.slice(i + 1).map(map);
    const cwd = workdir.startsWith('/tmp/') ? path.join(root, workdir) : c.Mount;
    fs.mkdirSync(cwd, { recursive: true });
    // как в контейнере: язык C (сообщения tar/find/sh не зависят от языка хоста)
    const r = spawnSync(argv[0], argv.slice(1), { cwd, input: stdin ?? undefined, env: { ...process.env, LC_ALL: 'C', LANGUAGE: '' } });
    process.stdout.write(r.stdout ?? '');
    process.stderr.write(r.stderr ?? '');
    process.exit(r.status ?? 137);
} else {
    fail(`fake docker: не поддержано: ${args.join(' ')}`, 2);
}
