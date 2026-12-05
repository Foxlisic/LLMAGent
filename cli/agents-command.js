// @ts-check
// Свои агенты в консоли (agents/<имя>/):
//   node cli/locai.js agents             список
//   node cli/locai.js agents NAME|N      запустить (вопросы агента — из ввода, построчно)
//   в диалоге: /agents                   список, номер — запустить
import path from 'node:path';
import { ROOT } from '../config.js';
import { listAgents, loadAgent, pickAgent, runAgent } from '../lib/agents/registry.js';
import { createSession } from '../lib/app/session.js';
import { LlmError } from '../lib/llm/index.js';
import { SandboxError } from '../lib/sandbox/index.js';
import { thinkingPrinter } from './output.js';

export const AGENTS_DIR = path.join(ROOT, 'agents');

/**
 * @typedef {{ask(question: string): Promise<?string>}} LineInput  вопрос → строка (null — ввод закончился)
 */

export class AgentsCommand {
    /**
     * @param {Record<string, any>} config настройки с выбранной моделью
     * @param {import('../lib/llm/client.js').Client} client
     * @param {{out: NodeJS.WritableStream, tty: boolean, think: boolean, input: LineInput, dir?: string}} io
     */
    constructor(config, client, io) {
        this.config = config;
        this.client = client;
        this.out = io.out;
        this.tty = io.tty;
        this.think = io.think;
        this.input = io.input;
        this.dir = io.dir ?? AGENTS_DIR;
    }

    /** Нумерованный список агентов */
    list() {
        const agents = listAgents(this.dir);
        if (agents.length === 0) {
            this.out.write(`Агентов нет: папка ${this.dir} пуста\n`);
            return agents;
        }
        this.out.write('Агенты:\n');
        agents.forEach((a, i) => {
            this.out.write(`  ${i + 1}. ${a.name} — ${a.title}${a.version ? ` (${a.version})` : ''}\n`);
            if (a.description) this.out.write(this._dim(`     ${a.description}`) + '\n');
        });
        return agents;
    }

    /**
     * Список и выбор по номеру или имени (/agents в диалоге)
     * @returns {Promise<number>}
     */
    async choose() {
        const agents = this.list();
        if (agents.length === 0) return 1;
        const key = await this.input.ask('Номер или имя агента (пусто — отмена): ');
        if (key === null || key.trim() === '') {
            this.out.write('Отменено\n');
            return 1;
        }
        return this.run(key);
    }

    /**
     * Запустить агента: welcome() → run(); Ctrl+C — прервать
     * @param {string} key номер в списке или имя
     * @returns {Promise<number>}
     */
    async run(key) {
        const agents = listAgents(this.dir);
        const info = pickAgent(agents, key);
        if (info === null) {
            this.out.write(`Нет агента «${key}». Список: node cli/locai.js agents\n`);
            return 1;
        }
        const printer = thinkingPrinter(this.out, this.tty, this.think);
        const controller = new AbortController();
        const onSigint = () => controller.abort();
        const say = (/** @type {string} */ text) => {
            printer.end();
            this.out.write(text + '\n');
        };
        const agent = await loadAgent(info, {
            config: this.config,
            client: this.client,
            baseDir: ROOT,
            root: null,
            onDelta: printer.onDelta,
            signal: controller.signal,
            io: {
                ask: async (question, def = null) => {
                    printer.end();
                    const line = await this.input.ask(`${question}${def ? ` [${def}]` : ''}: `);
                    if (line === null) return '';
                    return line.trim() === '' && def !== null ? def : line;
                },
                yes: async (question, def) => {
                    printer.end();
                    const line = (await this.input.ask(`${question} ${def ? '(Y/n)' : '(y/N)'}: `)) ?? '';
                    const a = line.trim().toLowerCase();
                    return a === '' ? def : ['y', 'yes', 'д', 'да'].includes(a);
                },
                say,
                log: (kind, text) => say(this._dim(`[${kind}] ${text}`)),
            },
            createSession: (opts) => createSession(this.config, this.client, {
                ...opts,
                baseDir: ROOT,
                log: (kind, text) => say(this._dim(`[${kind}] ${text}`)),
            }),
        });
        process.on('SIGINT', onSigint);
        try {
            const done = await runAgent(agent);
            if (!done) this.out.write('Отменено\n');
            return done ? 0 : 1;
        } catch (e) {
            printer.end();
            if (controller.signal.aborted) {
                this.out.write('\nПрервано\n');
                return 130;
            }
            if (e instanceof LlmError || e instanceof SandboxError || e instanceof Error) {
                this.out.write(`\nОшибка агента «${info.name}»: ${e.message}\n`);
                return 1;
            }
            throw e;
        } finally {
            process.off('SIGINT', onSigint);
        }
    }

    /** @param {string} s */
    _dim(s) {
        return this.tty ? `\x1b[2m${s}\x1b[0m` : s;
    }
}
