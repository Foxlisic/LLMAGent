// @ts-check
// Свои агенты: папки agents/<имя>/ в корне LocAI. В папке — agent.json (имя, название, описание) и index.js с
// классом агента (export default). Хост создаёт агента с контекстом AgentContext.
// Консоль: welcome() — агент спрашивает, что ему нужно (вернул false — отмена), затем run().
// Окно (Автоматизация): папка проекта уже выбрана (ctx.root); под сообщением агента — кнопки options(), щелчок
// или своё сообщение → message(text). Агента без message() окно запускает как консоль: welcome() → run().
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/**
 * @typedef {{name: string, title: string, description: string, version: string, dir: string}} AgentInfo
 * @typedef {{label: string, text?: string}} AgentOption  кнопка: label — надпись, text — сообщение агенту (по умолчанию label)
 * @typedef {{
 *   ask(question: string, def?: ?string, choices?: string[]): Promise<string>,
 *   yes(question: string, def: boolean): Promise<boolean>,
 *   say(text: string): void,
 *   log(kind: string, text: string): void,
 * }} AgentIO  ввод-вывод хоста: вопросы пользователю (choices — в окне кнопками), сообщения (Markdown), служебные строки
 * @typedef {{
 *   info: AgentInfo,
 *   config: Record<string, any>,
 *   client: import('../llm/client.js').Client,
 *   baseDir: string,
 *   root: ?string,
 *   io: AgentIO,
 *   onDelta: ?((content: string, reasoning: string) => void),
 *   signal: AbortSignal,
 *   createSession: (opts: Omit<import('../app/session.js').SessionOptions, 'baseDir'>) => Promise<import('../app/session.js').Session>,
 * }} AgentContext  что хост даёт агенту; root — папка проекта, если хост её уже знает (окно), иначе null.
 *   signal и onDelta в окне — свои у каждого ответа: читать при каждом вызове, не запоминать
 * @typedef {{welcome(): Promise<boolean>, run(): Promise<void>, shutdown?(): Promise<void>,
 *   options?(): AgentOption[], message?(text: string): Promise<void>, greeting?(): string}} CustomAgent
 */

/** Кнопка агента без message(): запустить как в консоли */
export const RUN_OPTION = 'Запустить';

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
 * Агент по имени (нет — понятная ошибка)
 * @param {string} dir
 * @param {string} name
 */
export function findAgent(dir, name) {
    const info = listAgents(dir).find((a) => a.name === name);
    if (info === undefined) throw new Error(`Нет агента «${name}» в ${dir}`);
    return info;
}

/**
 * Кнопки агента: options() с text по умолчанию = label; без message() — одна «Запустить»
 * @param {CustomAgent} agent
 * @returns {{label: string, text: string}[]}
 */
export function agentOptions(agent) {
    if (typeof agent.message !== 'function') return [{ label: RUN_OPTION, text: RUN_OPTION }];
    const list = typeof agent.options === 'function' ? agent.options() : [];
    return list.filter((o) => o && typeof o.label === 'string' && o.label.trim() !== '')
        .map((o) => ({ label: o.label, text: typeof o.text === 'string' && o.text !== '' ? o.text : o.label }));
}

/**
 * Загрузить и создать агента. ctx дополняется info и передаётся как есть (геттеры signal/onDelta окна живы)
 * @param {AgentInfo} info
 * @param {Omit<AgentContext, 'info'>} ctx
 * @returns {Promise<CustomAgent>}
 */
export async function loadAgent(info, ctx) {
    const mod = await import(pathToFileURL(path.join(info.dir, 'index.js')).href);
    const AgentClass = mod.default;
    if (typeof AgentClass !== 'function') throw new Error(`${info.dir}/index.js: нужен export default class`);
    const agent = new AgentClass(Object.assign(ctx, { info }));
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
