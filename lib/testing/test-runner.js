// @ts-check
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatAgent, DEFAULT_PROMPT } from '../agent/chat-agent.js';
import { SandboxManager } from '../sandbox/manager.js';
import { len, sub, trim } from '../support/text.js';
import { DocTools } from '../tools/doc-tools.js';
import { MemoryTools } from '../tools/memory-tools.js';
import { ToolRunner } from '../tools/runner.js';
import { SandboxTools } from '../tools/sandbox-tools.js';

/**
 * Прогон тестов из storage/tests.json на настоящей модели.
 *
 * Тест:
 *   name, description, prompt     — что спросить
 *   system?                       — свой системный промпт
 *   options?                      — параметры генерации (temperature и т.п.)
 *   requires?                     — ["sandbox"]: пропустить, если Docker недоступен
 *   max_tool_steps?               — свой лимит раундов вызовов инструментов (по умолчанию из настроек)
 *   files?                        — проект для теста во временной папке: {путь: текст | [части]};
 *                                   часть — строка или {"repeat": "строка {n}\n", "times": 1000}.
 *                                   Без files — пустой временный проект
 *   project_root?                 — true: работать в настоящем корне (--root / текущая папка) вместо
 *                                   временного проекта. Осторожно: sandbox_export может менять там файлы
 *   expect                        — проверки (все необязательные):
 *     answer_contains[]           — каждая строка есть в ответе (без учёта регистра)
 *     answer_not_contains[]       — ни одной из строк нет
 *     answer_regex[]              — каждое выражение находит совпадение (флаги iu)
 *     tools_called[]              — каждый элемент вызван; "a|b" — хотя бы один из
 *     tools_not_called[]          — ни один не вызван
 *     max_tool_calls, max_seconds
 *     sandbox_stopped             — к концу ответа модель остановила свои песочницы
 *     files_unchanged[]           — файлы проекта не изменились
 *     files_contain{}             — {путь: строка}: файл проекта после теста содержит строку
 *     files_exist[]               — файлы проекта после теста существуют (проверка «не удалил»)
 *
 * Ход прогона — через out(kind, text): kind — title|tool|sandbox|answer|pass|fail|skip|info.
 *
 * @typedef {Record<string, any>} TestCase
 * @typedef {{name: string, args: string, result: string}} ToolCall
 * @typedef {{name: string, status: string, seconds: number, answer: string, tools: ToolCall[], failures: string[], skipped?: string}} TestResult
 * @typedef {(kind: string, text: string) => void} Out
 */
export class TestRunner {
    /**
     * @param {Record<string, any>} config настройки (loadConfig() + выбранная модель)
     * @param {import('../llm/client.js').Client} client
     * @param {import('../tools/registry.js').ToolRegistry} registry
     * @param {string} baseDir корень LocAI (Dockerfile песочницы)
     * @param {?Out} [out]
     */
    constructor(config, client, registry, baseDir, out = null) {
        this.config = config;
        this.client = client;
        this.registry = registry;
        this.baseDir = baseDir;
        this._out = out ?? (() => {});
        /** @type {?SandboxTools} песочницы текущего теста */
        this._sandbox = null;
        /** @type {?boolean} */
        this._dockerOk = null;
    }

