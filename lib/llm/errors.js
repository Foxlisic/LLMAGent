/**
 * Ошибка обращения к модели: текст показывается пользователю как есть.
 */
export class LlmError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'LlmError';
    }
}
