// @ts-check
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commandExists, run } from '../support/process.js';
import { trim } from '../support/text.js';
import { ToolFailure } from './failure.js';

/**
 * Конвертация .md в PDF/HTML через pandoc — 1:1 с src/Tools/PandocTools.php.
 *
 * Где работает pandoc (настройка pandoc_mode):
 *  - docker (по умолчанию) — одноразовый контейнер из образа песочницы на каждый файл:
 *    `docker run --rm`, проект смонтирован только на чтение (/project), сеть выключена,
 *    корень ФС только на чтение, без capabilities, не root, с лимитами памяти/CPU/процессов.
 *    Результат пишется в отдельную временную папку хоста (/out) и затем кладётся в проект
 *    этим классом. Сырой HTML/картинки в .md (file://, вложения weasyprint) видят только
 *    копию проекта и файлы образа, а не хост.
 *  - host — pandoc из PATH хоста (машина без Docker, офлайн-тест). Менее изолирован.
 *
 * Инструмент — единственная точка, где модель может создать файл в проекте напрямую
 * (кроме sandbox_export), поэтому правила строгие:
 *  - форматы только из белого списка (pdf, html): произвольный --to модели недоступен;
 *  - вход: существующий .md/.markdown внутри корня, с лимитом размера;
 *  - выход: строго .pdf/.html внутри корня, вне .git, не симлинк, с лимитом размера;
 *  - запись через временный файл + rename: сбой pandoc не портит существующий файл;
 *  - существующий файл проекта не заменяется (только ранее созданный этим инструментом
 *    или когда пользователь явно просит обновить файл — тогда overwrite=1);
 *  - pandoc запускается без shell (argv), с таймаутом; свои аргументы модель не передаёт;
 *  - стили берутся только из своего css-файла (pandoc_css).
 *
 * Тексты для модели — байт в байт с PHP (в том числе упоминания php bin/chat.php и config.php:
 * их заменим, когда PHP-версия уйдёт, — итерация 7).
 *
 * @typedef {{bin: string, image: string, memory: string, cpus: string, pids: number}} DockerOptions
 * @typedef {{mode: string, image: string, docker: ?string, bin: string, pandoc: ?string, engine: string,
 *   engine_version: ?string, css: ?string, css_ok: boolean, formats: string[], timeout: number, max_files: number}} CheckReport
 */

const HINT = 'Конвертация документов (pandoc_convert) работает сама, песочницу для неё поднимать не нужно: вызывай её ТОЛЬКО '
    + 'когда пользователь явно просит сохранить файл или файлы в PDF или HTML. .md сам по себе не конвертируй '
    + 'и не предлагай это. Доступны только форматы pdf и html (docx, latex, epub — нельзя). Результат — новый '
    + 'файл в проекте рядом с исходным .md (или в output); существующие файлы проекта не перезаписываются, '
    + 'кроме случаев, когда пользователь явно просит обновить файл (тогда overwrite=1). '
    + 'Оформление PDF/HTML берётся из storage/pandoc.css — меняй его по просьбе пользователя.';

/** Разрешённые форматы: как их называет модель => что уходит в pandoc --to */
const FORMATS = /** @type {Record<string, string>} */ ({ pdf: 'pdf', html: 'html5' });
/** Разрешённые расширения результата (совпадают с форматом) */
const OUTPUT_EXT = /** @type {Record<string, string>} */ ({ pdf: 'pdf', html: 'html' });
const INPUT_EXT = ['md', 'markdown'];
/** Каталог проекта, куда инструмент никогда не пишет */
const FORBIDDEN_DIRS = ['.git'];

/** Пути внутри контейнера */
const C_PROJECT = '/project';
const C_OUT = '/out';
const C_CSS = '/style/pandoc.css';

