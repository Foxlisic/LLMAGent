/**
 * Ошибка песочницы: текст показывается пользователю или (из инструментов) модели.
 */
export class SandboxError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'SandboxError';
    }
}
