// @ts-check
import fs from 'node:fs';
import { ChatAgent, ProjectMemory } from '../agent/index.js';
import { SandboxManager } from '../sandbox/index.js';
import { len } from '../support/text.js';
import { describeCall, resultSummary } from '../tools/brief.js';
import { DocTools, MemoryTools, PandocTools, ToolRegistry, ToolRunner } from '../tools/index.js';
import { ImageTools } from '../tools/image-tools.js';
import { loadPrompts, ownParts } from '../agent/prompts.js';
import { SandboxTools } from '../tools/sandbox-tools.js';

/**
 * Сеанс агента — одинаково для консоли (cli/locai.js) и окна (gui/main): агент с настройками контекста,
 * память проекта, инструменты из tool.json + doc_*, memory_update, pandoc_convert, песочница.
 * Порядок подключения задаёт текст системного промпта — не менять без `make golden`.
 *
 * О ходе работы сеанс сообщает через log(kind, text): kind — tool | context | sandbox.
 *
 * @typedef {(kind: 'tool'|'context'|'sandbox', text: string) => void} SessionLog
 * @typedef {{phase: 'start'|'done', id: string, name: string, args: string, label: string, brief: string,
 *   result?: string, summary?: string, error?: boolean}} ToolEvent
 *   шаг агента для окна: start — инструмент запрошен, done — с результатом (тот же id)
 * @typedef {object} SessionOptions
 * @property {string} root         корень проекта для инструментов и памяти
 * @property {string} baseDir      корень LocAI (Dockerfile песочницы)
 * @property {boolean} [tools]     false — без инструментов (--no-tools)
 * @property {boolean} [memory]    false — без памяти проекта (--no-memory)
 * @property {boolean} [sandbox]   false — без sandbox_* (--no-sandbox)
 * @property {?SessionLog} [log]
 * @property {?(event: ToolEvent) => void} [onTool] шаги с краткой записью (окно)
 * @property {?string} [prompt]    главный системный промпт (по умолчанию — DEFAULT_PROMPT)
 * @property {string[]} [toolsOff] выключенные инструменты сеанса (свойства в окне)
 * @property {?string} [sandboxProfile] профиль docker.json по умолчанию для sandbox_start
 * @property {Record<string, string>} [prompts] свои тексты частей системного промпта (lib/agent/prompts.js)
 * @property {?import('../tools/image-tools.js').ImageSource} [images] картинки диалога для read_image (окно)
 * @property {boolean} [imagesVisible] модель понимает картинки: read_image прикладывает саму картинку
 * @property {?import('../tools/image-tools.js').ImageSink} [imageSink] картинки в ответ — show_image (окно)
 * @property {?import('../agent/base-agent.js').OnContext} [onContext] карта контекста перед каждым запросом и после ответа (окно)
 */
export class Session {
    /**
     * @param {ChatAgent} agent
     * @param {?ProjectMemory} memory
     * @param {?ToolRunner} runner
     * @param {?SandboxTools} sandbox
     * @param {string} root
     */
    constructor(agent, memory, runner, sandbox, root) {
        this.agent = agent;
        this.memory = memory;
        this.runner = runner;
        this.sandbox = sandbox;
        this.root = root;
    }

    /** Остановить песочницы сеанса (выход, закрытие окна) */
    async shutdown() {
        await this.sandbox?.shutdown();
    }
}

/**
 * @param {Record<string, any>} config настройки (loadConfig() + выбранная модель)
 * @param {import('../llm/client.js').Client} client
 * @param {SessionOptions} opts
 * @returns {Promise<Session>}
 */