export class PandocTools {
    /**
     * @param {string} root корень проекта
     * @param {Record<string, any>} [opts] секция pandoc настроек (loadConfig().pandoc) + docker
     */
    constructor(root, opts = {}) {
        const real = realpath(root);
        if (real === null || !fs.statSync(real).isDirectory()) {
            throw new Error(`Корень проекта не найден: ${root}`);
        }
        this._root = real.replace(/\/+$/, '');
        this._bin = trim(String(opts.bin ?? 'pandoc'));
        this._css = opts.css !== undefined && opts.css !== null && String(opts.css) !== '' ? String(opts.css) : null;
        this._engine = trim(String(opts.pdf_engine ?? 'weasyprint'));
        this._maxFiles = Math.max(1, int(opts.max_files ?? 10));
        this._maxInputBytes = Math.max(1024, int(opts.max_input_bytes ?? 1_048_576));
        this._maxOutputBytes = Math.max(10_240, int(opts.max_output_bytes ?? 16_777_216));
        this._timeout = Math.max(1, int(opts.timeout ?? 20));
        this._mode = (opts.mode ?? 'docker') === 'host' ? 'host' : 'docker';
        const d = opts.docker ?? {};
        /** @type {DockerOptions} */
        this._docker = {
            bin: trim(String(d.bin ?? 'docker')) || 'docker',
            image: trim(String(d.image ?? '')),
            memory: trim(String(d.memory ?? '512m')) || '512m',
            cpus: String(d.cpus ?? '1'),
            pids: Math.max(16, int(d.pids ?? 128)),
        };
        if (this._mode === 'docker' && this._docker.image === '') {
            throw new Error('pandoc.mode = docker: не задан образ (pandoc.docker.image)');
        }
        /** @type {?boolean} null — ещё не проверяли; кеш, чтобы не спрашивать docker на каждом вызове */
        this._imageReady = null;
        /** @type {Set<string>} результаты этого сеанса — их можно обновлять */
        this._written = new Set();
    }

    /**
     * Образ и лимиты из профиля песочницы по умолчанию (docker.json): pandoc работает в том же образе,
     * что и песочница модели (docker/php/Dockerfile), первой версии PHP профиля.
     * @param {import('../sandbox/manager.js').SandboxManager} sandbox
     * @returns {DockerOptions}
     */
    static sandboxOptions(sandbox) {
        const profile = sandbox.profile(null);
        const php = String((profile.php_versions ?? ['8.3'])[0] ?? '8.3');
        return {
            bin: 'docker',
            image: sandbox.image(profile, php),
            memory: String(profile.memory ?? '512m'),
            cpus: String(profile.cpus ?? 1),
            pids: int(profile.pids ?? 128),
        };
    }

    mode() {
        return this._mode;
    }

    image() {
        return this._docker.image;
    }

    /** Можно ли конвертировать: docker + собранный образ, либо pandoc на хосте. Без этого инструмента у модели нет */
    async available() {
        if (this._mode === 'host') {
            return commandExists(this._bin);
        }
        return this._imageReadyCheck();
    }

    /** Движок PDF: в образе он проверен при сборке (Dockerfile); на хосте ищется в PATH. Пустой — движок pandoc */
    engineReady() {
        if (this._mode === 'docker') {
            return true;
        }
        return this._engine === '' || commandExists(this._engine);
    }

    /**
     * Диагностика (pandoc check): где работает pandoc, версии, форматы, стили.
     * @returns {Promise<CheckReport>}
     */
    async check() {
        let docker = null;
        let pandoc;
        let engineVersion;
        if (this._mode === 'docker') {
            docker = commandExists(this._docker.bin) ? await binaryVersion(this._docker.bin) : null;
            this._imageReady = null;
            const ready = docker !== null && await this._imageReadyCheck();
            pandoc = ready ? await this._containerVersion(this._bin) : null;
            engineVersion = ready && this._engine !== '' ? await this._containerVersion(this._engine) : null;
        } else {
            pandoc = commandExists(this._bin) ? await binaryVersion(this._bin) : null;
            engineVersion = this._engine !== '' && commandExists(this._engine) ? await binaryVersion(this._engine) : null;
        }
        const cssOk = this._css !== null && readableFile(this._css);
        let formats = pandoc === null ? [] : Object.keys(FORMATS);
        if (pandoc !== null && engineVersion === null && this._engine !== '') {
            formats = formats.filter((f) => f !== 'pdf');
        }
        return {
            mode: this._mode,
            image: this._docker.image,
            docker,
            bin: this._bin,
            pandoc,
            engine: this._engine,
            engine_version: engineVersion,
            css: this._css,
            css_ok: cssOk,
            formats,
            timeout: this._timeout,
            max_files: this._maxFiles,
        };
    }

