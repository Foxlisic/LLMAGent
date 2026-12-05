// @ts-check
// Агент mindmap: картирование выбранного проекта.
// Консоль: welcome() спрашивает папку проекта (и можно ли перезаписать OVERVIEW.md), run() пишет OVERVIEW.md.
// Окно (Автоматизация): папка уже выбрана (ctx.root); кнопки options() — «Составить OVERVIEW.md», «Быстрый обзор»;
// любое другое сообщение — вопрос о проекте (тот же сеанс только с инструментами чтения).
// OVERVIEW.md: предварительный обзор без модели (scan.js), затем сеанс агента: шаг «исследование» (точки входа,
// цепочки вызовов) и шаг «запись» — текст, который агент mindmap сам записывает в корень проекта. Других файлов
// проекта он не меняет.
import fs from 'node:fs';
import path from 'node:path';
import { SYSTEM, question, survey, write } from './prompts.js';
import { factsText, scanProject } from './scan.js';

/** Только чтение: всё, что может менять файлы или запускать код, — выключено */
const WRITE_TOOLS = ['memory_update', 'pandoc_convert', 'note', 'show_image'];

export const OPTION_OVERVIEW = 'Составить OVERVIEW.md';
export const OPTION_SCAN = 'Быстрый обзор (без модели)';

export default class MindmapAgent {
    /** @param {import('../../lib/agents/registry.js').AgentContext} ctx */
    constructor(ctx) {
        this.ctx = ctx;
        /** @type {?string} */
        this.root = ctx.root ?? null;
        /** @type {?import('../../lib/app/session.js').Session} */
        this.session = null;
        /** сеанс уже получил обзор проекта (для своих вопросов) */
        this.briefed = false;
    }

    /** Окно: первое сообщение чата агента */
    greeting() {
        return `**${this.ctx.info.title}**\n\nПроект: \`${this.root ?? '—'}\`\n\n`
            + `«${OPTION_OVERVIEW}» — изучу код и напишу в корне проекта OVERVIEW.md: язык, структура, точки входа, `
            + `цепочки вызовов. «${OPTION_SCAN}» — сводка по файлам за секунду. Можно и просто спросить о проекте.`;
    }

    options() {
        return [{ label: OPTION_OVERVIEW }, { label: OPTION_SCAN }];
    }

    /**
     * Окно: кнопка или своё сообщение
     * @param {string} text
     */
    async message(text) {
        this._requireRoot();
        const t = text.trim();
        if (t === OPTION_OVERVIEW) {
            const target = path.join(/** @type {string} */ (this.root), 'OVERVIEW.md');
            if (fs.existsSync(target) && !(await this.ctx.io.yes(`\`${target}\` уже есть — перезаписать?`, false))) {
                this.ctx.io.say('Оставил как есть.');
                return;
            }
            await this.run();
        } else if (t === OPTION_SCAN) {
            this.ctx.io.say(scanSummary(scanProject(/** @type {string} */ (this.root))));
        } else {
            await this._question(t);
        }
    }

    /** Консоль: спросить папку проекта; false — отмена */
    async welcome() {
        const { io } = this.ctx;
        io.say(`${this.ctx.info.title}: изучу проект и напишу в его корне OVERVIEW.md — язык, структура, точки входа, цепочки вызовов.`);
        for (;;) {
            const answer = (await io.ask('Папка проекта (полный путь или от текущей; пусто — отмена)', '')).trim();
            if (answer === '') return false;
            const dir = path.resolve(answer.replace(/^~(?=$|\/)/, process.env.HOME ?? '~'));
            if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
                io.say(`Нет такой папки: ${dir}`);
                continue;
            }
            const target = path.join(dir, 'OVERVIEW.md');
            if (fs.existsSync(target) && !(await io.yes(`${target} уже есть — перезаписать?`, false))) continue;
            this.root = dir;
            return true;
        }
    }

    /** OVERVIEW.md: обзор без модели → исследование → запись (каждый раз новый сеанс) */
    async run() {
        const { io, ctx } = { io: this.ctx.io, ctx: this.ctx };
        const root = this._requireRoot();
        const facts = scanProject(root);
        io.say(`Обзор: ${facts.files} файлов; ${facts.languages.slice(0, 4).map((l) => `${l.name} ${l.files}`).join(', ') || 'языки не распознаны'}; `
            + `точки входа: ${facts.entries.slice(0, 5).join(', ') || '—'}`);

        const agent = (await this._newSession()).agent;
        io.say('Шаг 1/2: исследую точки входа и цепочки вызовов…');
        await agent.ask(survey(factsText(facts)), ctx.onDelta, { signal: ctx.signal });
        this.briefed = true;
        io.say('\nШаг 2/2: пишу OVERVIEW.md…');
        const response = await agent.ask(write(facts.name), ctx.onDelta, { signal: ctx.signal });
        const text = unwrap(response.content);
        if (text.trim() === '') throw new Error('Модель вернула пустой текст — OVERVIEW.md не записан');
        const target = path.join(root, 'OVERVIEW.md');
        const stamp = `\n\n---\n_Составлено агентом mindmap (LocAI), ${new Date().toISOString().slice(0, 10)}._\n`;
        fs.writeFileSync(target, text.trimEnd() + stamp);
        io.say(`\nГотово: ${target} (${[...text].length} симв.)`);
    }

    async shutdown() {
        await this.session?.shutdown();
        this.session = null;
    }

    /** @param {string} text */
    async _question(text) {
        const root = this._requireRoot();
        const session = this.session ?? (await this._newSession());
        const facts = this.briefed ? null : factsText(scanProject(root));
        this.briefed = true;
        await session.agent.ask(question(text, facts), this.ctx.onDelta, { signal: this.ctx.signal });
    }

    async _newSession() {
        await this.shutdown();
        this.briefed = false;
        this.session = await this.ctx.createSession({
            root: this._requireRoot(), tools: true, memory: false, sandbox: false, toolsOff: WRITE_TOOLS, prompt: SYSTEM,
        });
        return this.session;
    }

    _requireRoot() {
        const root = this.root;
        if (root === null) throw new Error('Папка проекта не выбрана');
        if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`Нет папки проекта: ${root}`);
        return root;
    }
}

/**
 * Быстрый обзор для чата (Markdown)
 * @param {ReturnType<typeof scanProject>} f
 */
export function scanSummary(f) {
    const list = (/** @type {string[]} */ a, n = 12) => (a.length === 0 ? '—' : a.slice(0, n).map((x) => `\`${x}\``).join(', ')
        + (a.length > n ? ` и ещё ${a.length - n}` : ''));
    return [
        `**Быстрый обзор: ${f.name}** — ${f.files} файлов${f.truncated ? ' (не все: слишком много)' : ''}`,
        '',
        `- Языки: ${f.languages.slice(0, 6).map((l) => `${l.name} ${l.files}`).join(', ') || '—'}`,
        `- Файлы сборки и описания: ${list(f.manifests.map((m) => m.path))}`,
        `- Кандидаты в точки входа: ${list(f.entries)}`,
        `- Роутинг: ${list(f.routes)}`,
        `- Слои: ${list(f.layers.map((l) => `${l.path} (${l.files})`))}`,
    ].join('\n');
}

/**
 * Снять обёртку ```markdown … ```, если модель всё же её добавила
 * @param {string} text
 */
export function unwrap(text) {
    const m = /^\s*```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i.exec(text);
    return m ? m[1] : text.trim();
}
