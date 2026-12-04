/**
 * Ошибка вызова инструмента: её текст уходит модели, а не пользователю.
 */
export class ToolFailure extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'ToolFailure';
    }
}
