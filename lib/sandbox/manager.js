// @ts-check
import crypto from 'node:crypto';
import fs from 'node:fs';
import { passthru, run } from '../support/process.js';
import { escapeShellArg } from '../support/shell.js';
import { len, sub, trim } from '../support/text.js';
import { SandboxError } from './errors.js';

/**
 * Песочницы в Docker по правилам storage/docker.json.
 *
 * Параметры (профиль, версия PHP, сеть) только выбираются из разрешённых;
 * docker-compose.yml собирает сам менеджер — опасным опциям (privileged, монтирование хоста,
 * docker.sock, cap_add, сеть хоста) неоткуда взяться.
 *
 * Состояние не хранится отдельно: список песочниц берётся из Docker по меткам locai.*.
 * Те же метки и тот же формат, что у PHP-версии: песочницы видны обеим.
 *
 * @typedef {Record<string, any>} Profile
 * @typedef {{id: string, container: string, status: string, image: string, profile: string, php: string,
 *            network: string, project: string, workspace: string, owner: number, started: number,
 *            warnings?: string[]}} SandboxInfo
 * @typedef {{code: number, out: string, err: string, timedOut: boolean, cut: boolean}} DockerResult
 * @typedef {DockerResult & {killed: boolean}} ExecResult
 * @typedef {(msg: string) => void} Log
 */

const LABEL = 'locai.sandbox';
/** Где внутри контейнера лежит проект (только чтение), откуда он копируется в workspace */
const PROJECT_MOUNT = '/project';
/** Режимы сети, которые вообще умеет песочница. host и монтирование docker.sock недоступны всегда */
export const NETWORK_MODES = ['none', 'bridge'];
/**
 * Владелец песочницы жив, если процесс с его pid — наш агент (PHP или Node/Electron).
 * pid мог достаться другой программе — тогда песочница считается осиротевшей.
 */
const OWNER_CMDLINE = /php|node|electron/i;

export class SandboxManager {
    /**
     * @param {string} configFile storage/docker.json
     * @param {string} baseDir папка проекта агента (относительно неё ищутся Dockerfile)
     * @param {string} stateDir куда класть docker-compose.yml запущенных песочниц
     */
    constructor(configFile, baseDir, stateDir) {
        if (!fs.existsSync(configFile) || !fs.statSync(configFile).isFile()) {
            throw new SandboxError(`Нет файла настроек песочницы: ${configFile}`);
        }
        let config = null;
        try {
            config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        } catch {
            config = null;
        }
        if (!config || typeof config !== 'object' || !config.profiles || typeof config.profiles !== 'object'
            || Array.isArray(config.profiles) || Object.keys(config.profiles).length === 0) {
            throw new SandboxError(`${configFile}: ожидается JSON с непустым profiles`);
        }
        /** @type {Record<string, any>} */
        this.config = config;
        this.baseDir = baseDir;
        this.stateDir = stateDir;
        checkNetworks(config);
    }

    /** @returns {Record<string, Profile>} */
    profiles() {
        return this.config.profiles;
    }

    /**
     * Профиль с проверкой имени.
     * @param {?string} [name]
     * @returns {Profile}
     */
    profile(name = null) {
        name ??= this.config.default_profile ?? Object.keys(this.config.profiles)[0];
        const profile = this.config.profiles[/** @type {string} */ (name)];
        if (!profile) {
            throw new SandboxError(`Нет профиля «${name}». Есть: ${Object.keys(this.config.profiles).join(', ')}`);
        }
        return { name, ...profile };
    }

    /**
     * Сети профиля: что разрешено и что по умолчанию — чтобы описание инструмента sandbox_start
     * совпадало с правилами docker.json.
     * @param {?string} [profileName]
     * @returns {{default: string, allowed: string[]}}
     */
    networkOptions(profileName = null) {
        const profile = this.profile(profileName);
        const allowed = (profile.network_allowed ?? ['none']).map(String);
        return { default: String(profile.network ?? allowed[0]), allowed };
    }