    /** @param {import('./runner.js').ToolRunner} runner */
    async register(runner) {
        if (!(await this.available())) {
            return; // нет образа с pandoc (или pandoc на хосте) — инструмент модели не нужен
        }
        runner.addHandler('pandoc.convert', (v) => this._convert(v), HINT);
        runner.describeHandler('pandoc.convert', this.description(), {
            paths: '.md-файлы проекта через запятую, например "docs/report.md, README.md" (каждый → свой результат)',
            format: 'только ' + Object.keys(FORMATS).join(' или ') + ' (другие форматы запрещены); по умолчанию pdf',
            output: 'куда сохранить результат, внутри проекта, расширение строго .' + Object.values(OUTPUT_EXT).join(' или .')
                + '; для одного файла, иначе оставь пустым (результат ляжет рядом с исходным файлом)',
            overwrite: '1 — разрешено заменить существующий файл ТОЛЬКО если пользователь явно просит обновить его',
        });
    }

    /** Что модель видит об инструменте: честный список форматов и наличие своих стилей */
    description() {
        const formats = Object.keys(FORMATS).join('/');
        const cssNote = this._css !== null && isFile(this._css)
            ? ' Оформление — из ' + this._relative(this._css) + '.'
            : ' Свои стили не заданы (файл ' + (this._css ?? 'pandoc.css') + ' не найден) — оформление по умолчанию.';
        return 'Конвертация .md в ' + formats + ' через pandoc '
            + (this._mode === 'docker' ? '(в изолированном контейнере, песочница не нужна). ' : '(на хосте). ')
            + 'Вызывай только по явной просьбе пользователя сохранить файл(ы) в ' + Object.keys(FORMATS).join(' или ') + '. '
            + (this._engine === ''
                ? 'Форматы: ' + formats + '. '
                : (this.engineReady()
                    ? `Форматы: ${formats} (PDF движок: ${this._engine}). `
                    : `Сейчас доступен только html: PDF-движок ${this._engine} на хосте не найден `
                        + '(php bin/chat.php pandoc check). '))
            + 'HTML получается самодостаточным (стили и картинки внутри файла). '
            + 'Результат — новый файл в проекте; чужие существующие файлы не перезаписываются.' + cssNote;
    }

    /** @returns {string[]} пути результатов, созданных в этом сеансе (для тестов и CLI) */
    created() {
        return [...this._written];
    }

    /** @param {Record<string, string>} v параметры, проверенные ToolRunner */
    async _convert(v) {
        const format = asciiLower(trim(String(v.format ?? 'pdf')));
        if (!Object.hasOwn(FORMATS, format)) {
            throw new ToolFailure(
                'Разрешённые форматы: ' + Object.keys(FORMATS).join(', ') + '. '
                + 'Формат «' + (v.format ?? '') + '» недоступен.',
            );
        }
        const ext = OUTPUT_EXT[format];

        // сначала аргументы (модель должна получить настоящую ошибку), потом наличие pandoc и движка
        const inputs = this._resolveInputs(String(v.paths ?? ''));
        const overwrite = !(v.overwrite === undefined || v.overwrite === '' || v.overwrite === '0');
        const pairs = this._planOutputs(inputs, ext, v.output ?? null, overwrite);

        if (this._mode === 'host' && !commandExists(this._bin)) {
            throw new ToolFailure(
                'pandoc не установлен на хосте — конвертация недоступна. '
                + 'Установка на хосте: sudo apt install pandoc weasyprint (или pandoc.mode = docker в config.php)',
            );
        }
        if (this._mode === 'docker' && !(await this._imageReadyCheck())) {
            throw new ToolFailure(
                `Образ ${this._docker.image} с pandoc не собран или Docker недоступен — конвертация недоступна. `
                + 'Скажи пользователю: make sandbox-build (php bin/chat.php sandbox build), проверка: php bin/chat.php pandoc check',
            );
        }

        if (format === 'pdf' && !this.engineReady()) {
            throw new ToolFailure(
                `PDF-движок «${this._engine}» не найден на хосте — pdf не получится. `
                + 'Установка: pip install weasyprint (или поменяй pandoc.pdf_engine в config.php), '
                + 'проверка: php bin/chat.php pandoc check. Можно вернуть html.',
            );
        }

        const done = [];
        for (const [input, output] of pairs) {
            done.push(await this._convertOne(input, output, format, ext));
        }

        const styles = this._css !== null && isFile(this._css) ? this._relative(this._css) : 'стили pandoc по умолчанию';
        const where = this._mode === 'docker' ? 'в контейнере' : 'на хосте';
        return `Готово (pandoc ${where}, формат ${format}):\n- ` + done.join('\n- ')
            + `\nОформление: ${styles}. Скажи пользователю путь к результату.`;
    }

