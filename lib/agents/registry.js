// @ts-check
// Свои агенты: папки agents/<имя>/ в корне LocAI. В папке — agent.json (имя, название, описание) и index.js с
// классом агента (export default). Хост (консоль, позже окно) создаёт агента с контекстом AgentContext и
// вызывает welcome() — агент спрашивает, что ему нужно (вернул false — отмена), затем run().
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/**
 * @typedef {{name: string, title: string, description: string, version: string, dir: string}} AgentInfo
 * @typedef {{
 *   ask(question: string, def?: ?string): Promise<string>,
 *   yes(question: string, def: boolean): Promise<boolean>,
 *   say(text: string): void,
 *   log(kind: string, text: string): void,
 * }} AgentIO  ввод-вывод хоста: вопросы пользователю, сообщения, служебные строки
 * @typedef {{
 *   info: AgentInfo,
 *   config: Record<string, any>,
 *   client: import('../llm/client.js').Client,
 *   baseDir: string,
 *   io: AgentIO,
 *   onDelta: ?((content: string, reasoning: string) => void),
 *   signal: AbortSignal,
 *   createSession: (opts: Omit<import('../app/session.js').SessionOptions, 'baseDir'>) => Promise<import('../app/session.js').Session>,
 * }} AgentContext  что хост даёт агенту
 * @typedef {{welcome(): Promise<boolean>, run(): Promise<void>, shutdown?(): Promise<void>}} CustomAgent
 */

/**
 * Агенты из папки: у каждого — agent.json и index.js; по имени папки
 * @param {string} dir папка agents/
 * @returns {AgentInfo[]}
 */
export function listAgents(dir) {
    if (!fs.existsSync(dir)) return [];
    /** @type {AgentInfo[]} */
    const out = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory() || !NAME_RE.test(e.name)) continue;
        const manifest = path.join(dir, e.name, 'agent.json');
        if (!fs.existsSync(manifest) || !fs.existsSync(path.join(dir, e.name, 'index.js'))) continue;
        let m;
        try {
            m = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        } catch (err) {
            throw new Error(`${manifest}: неверный JSON (${err instanceof Error ? err.message : err})`);
        }
        out.push({
            name: e.name,
            title: String(m?.title ?? e.name),
            description: String(m?.description ?? ''),
            version: String(m?.version ?? ''),
            dir: path.join(dir, e.name),
        });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Найти агента по имени или номеру в списке (с 1)
 * @param {AgentInfo[]} agents
 * @param {string} key
 */
export function pickAgent(agents, key) {
    const k = key.trim();
    if (/^\d+$/.test(k)) return agents[Number(k) - 1] ?? null;
    return agents.find((a) => a.name === k) ?? null;
}

/**
 * Загрузить и создать агента
 * @param {AgentInfo} info
 * @param {Omit<AgentContext, 'info'>} ctx
 * @returns {Promise<CustomAgent>}
 */
export async function loadAgent(info, ctx) {
    const mod = await import(pathToFileURL(path.join(info.dir, 'index.js')).href);
    const AgentClass = mod.default;
    if (typeof AgentClass !== 'function') throw new Error(`${info.dir}/index.js: нужен export default class`);
    const agent = new AgentClass({ ...ctx, info });
    for (const m of ['welcome', 'run']) {
        if (typeof agent[m] !== 'function') throw new Error(`Агент «${info.name}»: нет метода ${m}()`);
    }
    return agent;
}

/**
 * Запустить агента: welcome() → run(); shutdown() — всегда
 * @param {CustomAgent} agent
 * @returns {Promise<boolean>} false — отменено в welcome()
 */
export async function runAgent(agent) {
    try {
        if (!(await agent.welcome())) return false;
        await agent.run();
        return true;
    } finally {
        await agent.shutdown?.();
    }
}