    /**
     * Что режим сети даёт песочнице — для описаний, чтобы модель не гадала.
     * @param {string} network
     */
    static networkLabel(network) {
        return network === 'none' ? 'без интернета'
            : network === 'bridge' ? 'с интернетом (видно и сервисы хоста, слушающие 0.0.0.0; 127.0.0.1 внутри контейнера — это сам контейнер)'
                : network;
    }

    /**
     * @param {Profile} profile
     * @param {string} php
     */
    image(profile, php) {
        return String(profile.image).replaceAll('{php}', php);
    }

    /** Проверка, что Docker установлен и демон отвечает */
    async ensureDocker() {
        const r = await this._docker(['version', '--format', '{{.Server.Version}}'], 15, false);
        if (r.code !== 0) {
            const why = trim(r.err) || 'docker не найден';
            throw new SandboxError('Docker недоступен: ' + tail(why));
        }
    }

    /** @param {string} image */
    async imageExists(image) {
        return (await this._docker(['image', 'inspect', image], 30, false)).code === 0;
    }

    /**
     * Сборка образа профиля (вывод — в консоль).
     * @param {?string} profileName
     * @param {?string} php
     */
    async build(profileName, php) {
        await this.ensureDocker();
        const profile = this.profile(profileName);
        const version = pick(php, profile.php_versions ?? [], 'версия PHP');
        const image = this.image(profile, version);
        const context = this.baseDir + '/' + profile.dockerfile;
        if (!fs.existsSync(context + '/Dockerfile')) {
            throw new SandboxError(`Нет Dockerfile: ${context}/Dockerfile`);
        }
        const code = await passthru(['docker', 'build', '--build-arg', `PHP_VERSION=${version}`, '-t', image, context]);
        if (code !== 0) {
            throw new SandboxError(`Сборка ${image} не удалась (код ${code})`);
        }
        return image;
    }

    /**
     * Запустить песочницу и скопировать в неё проект.
     * owner — pid процесса-владельца (агента); 0 — ручная песочница, автоматически не удаляется.
     * @param {{profile?: ?string, php?: ?string, network?: ?string, owner?: number}} params
     * @param {string} projectRoot
     * @param {?Log} [log] сообщения о ходе запуска
     * @returns {Promise<SandboxInfo>}
     */
    async start(params, projectRoot, log = null) {
        const say = log ?? (() => {});
        const profile = this.profile(params.profile ?? null);
        const php = pick(params.php ?? null, profile.php_versions ?? [], 'версия PHP');
        const net = this.networkOptions(profile.name);
        const network = pick(params.network ?? net.default, net.allowed, 'сеть');

        let project;
        try {
            project = fs.realpathSync(projectRoot);
        } catch {
            project = null;
        }
        if (project === null || !fs.statSync(project).isDirectory()) {
            throw new SandboxError(`Папка проекта не найдена: ${projectRoot}`);
        }

        await this.ensureDocker();
        const running = await this.list();
        const max = Math.trunc(Number(this.config.max_containers ?? 1));
        if (running.length >= max) {
            throw new SandboxError(`Уже запущено песочниц: ${running.length} (лимит ${max}): `
                + `${running.map((s) => s.id).join(', ')}. Остановите лишние.`);
        }

        const image = this.image(profile, php);
        if (!(await this.imageExists(image))) {
            say(`Образа ${image} нет — собираю (один раз, нужен интернет)...`);
            await this.build(profile.name, php);
        }

        const id = crypto.randomBytes(3).toString('hex');
        const name = this._name(id);
        const dir = this.stateDir + '/' + id;
        try {
            fs.mkdirSync(dir, { recursive: true, mode: 0o775 });
        } catch {
            throw new SandboxError(`Не удалось создать ${dir}`);
        }
        const owner = Math.trunc(Number(params.owner ?? 0));
        const compose = this._compose(id, profile, php, image, network, project, owner);
        fs.writeFileSync(dir + '/docker-compose.yml', JSON.stringify(compose, null, 4) + '\n');

        say(`Запускаю ${name} (${image}, сеть: ${network})...`);
        if (network === 'bridge') {
            say('Сеть bridge: есть интернет — composer/npm/apt/curl работают; '
                + 'учти, что контейнер видит и сервисы хоста, слушающие 0.0.0.0.');
        }
        const up = await this._runCompose(id, ['up', '-d', '--pull', 'never'], 120);
        if (up.code !== 0) {
            await this.stop(id);
            throw new SandboxError('docker compose up: ' + tail(up.err || up.out));
        }

        say('Копирую проект в ' + profile.workspace + '...');
        const copy = await this._copyProject(name, profile);
        if (copy.code !== 0) {
            await this.stop(id);
            throw new SandboxError('Не удалось скопировать проект: ' + tail(copy.err || copy.out));
        }

        const info = await this.describe(id);
        if (info === null) {
            throw new SandboxError(`Песочница ${id} не запустилась`);
        }
        // Ошибки чтения отдельных файлов (нет прав у пользователя песочницы) не меняют код выхода
        // конвейера tar | tar — поэтому сообщаем о них отдельно, а не теряем молча
        info.warnings = copyWarnings(copy.err);
        for (const w of info.warnings) {
            say(`Внимание: ${w}`);
        }
        return info;
    }