    /**
     * @param {string} raw
     * @returns {string[]} исходные .md внутри корня
     */
    _resolveInputs(raw) {
        const inputs = [];
        for (const part of raw.split(/[,\n]+/)) {
            const rel = this._normalize(part, 'исходный файл');
            if (rel === null || rel === '.') {
                continue;
            }
            const real = realpath(this._root + '/' + rel);
            if (real === null) {
                throw new ToolFailure(`Файл не найден: ${rel}`);
            }
            this._requireInside(real, rel);
            if (!isFile(real)) {
                throw new ToolFailure(`${rel} — не файл (нужен .md или .markdown)`);
            }
            if (!INPUT_EXT.includes(asciiLower(extension(real)))) {
                throw new ToolFailure('Конвертировать можно только .md или .markdown, а не ' + path.basename(real));
            }
            const size = fs.statSync(real).size;
            if (size > this._maxInputBytes) {
                throw new ToolFailure(`${rel}: ${size} байт, больше лимита ${this._maxInputBytes}`);
            }
            inputs.push(real.slice(this._root.length + 1));
        }

        if (inputs.length === 0) {
            throw new ToolFailure('Нужен хотя бы один .md-файл в параметре paths');
        }
        if (inputs.length > this._maxFiles) {
            throw new ToolFailure('За раз можно конвертировать не больше ' + this._maxFiles + ' файлов');
        }
        return inputs;
    }

    /**
     * План «исходник => результат». output разрешён только для одного файла.
     * @param {string[]} inputs
     * @param {string} ext
     * @param {?string} output
     * @param {boolean} overwrite
     * @returns {[string, string][]}
     */
    _planOutputs(inputs, ext, output, overwrite) {
        const out = output === null ? null : this._normalize(output, 'файл результата');
        if (out !== null && out !== '') {
            if (inputs.length > 1) {
                throw new ToolFailure('output можно указать только для одного исходного файла');
            }
            return [[inputs[0], this._checkOutput(out, ext, overwrite)]];
        }
        return inputs.map((input) => [input, this._checkOutput(input.replace(/\.(md|markdown)$/i, '') + '.' + ext, ext, overwrite)]);
    }

    /**
     * Результат: только разрешённое расширение, внутри корня, не .git, не симлинк, не папка
     * @param {string} rel
     * @param {string} ext
     * @param {boolean} overwrite
     */
    _checkOutput(rel, ext, overwrite) {
        if (asciiLower(extension(rel)) !== ext) {
            throw new ToolFailure(`Результат обязан называться «${rel}" — расширение .${ext} (формат задан параметром format)`);
        }
        for (const dir of FORBIDDEN_DIRS) {
            if (rel.startsWith(dir + '/') || rel === dir) {
                throw new ToolFailure(`Писать в ${dir}/ нельзя`);
            }
        }

        const full = this._root + '/' + rel;
        if (isLink(full)) {
            throw new ToolFailure(`${rel} — символьная ссылка, заменять её нельзя`);
        }
        const real = realpath(full);
        if (real !== null) {
            this._requireInside(real, rel);
            if (!isFile(real)) {
                throw new ToolFailure(`${rel} — это папка`);
            }
            if (this._written.has(real.slice(this._root.length + 1))) {
                return rel; // результат этого сеанса — обновляем свободно
            }
            if (!overwrite) {
                throw new ToolFailure(
                    `${rel} уже есть в проекте — не перезаписываю. Сохрани под другим именем, `
                    + 'а если пользователь явно просит обновить именно этот файл — вызови инструмент с overwrite=1',
                );
            }
        }
        return rel;
    }

