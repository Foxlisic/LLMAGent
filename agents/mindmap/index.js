// @ts-check
// Агент mindmap: картирование выбранного проекта. welcome() спрашивает папку проекта (и можно ли перезаписать
// OVERVIEW.md), run() — предварительный обзор без модели (scan.js), затем сеанс агента только с инструментами
// чтения: шаг «исследование» (точки входа, цепочки вызовов) и шаг «запись» — текст OVERVIEW.md, который агент
// mindmap сам записывает в корень проекта. Других файлов проекта он не меняет.
import fs from 'node:fs';
import path from 'node:path';
import { SYSTEM, survey, write } from './prompts.js';
import { factsText, scanProject } from './scan.js';

/** Только чтение: всё, что может менять файлы или запускать код, — выключено */
const WRITE_TOOLS = ['memory_update', 'pandoc_convert', 'note', 'show_image'];

export default class MindmapAgent {
    /** @param {import('../../lib/agents/registry.js').AgentContext} ctx */
    constructor(ctx) {
        this.ctx = ctx;
        /** @type {?string} */
        this.root = null;
        /** @type {?import('../../lib/app/session.js').Session} */
        this.session = null;
    }

    /** Спросить папку проекта; false — отмена */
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

    async run() {
        const { io, ctx } = { io: this.ctx.io, ctx: this.ctx };
        const root = /** @type {string} */ (this.root);
        const facts = scanProject(root);
        io.say(`Обзор: ${facts.files} файлов; ${facts.languages.slice(0, 4).map((l) => `${l.name} ${l.files}`).join(', ') || 'языки не распознаны'}; `
            + `точки входа: ${facts.entries.slice(0, 5).join(', ') || '—'}`);

        this.session = await ctx.createSession({
            root, tools: true, memory: false, sandbox: false, toolsOff: WRITE_TOOLS, prompt: SYSTEM,
        });
        const agent = this.session.agent;
        const opts = { signal: ctx.signal };
        io.say('Шаг 1/2: исследую точки входа и цепочки вызовов…');
        await agent.ask(survey(factsText(facts)), ctx.onDelta, opts);
        io.say('\nШаг 2/2: пишу OVERVIEW.md…');
        const response = await agent.ask(write(facts.name), ctx.onDelta, opts);
        const text = unwrap(response.content);
        if (text.trim() === '') throw new Error('Модель вернула пустой текст — OVERVIEW.md не записан');
        const target = path.join(root, 'OVERVIEW.md');
        const stamp = `\n\n---\n_Составлено агентом mindmap (LocAI), ${new Date().toISOString().slice(0, 10)}._\n`;
        fs.writeFileSync(target, text.trimEnd() + stamp);
        io.say(`\nГотово: ${target} (${[...text].length} симв.)`);
    }

    async shutdown() {
        await this.session?.shutdown();
    }
}

/**
 * Снять обёртку ```markdown … ```, если модель всё же её добавила
 * @param {string} text
 */
export function unwrap(text) {
    const m = /^\s*```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i.exec(text);
    return m ? m[1] : text.trim();
}