export async function createSession(config, client, opts) {
    const log = opts.log ?? (() => {});
    const root = opts.root;
    const memory = opts.memory === false ? null : ProjectMemory.load(root, config.memory_file, config.memory_max_bytes);

    // промпты: встроенные ← storage/prompts.json (базовый профиль) ← свои из свойств окна
    const basePrompts = config.prompts_file ? loadPrompts(config.prompts_file) : null;
    const prompts = { ...(basePrompts ? ownParts(basePrompts.parts) : {}), ...(opts.prompts ?? {}) };
    const agent = new ChatAgent(client, opts.prompt ?? basePrompts?.prompt ?? undefined)
        .setContext(config.context_tokens, config.context_fill)
        .setContextNotice(config.context_notice)
        .setCompaction(config.compact_tool_chars)
        .setFolding(config.chat_fold_at, config.chat_fold_to, config.chat_keep_turns, config.chat_fold_llm, config.chat_keep_steps ?? 4)
        .setImageTurns(config.chat_image_turns ?? 3)
        .useMemory(memory)
        .setPrompts(prompts);

    /** @type {?ToolRunner} */
    let runner = null;
    /** @type {?SandboxTools} */
    let sandbox = null;
    if (opts.tools !== false) {
        runner = new ToolRunner(new ToolRegistry(config.tools_file, config.allowed_commands), root, config.tool_timeout)
            .disable(opts.toolsOff ?? [])
            .setPrompts(prompts);
        new DocTools(runner.root()).register(runner);
        new MemoryTools(runner.root(), config.memory_edit_files, config.memory_file, config.memory_max_bytes).register(runner);

        // Конвертация документов: одноразовый контейнер (или pandoc хоста); без образа инструмент не предлагается.
        // От --no-sandbox не зависит: это не песочница модели.
        await new PandocTools(runner.root(), pandocOptions(config, opts.baseDir)).register(runner);

        if (opts.sandbox !== false && fs.existsSync(config.docker_file)) {
            sandbox = new SandboxTools(
                new SandboxManager(config.docker_file, opts.baseDir, config.sandbox_dir),
                runner.root(),
                (msg) => log('sandbox', msg),
            );
            sandbox.useProfile(opts.sandboxProfile ?? null);
            sandbox.register(runner);
            await sandbox.cleanup(); // песочницы упавших ранее агентов
        }
        // картинки (только окно): read_image — перечитать картинку чата, show_image — картинка в ответ
        if (opts.images || opts.imageSink) {
            new ImageTools(agent, {
                source: opts.images ?? null, sink: opts.imageSink ?? null, sandbox, root: runner.root(),
                sees: opts.imagesVisible === true,
            }).register(runner);
        }
        agent.useTools(runner, config.max_tool_steps);
    }

    agent.onNotice((text) => log('context', text));
    if (opts.onContext) agent.onContext(opts.onContext);
    const describe = (/** @type {string} */ name, /** @type {string} */ args) => describeCall(runner?.registry().get(name) ?? null, name, args);
    agent.onToolStart((name, args, id) => opts.onTool?.({ phase: 'start', id, name, args, ...describe(name, args) }));
    agent.onTool((name, args, result, id) => {
        log('tool', `${name} ${args} → ${toolStatus(result)}`);
        opts.onTool?.({ phase: 'done', id, name, args, ...describe(name, args), result, summary: resultSummary(result),
            error: result.startsWith('Ошибка:') });
    });
    return new Session(agent, memory, runner, sandbox, root);
}

/**
 * Короткий итог вызова инструмента для журнала: первая строка ошибки или размер результата
 * @param {string} result
 */
export function toolStatus(result) {
    return result.startsWith('Ошибка:') ? result.split('\n')[0] : `${len(result)} симв.`;
}

/**
 * Строка о памяти проекта для журнала ([memory] …)
 * @param {Session} session
 * @param {Record<string, any>} config
 * @param {boolean} disabled память отключена флагом
 */
export function memoryStatus(session, config, disabled) {
    if (session.memory !== null) {
        return 'Память проекта загружена: ' + session.memory.describe();
    }
    return disabled
        ? 'Память проекта отключена (--no-memory)'
        : `Память проекта не найдена: ${config.memory_file} в корне ${session.root}`;
}

/**
 * Секция pandoc настроек + образ и лимиты песочницы (docker.json) для режима docker.
 * @param {Record<string, any>} config
 * @param {string} baseDir
 */
export function pandocOptions(config, baseDir) {
    const opts = { ...(config.pandoc ?? {}) };
    if ((opts.mode ?? 'docker') !== 'host' && opts.docker?.image === undefined) {
        const sandbox = new SandboxManager(config.docker_file, baseDir, config.sandbox_dir);
        opts.docker = { ...(opts.docker ?? {}), ...PandocTools.sandboxOptions(sandbox) };
    }
    return opts;
}