    /**
     * Один вызов pandoc: результат — во временную папку вне проекта, затем копия во временный файл
     * рядом с целью и rename (сбой не портит существующий файл, в проекте не остаётся мусора).
     * @param {string} input
     * @param {string} output
     * @param {string} format
     * @param {string} ext
     */
    async _convertOne(input, output, format, ext) {
        const dir = path.dirname(this._root + '/' + output);
        try {
            fs.mkdirSync(dir, { recursive: true });
        } catch {
            throw new ToolFailure('Не удалось создать папку для результата: ' + path.dirname(output));
        }

        const outDir = tempDir();
        let size;
        try {
            const name = 'result.' + ext;
            const inputDir = path.dirname(input) === '.' ? '' : path.dirname(input);
            const argv = [
                this._bin,
                '--from=markdown',
                '--to=' + FORMATS[format],
                '--output=' + this._outPath(outDir, name),
                // картинки и ссылки в .md считаются от папки исходника
                '--resource-path=' + this._projectPath(inputDir),
            ];
            if (format === 'html') {
                // самодостаточный html: стили и картинки внутри, без ссылок на пути хоста или контейнера
                argv.push('--standalone', '--embed-resources');
            } else if (this._engine !== '') {
                argv.push('--pdf-engine=' + this._engine);
            }
            if (this._css !== null && readableFile(this._css)) {
                argv.push('--css=' + (this._mode === 'docker' ? C_CSS : this._css));
            }
            argv.push(this._projectPath(input));

            const res = await this._exec(argv, inputDir, outDir);
            const result = outDir + '/' + name;

            if (res.timedOut || res.code === 124) {
                throw new ToolFailure(`pandoc не успел за ${this._timeout} с: ${input}`);
            }
            if (res.code !== 0 || !isFile(result)) {
                const err = trim(res.err) !== '' ? res.err : 'pandoc не создал файл';
                throw new ToolFailure(`pandoc (код ${res.code}): ` + tail(err)
                    + (this._mode === 'docker'
                        ? '\nПроверка образа: php bin/chat.php pandoc check'
                        : '\nПроверь, что установлен движок PDF (config.php → pandoc.pdf_engine, по умолчанию weasyprint)'));
            }

            size = fs.statSync(result).size;
            if (size > this._maxOutputBytes) {
                throw new ToolFailure(`результат ${size} байт — больше лимита ${this._maxOutputBytes}`);
            }
            const tmp = this._root + '/' + output + '.locai-' + crypto.randomBytes(4).toString('hex') + '.' + ext + '.tmp';
            try {
                fs.copyFileSync(result, tmp);
                fs.renameSync(tmp, this._root + '/' + output);
            } catch {
                fs.rmSync(tmp, { force: true });
                throw new ToolFailure(`Не удалось сохранить ${output}`);
            }
        } finally {
            fs.rmSync(outDir, { recursive: true, force: true });
        }
        this._written.add(output);

        return `${output} — ${formatSize(size)} (из ${input})`;
    }

