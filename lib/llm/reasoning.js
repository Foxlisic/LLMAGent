// @ts-check
import { LlmError } from './errors.js';

/**
 * Уровень рассуждений модели (N3): поле запроса reasoning_effort — OpenAI-совместимое, его понимают Strata
 * (none | low | medium | high; без поля — high), OpenAI, vLLM и др. none — не рассуждать, сразу отвечать.
 * reasoning_budget_tokens — потолок токенов на рассуждения (Strata; 0 — без потолка).
 * Задаётся у модели в storage/llm.json, разово — флагом --reasoning=LEVEL, в диалоге — /think LEVEL.
 */
export const REASONING_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];

/**
 * Проверить уровень; null/undefined/'' — не задан (сервер решает сам).
 * @param {unknown} value
 * @param {string} where откуда значение (для сообщения об ошибке)
 * @returns {?string}
 */
export function checkReasoning(value, where) {
    if (value === undefined || value === null || value === '') {
        return null;
    }
    const level = String(value).toLowerCase();
    if (!REASONING_LEVELS.includes(level)) {
        throw new LlmError(`${where}: уровень рассуждений «${value}» неизвестен. Можно: ${REASONING_LEVELS.join(', ')}`);
    }
    return level;
}

/**
 * Проверить бюджет; null/undefined/0 — без потолка.
 * @param {unknown} value
 * @param {string} where
 * @returns {?number}
 */
export function checkReasoningBudget(value, where) {
    if (value === undefined || value === null || value === 0) {
        return null;
    }
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        throw new LlmError(`${where}: reasoning_budget_tokens — целое число ≥ 0, а не ${JSON.stringify(value)}`);
    }
    return value;
}