    /**
     * Выполнить команду в песочнице (любую — внутри контейнера можно всё).
     * killed — процесс убит до таймаута (обычно нехватка памяти).
     * @param {string} id
     * @param {string} command
     * @param {?number} [timeout]
     * @param {number} [maxBytes]
     * @returns {Promise<ExecResult>}
     */
    async exec(id, command, timeout = null, maxBytes = 1_000_000) {
        const info = await this._running(id);
        const profile = this.profile(info.profile);
        const def = Math.trunc(Number(profile.exec_timeout ?? 30));
        const limit = Math.min(timeout ?? def, Math.trunc(Number(profile.exec_timeout_max ?? def)));

        // timeout внутри контейнера убивает зависшую команду; снаружи — запас на случай, если не сработал
        const started = performance.now();
        const r = await this._docker(
            ['exec', '-w', info.workspace, info.container, 'timeout', '-k', '2', String(limit), 'sh', '-c', command],
            limit + 10, true, maxBytes,
        );
        const elapsed = (performance.now() - started) / 1000;
        // 124 — сработал timeout; 137 — убит по KILL: по таймауту или из-за памяти
        const timedOut = r.timedOut || r.code === 124 || (r.code === 137 && elapsed >= limit);
        return { ...r, timedOut, killed: r.code === 137 && !timedOut };
    }

    /**
     * Остановить и удалить песочницу. false — такой не было.
     * @param {string} id
     */
    async stop(id) {
        id = checkId(id);
        const file = this.stateDir + '/' + id + '/docker-compose.yml';
        const existed = (await this.describe(id)) !== null || fs.existsSync(file);

        if (fs.existsSync(file)) {
            await this._runCompose(id, ['down', '--timeout', '2', '--remove-orphans'], 60);
        }
        await this._docker(['rm', '-f', this._name(id)], 30, false); // на случай, если compose-файла уже нет

        fs.rmSync(file, { force: true });
        try {
            fs.rmdirSync(this.stateDir + '/' + id);
        } catch {
            // папки нет или в ней что-то осталось
        }
        return existed;
    }

    /**
     * Записать файл внутрь песочницы (путь относительно workspace или абсолютный внутри контейнера).
     * @param {string} id
     * @param {string} path
     * @param {string|Buffer} content
     * @returns {Promise<number>} сколько байт записано
     */
    async putFile(id, path, content) {
        const info = await this._running(id);
        const profile = this.profile(info.profile);
        const max = Math.trunc(Number(profile.put_max_bytes ?? 1_048_576));
        const bytes = Buffer.byteLength(content);
        if (bytes > max) {
            throw new SandboxError(`Файл слишком большой: ${bytes} байт (лимит ${max})`);
        }
        path = trim(path);
        if (path === '' || path.includes('\0')) {
            throw new SandboxError('Пустой или неверный путь');
        }
        // Путь передаётся отдельным аргументом ($1), а не вставляется в скрипт — экранировать нечего
        const script = 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"';
        const r = await this._docker(['exec', '-i', '-w', info.workspace, info.container, 'sh', '-c', script, 'sh', path],
            60, true, 100_000, content);
        if (r.code !== 0) {
            throw new SandboxError(`Не удалось записать ${path}: ` + tail(r.err || r.out));
        }
        return bytes;
    }