    /**
     * Запуск pandoc там, где он живёт: на хосте или в одноразовом контейнере
     * @param {string[]} argv
     * @param {string} inputDir
     * @param {string} outDir
     */
    async _exec(argv, inputDir, outDir) {
        if (this._mode === 'host') {
            return run(argv, { cwd: this._root + (inputDir === '' ? '' : '/' + inputDir), timeout: this._timeout, maxBytes: 200_000 });
        }

        const name = 'locai-pandoc-' + crypto.randomBytes(4).toString('hex');
        const res = await run(
            this._dockerRun(name, inputDir, outDir, ['timeout', '-k', '5', String(this._timeout), ...argv]),
            { timeout: this._timeout + 30, maxBytes: 200_000 }, // запас на старт контейнера; внутри свой timeout
        );
        if (res.timedOut) {
            // клиент docker убит, а контейнер мог остаться — добиваем по имени
            await run([this._docker.bin, 'rm', '-f', name], { timeout: 15, maxBytes: 4096 }).catch(() => null);
        }
        return res;
    }

    /**
     * argv для `docker run`: только то, что нужно pandoc, и ничего больше.
     * @param {string} name
     * @param {string} inputDir
     * @param {?string} outDir
     * @param {string[]} command
     */
    _dockerRun(name, inputDir, outDir, command) {
        let uid = process.getuid?.() ?? 1000;
        let gid = process.getgid?.() ?? 1000;
        if (uid === 0) {
            uid = gid = 1000; // не запускаем pandoc от root, даже если агент запущен от root
        }
        const argv = [
            this._docker.bin, 'run', '--rm', '--name', name,
            '--network', 'none',
            '--read-only', '--tmpfs', '/tmp:rw,size=64m,mode=1777',
            '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
            '--memory', this._docker.memory, '--memory-swap', this._docker.memory,
            '--cpus', this._docker.cpus, '--pids-limit', String(this._docker.pids),
            '--user', `${uid}:${gid}`, '--env', 'HOME=/tmp',
            '--mount', bind(this._root, C_PROJECT, true),
        ];
        if (outDir !== null) {
            argv.push('--mount', bind(outDir, C_OUT, false));
        }
        if (this._css !== null && readableFile(this._css)) {
            argv.push('--mount', bind(realpath(this._css) ?? '', C_CSS, true));
        }
        argv.push('--workdir', this._projectPath(inputDir), this._docker.image);
        return [...argv, ...command];
    }

    /** Есть ли docker и собранный образ (кешируется на сеанс) */
    async _imageReadyCheck() {
        if (this._imageReady === null) {
            this._imageReady = commandExists(this._docker.bin)
                && (await run([this._docker.bin, 'image', 'inspect', this._docker.image], { timeout: 30, maxBytes: 65536 })
                    .then((r) => r.code === 0, () => false));
        }
        return this._imageReady;
    }

    /**
     * Версия программы внутри образа ('' — не читается, null — нет программы)
     * @param {string} bin
     * @returns {Promise<?string>}
     */
    async _containerVersion(bin) {
        let res;
        try {
            res = await run(this._dockerRun('locai-pandoc-check-' + crypto.randomBytes(3).toString('hex'), '', null, [bin, '--version']),
                { timeout: 60, maxBytes: 4096 });
        } catch {
            return null;
        }
        if (res.code !== 0) {
            return null;
        }
        return trim(res.out.split('\n')[0] ?? '');
    }

    /**
     * Путь проекта так, как его видит pandoc
     * @param {string} rel
     */
    _projectPath(rel) {
        const base = this._mode === 'docker' ? C_PROJECT : this._root;
        return rel === '' ? base : base + '/' + rel;
    }

    /**
     * @param {string} outDir
     * @param {string} name
     */
    _outPath(outDir, name) {
        return (this._mode === 'docker' ? C_OUT : outDir) + '/' + name;
    }

    /**
     * Путь относительно корня проекта
     * @param {string} p
     */
    _relative(p) {
        const real = realpath(p);
        if (real === null) {
            return p;
        }
        return real.startsWith(this._root + '/') ? real.slice(this._root.length + 1) : real;
    }

    /**
     * @param {string} real
     * @param {string} rel
     */
    _requireInside(real, rel) {
        if (real !== this._root && !real.startsWith(this._root + '/')) {
            throw new ToolFailure(`Путь вне проекта: ${rel}`);
        }
    }

