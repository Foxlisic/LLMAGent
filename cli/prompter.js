// @ts-check
import readline from 'node:readline';

/**
 * Построчный ввод для вопросов в консоли (tools add/edit): работает и с терминалом, и с вводом из pipe.
 * Конец ввода → InputClosed (команда сообщает «отменено» и выходит с кодом 1).
 */
export class InputClosed extends Error {
    constructor() {
        super('Ввод закончился — отменено');
        this.name = 'InputClosed';
    }
}

export class Prompter {
    /**
     * @param {NodeJS.ReadableStream} input
     * @param {NodeJS.WritableStream} output
     */
    constructor(input = process.stdin, output = process.stdout) {
        this.output = output;
        this._rl = readline.createInterface({ input, terminal: false });
        this._lines = this._rl[Symbol.asyncIterator]();
    }

    close() {
        this._rl.close();
    }

    /**
     * Вопрос с ответом по умолчанию: Enter — default (если он не пустой или allowEmpty).
     * @param {string} question
     * @param {?string} [def]
     * @param {boolean} [allowEmpty]
     */
    async ask(question, def = null, allowEmpty = false) {
        for (;;) {
            this.output.write(question + (def !== null && def !== '' ? ` [${def}]` : '') + ': ');
            const next = await this._lines.next();
            if (next.done) {
                this.output.write('\n');
                throw new InputClosed();
            }
            const line = String(next.value).trim();
            if (line !== '') {
                return line;
            }
            if (def !== null && (def !== '' || allowEmpty)) {
                return def;
            }
        }
    }

    /**
     * Да/нет: y, yes, д, да.
     * @param {string} question
     * @param {boolean} def
     */
    async yes(question, def) {
        const answer = (await this.ask(question + (def ? ' (Y/n)' : ' (y/N)'), def ? 'y' : 'n')).toLowerCase();
        return ['y', 'yes', 'д', 'да'].includes(answer);
    }
}