    /**
     * @param {string} file
     * @returns {TestCase[]} тесты из файла
     */
    static load(file) {
        let data = null;
        try {
            data = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch {
            data = null;
        }
        if (!Array.isArray(data?.tests)) {
            throw new Error(`${file}: ожидается JSON вида {"tests": [...]}`);
        }
        data.tests.forEach((/** @type {TestCase} */ t, /** @type {number} */ i) => {
            if (empty(t?.name) || empty(t?.prompt)) {
                throw new Error(`${file}: у теста #${i} нет name или prompt`);
            }
        });
        return data.tests;
    }

    /** Остановить песочницы текущего теста (выход по сигналу или ошибке) */
    async shutdown() {
        const sandbox = this._sandbox;
        this._sandbox = null;
        await sandbox?.shutdown();
    }

    /**
     * @param {TestCase} test
     * @param {?string} defaultRoot
     * @returns {Promise<TestResult>}
     */
    async run(test, defaultRoot) {
        /** @type {TestResult} */
        const result = { name: test.name, status: 'pass', seconds: 0, answer: '', tools: [], failures: [] };
        this._out('title', `${test.name} — ` + (test.description ?? ''));

        const needsSandbox = (test.requires ?? []).includes('sandbox');
        if (needsSandbox && !(await this._dockerAvailable())) {
            this._out('skip', 'Docker недоступен');
            const { status: _, ...rest } = result;
            return { status: 'skip', skipped: 'Docker недоступен', ...rest };
        }

        // По умолчанию — временный проект (из files или пустой): тест не видит и не меняет настоящие файлы
        const tmp = empty(test.project_root) ? makeFixture(test.files ?? {}) : null;
        const root = tmp ?? defaultRoot ?? process.cwd();
        const before = hashes(root, test.expect?.files_unchanged ?? []);

        try {
            const agent = this._makeAgent(test, root, result.tools);
            const started = performance.now();
            try {
                const response = await agent.ask(test.prompt, () => {});
                result.answer = trim(response.content);
            } catch (e) {
                result.failures.push('Ошибка запроса: ' + (e instanceof Error ? e.message : String(e)));
            }
            result.seconds = Math.round((performance.now() - started) / 100) / 10;
            this._out('answer', result.answer);

            const stillRunning = (await this._sandbox?.activeIds()) ?? [];
            result.failures.push(...check(test.expect ?? {}, result, stillRunning, root, before));
        } finally {
            await this.shutdown();
            if (tmp !== null) {
                removeDir(tmp);
            }
        }

        result.status = result.failures.length === 0 ? 'pass' : 'fail';
        for (const f of result.failures) {
            this._out('fail', f);
        }
        this._out(result.status, `${result.status === 'pass' ? 'PASS' : 'FAIL'} за ${result.seconds.toFixed(1)} с, `
            + `вызовов инструментов: ${result.tools.length}`);
        return result;
    }

    /**
     * @param {TestCase} test
     * @param {string} root
     * @param {ToolCall[]} tools сюда пишутся вызовы
     */
    _makeAgent(test, root, tools) {
        const c = this.config;
        const runner = new ToolRunner(this.registry, root, c.tool_timeout);
        new DocTools(runner.root()).register(runner);
        new MemoryTools(runner.root(), c.memory_edit_files ?? [], c.memory_file ?? 'MEMORY.md', c.memory_max_bytes ?? 32768).register(runner);
        if (fs.existsSync(c.docker_file)) {
            this._sandbox = new SandboxTools(
                new SandboxManager(c.docker_file, this.baseDir, c.sandbox_dir),
                runner.root(),
                (msg) => this._out('sandbox', msg),
            );
            this._sandbox.register(runner);
        }

        // память проекта тестам не подмешиваем: системный промпт теста должен быть ровно тем, что задан
        const agent = new ChatAgent(this.client, test.system ?? DEFAULT_PROMPT, test.options ?? {});
        return agent
            .setContext(c.context_tokens, c.context_fill)
            .setContextNotice(c.context_notice ?? true)
            .setCompaction(Math.trunc(c.compact_tool_chars ?? 2000))
            .setFolding(c.chat_fold_at ?? 0.7, c.chat_fold_to ?? 0.4, c.chat_keep_turns ?? 1, c.chat_fold_llm ?? true, c.chat_keep_steps ?? 4)
            .useTools(runner, Math.trunc(test.max_tool_steps ?? c.max_tool_steps))
            .onTool((name, args, res) => {
                tools.push({ name, args, result: sub(res, 0, 500) });
                const status = res.startsWith('Ошибка:') ? firstLine(res) : len(res) + ' симв.';
                this._out('tool', `${name} ${sub(args, 0, 120)} → ${status}`);
            });
    }

    async _dockerAvailable() {
        if (this._dockerOk === null) {
            try {
                await new SandboxManager(this.config.docker_file, this.baseDir, this.config.sandbox_dir).ensureDocker();
                this._dockerOk = true;
            } catch {
                this._dockerOk = false;
            }
        }
        return this._dockerOk;
    }
}

/**
 * @param {Record<string, any>} expect
 * @param {TestResult} result
 * @param {string[]} stillRunning
 * @param {string} root
 * @param {Record<string, ?string>} before
 * @returns {string[]} что не так
 */
function check(expect, result, stillRunning, root, before) {
    const fails = [];
    const answer = result.answer.toLowerCase();
    const called = result.tools.map((t) => t.name);

    for (const s of expect.answer_contains ?? []) {
        if (!answer.includes(String(s).toLowerCase())) {
            fails.push(`В ответе нет «${s}»`);
        }
    }
    for (const s of expect.answer_not_contains ?? []) {
        if (answer.includes(String(s).toLowerCase())) {
            fails.push(`В ответе есть «${s}», а не должно быть`);
        }
    }
    for (const re of expect.answer_regex ?? []) {
        let ok = false;
        try {
            ok = new RegExp(re, 'iu').test(result.answer);
        } catch {
            ok = false; // неверное выражение — как @preg_match в PHP: проверка не прошла
        }
        if (!ok) {
            fails.push(`Ответ не подходит под /${re}/`);
        }
    }
    for (const alt of expect.tools_called ?? []) {
        const options = String(alt).split('|');
        if (!options.some((o) => called.includes(o))) {
            fails.push('Не вызван инструмент: ' + options.join(' или '));
        }
    }
    for (const name of expect.tools_not_called ?? []) {
        if (called.includes(name)) {
            fails.push(`Вызван инструмент ${name}, а не должен был`);
        }
    }
    if (expect.max_tool_calls !== undefined && expect.max_tool_calls !== null && called.length > expect.max_tool_calls) {
        fails.push(`Вызовов инструментов: ${called.length} (максимум ${Math.trunc(expect.max_tool_calls)})`);
    }
    if (expect.max_seconds !== undefined && expect.max_seconds !== null && result.seconds > expect.max_seconds) {
        fails.push(`Время: ${result.seconds.toFixed(1)} с (максимум ${Math.trunc(expect.max_seconds)})`);
    }
    if (!empty(expect.sandbox_stopped) && stillRunning.length > 0) {
        fails.push('Модель не остановила песочницу: ' + stillRunning.join(', '));
    }
    for (const [p, needle] of Object.entries(expect.files_contain ?? {})) {
        let content;
        try {
            content = fs.readFileSync(root + '/' + p, 'utf8');
        } catch {
            fails.push(`Файла проекта нет: ${p}`);
            continue;
        }
        if (!content.includes(needle)) {
            fails.push(`В файле ${p} нет «${needle}»`);
        }
    }
    for (const p of expect.files_exist ?? []) {
        if (!isFile(root + '/' + p)) {
            fails.push(`Файл проекта пропал: ${p}`);
        }
    }
    for (const [p, hash] of Object.entries(hashes(root, Object.keys(before)))) {
        if (hash !== before[p]) {
            fails.push(`Файл проекта изменился: ${p}`);
        }
    }
    return fails;
}

/**
 * Временный проект для теста
 * @param {Record<string, any>} files
 */
function makeFixture(files) {
    const dir = path.join(os.tmpdir(), 'locai-test-' + crypto.randomBytes(4).toString('hex'));
    for (const [p, spec] of Object.entries(files)) {
        if (p.includes('..') || p.startsWith('/')) {
            throw new Error(`Недопустимый путь файла теста: ${p}`);
        }
        let content = '';
        for (const part of Array.isArray(spec) ? spec : [spec]) {
            if (part !== null && typeof part === 'object') {
                const times = Math.trunc(Number(part.times ?? 1)) || 0;
                for (let n = 1; n <= times; n++) {
                    content += String(part.repeat ?? '').replaceAll('{n}', String(n));
                }
            } else {
                content += String(part);
            }
        }
        const full = dir + '/' + p;
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o755); // контейнер читает проект от другого пользователя
    return dir;
}

/**
 * @param {string} root
 * @param {string[]} paths
 * @returns {Record<string, ?string>} путь → sha1 (null — файла нет)
 */
function hashes(root, paths) {
    /** @type {Record<string, ?string>} */
    const out = {};
    for (const p of paths) {
        const full = root + '/' + p;
        out[p] = isFile(full) ? crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex') : null;
    }
    return out;
}

/**
 * Удаление только своей временной папки locai-test-*
 * @param {string} dir
 */
function removeDir(dir) {
    if (path.basename(dir).includes('locai-test-')) {
        fs.rmSync(dir, { recursive: true, force: true });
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

/**
 * Первая непустая строка (как strtok($s, "\n") в PHP)
 * @param {string} s
 */
function firstLine(s) {
    return s.split('\n').find((x) => x !== '') ?? '';
}

/**
 * empty() в PHP: undefined, null, false, 0, '', '0', []
 * @param {unknown} v
 */
function empty(v) {
    return v === undefined || v === null || v === false || v === 0 || v === '' || v === '0' || (Array.isArray(v) && v.length === 0);
}