    /**
     * ../.. в путях модели запрещены; возвращает null для пустого пути
     * @param {string} p
     * @param {string} what
     * @returns {?string}
     */
    _normalize(p, what) {
        p = trim(p);
        if (p === '') {
            return null;
        }
        if (p.startsWith('/') || p.includes('\0') || p.includes('\\')) {
            throw new ToolFailure(`Недопустимый ${what}: ${p} — абсолютные пути и backslash запрещены, путь внутри проекта`);
        }
        const parts = [];
        for (const part of p.split('/')) {
            if (part === '' || part === '.') {
                continue;
            }
            if (part === '..') {
                throw new ToolFailure(`Недопустимый ${what} (выход за пределы через ..): ${p}`);
            }
            parts.push(part);
        }
        return parts.length === 0 ? null : parts.join('/');
    }
}

/**
 * Первая строка вывода `BIN --version` ('' — версия не читается)
 * @param {string} bin
 */
export async function binaryVersion(bin) {
    let res;
    try {
        res = await run([bin, '--version'], { timeout: 10, maxBytes: 4096 });
    } catch {
        return '';
    }
    return trim(res.out.split('\n')[0] ?? '');
}

/**
 * --mount вместо -v: двоеточие в пути не ломает разбор; запятую в пути docker не поддерживает
 * @param {string} src
 * @param {string} dst
 * @param {boolean} readonly
 */
function bind(src, dst, readonly) {
    if (src.includes(',') || src.includes('"')) {
        throw new ToolFailure(`Путь с запятой или кавычкой нельзя смонтировать в контейнер: ${src}`);
    }
    return `type=bind,source=${src},target=${dst}` + (readonly ? ',readonly' : '');
}

function tempDir() {
    const dir = path.join(os.tmpdir(), 'locai-pandoc-' + crypto.randomBytes(6).toString('hex'));
    try {
        fs.mkdirSync(dir, { mode: 0o700 });
    } catch {
        throw new ToolFailure('Не удалось создать временную папку для результата');
    }
    try {
        fs.chmodSync(dir, 0o777); // в контейнер пишет другой uid, если агент запущен от root
    } catch {
        // как @chmod в PHP
    }
    return dir;
}

/**
 * Хвост stderr: последние max байт (как substr в PHP; разрезанный символ → U+FFFD, у PHP — «?»)
 * @param {string} text
 */
function tail(text, max = 2000) {
    const bytes = Buffer.from(trim(text), 'utf8');
    return bytes.length > max ? '…' + bytes.subarray(bytes.length - max).toString('utf8') : bytes.toString('utf8');
}

/** @param {number} bytes */
function formatSize(bytes) {
    return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} КБ` : `${bytes} Б`;
}

/**
 * Расширение как pathinfo(PATHINFO_EXTENSION): после последней точки имени (у «.md» — «md»)
 * @param {string} p
 */
function extension(p) {
    const base = path.basename(p);
    const i = base.lastIndexOf('.');
    return i < 0 ? '' : base.slice(i + 1);
}

/** @param {string} s strtolower в PHP 8: только ASCII */
function asciiLower(s) {
    return s.replace(/[A-Z]+/g, (c) => c.toLowerCase());
}

/** @param {unknown} v (int) в PHP: нечисловое → 0 */
function int(v) {
    const n = Math.trunc(Number(v));
    return Number.isFinite(n) ? n : 0;
}

/**
 * @param {string} p
 * @returns {?string}
 */
function realpath(p) {
    try {
        return fs.realpathSync(p);
    } catch {
        return null;
    }
}

/** @param {string} p */
function isFile(p) {
    try {
        return fs.statSync(p).isFile();
    } catch {
        return false;
    }
}

/** @param {string} p */
function readableFile(p) {
    try {
        fs.accessSync(p, fs.constants.R_OK);
        return fs.statSync(p).isFile();
    } catch {
        return false;
    }
}

/** @param {string} p */
function isLink(p) {
    try {
        return fs.lstatSync(p).isSymbolicLink();
    } catch {
        return false;
    }
}