    /**
     * Файлы внутри workspace песочницы (обычные файлы; симлинки и спецфайлы пропускаются).
     * @param {string} id
     * @param {string} path относительно workspace, уже нормализованный ('.' — весь workspace)
     * @param {string[]} [exclude] имена папок/файлов, которые пропускать на любом уровне
     * @returns {Promise<{path: string, size: number}[]>} пути относительно workspace
     */
    async listFiles(id, path, exclude = []) {
        const info = await this._running(id);
        // ./ впереди — чтобы путь не приняли за опцию find
        const start = path === '.' ? '.' : './' + path;
        const args = ['exec', '-w', info.workspace, info.container, 'find', start];
        if (exclude.length > 0) {
            args.push('(');
            exclude.forEach((name, i) => {
                if (i > 0) {
                    args.push('-o');
                }
                args.push('-name', name);
            });
            args.push(')', '-prune', '-o');
        }
        args.push('-type', 'f', '-printf', '%s\\t%p\\0');

        const r = await this._docker(args, 60, true, 5_000_000);
        if (r.code !== 0) {
            throw new SandboxError(`Нет такого файла или папки в песочнице: ${path}` + (trim(r.err) !== '' ? ` (${tail(r.err)})` : ''));
        }
        if (r.cut) {
            throw new SandboxError(`Слишком много файлов в ${path} — укажи папку поуже`);
        }
        const files = [];
        for (const line of r.out.split('\0')) {
            if (line === '' || !line.includes('\t')) {
                continue;
            }
            const tab = line.indexOf('\t');
            files.push({ path: line.slice(tab + 1).replace(/^\.\//, ''), size: Math.trunc(Number(line.slice(0, tab))) || 0 });
        }
        return files;
    }

    /**
     * Содержимое файла из workspace песочницы (байты — файлы бывают и не текстовыми).
     * @param {string} id
     * @param {string} path
     * @param {number} maxBytes
     * @returns {Promise<Buffer>}
     */
    async readFile(id, path, maxBytes) {
        const info = await this._running(id);
        const r = await this._docker(['exec', '-w', info.workspace, info.container, 'cat', '--', './' + path], 60, true, maxBytes);
        if (r.code !== 0) {
            throw new SandboxError(`Не удалось прочитать ${path} в песочнице: ` + tail(r.err));
        }
        if (r.cut) {
            throw new SandboxError(`Файл ${path} больше лимита (${maxBytes} байт)`);
        }
        return /** @type {any} */ (r).outBytes;
    }

    /**
     * Удалить «осиротевшие» песочницы: их агент завершился, не остановив их (упал, убит).
     * Ручные (owner = 0, запущены через CLI) не трогает — для них есть stop.
     * @returns {Promise<string[]>} id удалённых
     */
    async cleanup() {
        const removed = [];
        for (const sb of await this.list()) {
            if (sb.owner > 0 && !processAlive(sb.owner)) {
                await this.stop(sb.id);
                removed.push(sb.id);
            }
        }
        return removed;
    }

    /** @returns {Promise<number>} сколько остановлено */
    async stopAll() {
        let n = 0;
        for (const sb of await this.list()) {
            await this.stop(sb.id);
            n++;
        }
        return n;
    }

    /** @returns {Promise<SandboxInfo[]>} все песочницы (по меткам Docker) */
    async list() {
        const ps = await this._docker(['ps', '-aq', '--filter', `label=${LABEL}=1`], 30);
        const ids = trim(ps.out).split('\n').filter((x) => x !== '');
        if (ids.length === 0) {
            return [];
        }
        const inspect = await this._docker(['inspect', ...ids], 30);
        let data;
        try {
            data = JSON.parse(inspect.out);
        } catch {
            data = [];
        }
        return (Array.isArray(data) ? data : []).map(info);
    }

    /**
     * @param {string} id
     * @returns {Promise<?SandboxInfo>}
     */
    async describe(id) {
        const r = await this._docker(['inspect', this._name(checkId(id))], 30, false);
        if (r.code !== 0) {
            return null;
        }
        let c;
        try {
            c = JSON.parse(r.out)?.[0];
        } catch {
            c = null;
        }
        return c && typeof c === 'object' && c.Config?.Labels?.[LABEL] !== undefined ? info(c) : null;
    }

    // --- внутреннее ---

    /** @param {string} id */
    async _running(id) {
        const i = await this.describe(id);
        if (i === null) {
            throw new SandboxError(`Песочницы ${id} нет`);
        }
        if (i.status !== 'running') {
            throw new SandboxError(`Песочница ${id} не запущена (статус: ${i.status})`);
        }
        return i;
    }

    /**
     * docker-compose.yml (JSON — это валидный YAML).
     * @param {string} id
     * @param {Profile} profile
     * @param {string} php
     * @param {string} image
     * @param {string} network
     * @param {string} project
     * @param {number} owner
     */
    _compose(id, profile, php, image, network, project, owner) {
        /** @type {Record<string, any>} */
        const service = {
            image,
            container_name: this._name(id),
            init: true, // корректная остановка sleep
            command: ['sleep', 'infinity'],
            working_dir: profile.workspace,
            mem_limit: profile.memory ?? '512m',
            memswap_limit: profile.memory ?? '512m', // без swap
            cpus: Number(profile.cpus ?? 1),
            pids_limit: Math.trunc(Number(profile.pids ?? 128)),
            cap_drop: ['ALL'],
            security_opt: ['no-new-privileges:true'],
            volumes: [{ type: 'bind', source: project, target: PROJECT_MOUNT, read_only: true }],
            labels: {
                [LABEL]: '1',
                'locai.id': id,
                'locai.profile': profile.name,
                'locai.php': php,
                'locai.network': network,
                'locai.project': project,
                'locai.workspace': profile.workspace,
                'locai.owner': String(owner),
                'locai.started': String(Math.floor(Date.now() / 1000)),
            },
        };
        // Режим сети всегда явный и только из NETWORK_MODES (проверено в checkNetworks и pick)
        service.network_mode = network;
        return { name: this._name(id), services: { sandbox: service } };
    }

    /**
     * Копия проекта в workspace от имени пользователя песочницы (tar — чтобы исключить .git и т.п.).
     * @param {string} container
     * @param {Profile} profile
     */
    _copyProject(container, profile) {
        let exclude = '';
        for (const pattern of profile.copy_exclude ?? []) {
            exclude += ' --exclude=' + escapeShellArg(String(pattern)); // имя папки/файла на любом уровне
        }
        const ws = escapeShellArg(profile.workspace);
        const script = `mkdir -p ${ws} && tar -C ${PROJECT_MOUNT}${exclude} -cf - . | tar -C ${ws} -xf -`;
        return this._docker(['exec', container, 'sh', '-c', script], 300);
    }

    /**
     * @param {string} id
     * @param {string[]} args
     * @param {number} timeout
     */
    _runCompose(id, args, timeout) {
        return this._docker(['compose', '-p', this._name(id), '-f', this.stateDir + '/' + id + '/docker-compose.yml', ...args], timeout);
    }

    /**
     * @param {string[]} args
     * @param {number} timeout
     * @param {boolean} [mustExist] false — нет docker: результат с кодом 1 вместо исключения
     * @param {number} [maxBytes]
     * @param {?string|Buffer} [stdin]
     * @returns {Promise<DockerResult>}
     */
    async _docker(args, timeout, mustExist = true, maxBytes = 1_000_000, stdin = null) {
        try {
            return await run(['docker', ...args], { timeout, maxBytes, stdin });
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            if (mustExist) {
                throw new SandboxError('Docker недоступен: ' + message);
            }
            return { code: 1, out: '', err: message, timedOut: false, cut: false };
        }
    }

    /** @param {string} id */
    _name(id) {
        return (this.config.name_prefix ?? 'locai-sb') + '-' + id;
    }
}

/**
 * Правила сетей из docker.json проверяются сразу: только режимы из NETWORK_MODES, и значение
 * по умолчанию — среди разрешённых. Иначе описание инструмента sandbox_start расходится с тем,
 * что действительно разрешено: модель обещает себе интернет, которого нет.
 * @param {Record<string, any>} config
 */
function checkNetworks(config) {
    for (const [name, profile] of Object.entries(config.profiles)) {
        const allowed = profile?.network_allowed ?? ['none'];
        if (!Array.isArray(allowed) || allowed.length === 0) {
            throw new SandboxError(`Профиль «${name}»: network_allowed — непустой список`);
        }
        for (const net of allowed) {
            if (!NETWORK_MODES.includes(net)) {
                throw new SandboxError(`Профиль «${name}»: сеть «${net}» недопустима. Разрешено: ${NETWORK_MODES.join(', ')}`);
            }
        }
        const def = profile.network ?? allowed[0];
        if (!allowed.includes(def)) {
            throw new SandboxError(`Профиль «${name}»: network «${def}» не входит в network_allowed`);
        }
    }
}

/**
 * Понятные сообщения о файлах, которые не скопировались.
 * @param {string} stderr
 */
export function copyWarnings(stderr) {
    const skipped = [];
    const other = [];
    for (const line of trim(stderr).split('\n')) {
        if (line === '') {
            continue;
        }
        const m = /tar: \.\/(.+?): Cannot open: Permission denied/.exec(line);
        if (m) {
            skipped.push(m[1]);
        } else if (!line.includes('Exiting with failure status')) {
            other.push(line);
        }
    }
    const warnings = [];
    if (skipped.length > 0) {
        const list = skipped.slice(0, 10).join(', ') + (skipped.length > 10 ? ` и ещё ${skipped.length - 10}` : '');
        warnings.push('не скопированы — нет прав на чтение у пользователя песочницы (uid 1000): ' + list);
    }
    if (other.length > 0) {
        warnings.push('при копировании: ' + tail(other.join('; ')));
    }
    return warnings;
}

/**
 * Жив ли процесс-владелец (Linux: /proc; pid мог достаться другой программе — проверяем, что это наш агент).
 * @param {number} pid
 */
export function processAlive(pid) {
    let cmdline;
    try {
        cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'latin1');
    } catch {
        if (process.platform === 'linux') {
            return false;
        }
        try {
            process.kill(pid, 0); // не Linux — хотя бы так
            return true;
        } catch {
            return false;
        }
    }
    return OWNER_CMDLINE.test(cmdline);
}

/**
 * @param {any} c ответ docker inspect для одного контейнера
 * @returns {SandboxInfo}
 */
function info(c) {
    const l = c.Config?.Labels ?? {};
    return {
        id: l['locai.id'] ?? '?',
        container: String(c.Name ?? '').replace(/^\/+/, ''),
        status: c.State?.Status ?? '?',
        image: c.Config?.Image ?? '?',
        profile: l['locai.profile'] ?? '?',
        php: l['locai.php'] ?? '?',
        network: l['locai.network'] ?? '?',
        project: l['locai.project'] ?? '?',
        workspace: l['locai.workspace'] ?? '/tmp/workspace',
        owner: Math.trunc(Number(l['locai.owner'] ?? 0)) || 0,
        started: Math.trunc(Number(l['locai.started'] ?? 0)) || 0,
    };
}

/**
 * @param {?string} value
 * @param {string[]} allowed
 * @param {string} what
 */
export function pick(value, allowed, what) {
    if (allowed.length === 0) {
        throw new SandboxError(`В профиле не задано: ${what}`);
    }
    value ??= allowed[0];
    if (!allowed.includes(value)) {
        throw new SandboxError(`Недопустимо (${what}): «${value}». Разрешено: ${allowed.join(', ')}`);
    }
    return value;
}

/** @param {string} id */
function checkId(id) {
    if (!/^[a-f0-9]{6}$/.test(id)) {
        throw new SandboxError(`Неверный id песочницы: ${id}`);
    }
    return id;
}

/** @param {string} text */
function tail(text) {
    text = trim(text);
    return len(text) > 600 ? '…' + sub(text, -600) : text;
}
