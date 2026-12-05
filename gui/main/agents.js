// @ts-check
// Запуск агента в окне (Автоматизация): чат с agent (имя из agents/) и рабочим каталогом в свойствах (root).
// AgentHost — один агент на чат, живёт, пока открыт сеанс чата (до смены свойств, удаления, выхода).
// Каждое сообщение пользователя — «ход»: turn(text, out). Агент пишет в ответ этого хода (say, поток модели,
// шаги инструментов). Ход кончается, когда агент закончил дело или задал вопрос (io.ask / io.yes): тогда работа
// агента ждёт следующего сообщения, а под ответом — кнопки (варианты вопроса или options() агента).
import { RUN_OPTION, agentOptions } from '../../lib/agents/registry.js';

/**
 * @typedef {import('../../lib/agents/registry.js').CustomAgent} CustomAgent
 * @typedef {import('./db.js').Action} Action
 * @typedef {{say(text: string): void, delta(content: string, reasoning: string): void,
 *   log(kind: string, text: string): void, signal: AbortSignal}} TurnOutput  куда пишет ход
 */

const YES = ['да', 'yes', 'y', 'д'];
const NO = ['нет', 'no', 'n', 'н'];

export class AgentHost {
    constructor() {
        /** @type {?CustomAgent} */
        this.agent = null;
        /** @type {?TurnOutput} вывод текущего хода */
        this.out = null;
        /** @type {?{resolve: (text: string) => void, reject: (err: Error) => void}} агент ждёт ответа */
        this.waiting = null;
        /** @type {?{resolve: (actions: Action[]) => void, reject: (err: unknown) => void}} конец хода */
        this.done = null;
        /** агент без message(): welcome() уже прошёл */
        this.welcomed = false;
        this.closed = false;
    }

    /**
     * Ввод-вывод агента для AgentContext.io и геттеры signal / onDelta (свои у каждого хода)
     * @returns {Pick<import('../../lib/agents/registry.js').AgentContext, 'io'|'signal'|'onDelta'>}
     */
    context() {
        const host = this;
        return {
            io: {
                ask: (question, def = null, choices = []) => host._input(question, choices.length > 0 ? choices : def ? [def] : []),
                yes: async (question, def) => {
                    const a = (await host._input(question, ['Да', 'Нет'])).trim().toLowerCase();
                    return YES.includes(a) ? true : NO.includes(a) ? false : def;
                },
                say: (text) => host._out().say(text),
                log: (kind, text) => host._out().log(kind, text),
            },
            get signal() {
                return host._out().signal;
            },
            get onDelta() {
                const out = host.out;
                return out === null ? null : (content, reasoning) => out.delta(content, reasoning);
            },
        };
    }

    /** @param {CustomAgent} agent */
    attach(agent) {
        this.agent = agent;
    }

    /** Кнопки по умолчанию — options() агента */
    options() {
        return this.agent === null ? [] : agentOptions(this.agent);
    }

    /** Первое сообщение чата */
    greeting() {
        return typeof this.agent?.greeting === 'function' ? this.agent.greeting() : '';
    }

    /**
     * Ход: ответ на вопрос агента или новое дело. Возвращает кнопки под ответом хода
     * @param {string} text
     * @param {TurnOutput} out
     * @returns {Promise<Action[]>}
     */
    turn(text, out) {
        const agent = this.agent;
        if (agent === null || this.closed) return Promise.reject(new Error('Агент не загружен'));
        if (this.done !== null) return Promise.reject(new Error('Агент ещё работает'));
        this.out = out;
        return new Promise((resolve, reject) => {
            this.done = { resolve, reject };
            const waiting = this.waiting;
            if (waiting !== null) {
                this.waiting = null;
                waiting.resolve(text);
                return;
            }
            this._task(agent, text).then(() => this._finish(null), (err) => this._finish(err ?? new Error('Ошибка агента')));
        });
    }

    /**
     * @param {CustomAgent} agent
     * @param {string} text
     */
    async _task(agent, text) {
        if (typeof agent.message === 'function') return agent.message(text);
        // агент для консоли: «Запустить» — welcome() (вопросы — кнопками), затем run()
        if (text.trim() !== RUN_OPTION && this.welcomed) {
            this._out().say(`Этот агент понимает только «${RUN_OPTION}».`);
            return;
        }
        if (!(await agent.welcome())) {
            this._out().say('Отменено.');
            return;
        }
        this.welcomed = true;
        await agent.run();
    }

    /** @param {unknown} err */
    _finish(err) {
        const done = this.done;
        this.done = null;
        this.out = null;
        if (done === null) return; // чат уже закрыт
        if (err !== null) done.reject(err);
        else done.resolve(this.options());
    }

    /**
     * Вопрос агента: в ответ хода, кнопки — варианты; ход кончается, работа агента ждёт следующего сообщения
     * @param {string} question
     * @param {string[]} choices
     * @returns {Promise<string>}
     */
    _input(question, choices) {
        if (this.closed) return Promise.reject(new Error('Чат закрыт'));
        this._out().say(`**${question}**`);
        const actions = choices.map((c) => ({ label: c, text: c }));
        return new Promise((resolve, reject) => {
            this.waiting = { resolve, reject };
            const done = this.done;
            this.done = null;
            this.out = null;
            done?.resolve(actions);
        });
    }

    _out() {
        if (this.out === null) throw new Error('Агент пишет вне ответа');
        return this.out;
    }

    /** Чат удалён, свойства сменились, выход: прервать ожидание ответа, закрыть сеансы агента */
    async close() {
        this.closed = true;
        const waiting = this.waiting;
        this.waiting = null;
        waiting?.reject(new Error('Чат закрыт'));
        const done = this.done;
        this.done = null;
        done?.reject(new Error('Чат закрыт'));
        await this.agent?.shutdown?.();
    }
}
