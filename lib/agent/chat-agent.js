// @ts-check
import { BaseAgent } from './base-agent.js';

/** Базовый промпт по умолчанию — тот же, что в PHP (системный промпт должен совпадать байт в байт) */
export const DEFAULT_PROMPT = 'Ты полезный ассистент. Отвечай на русском, по делу.';

/**
 * Простейший агент: обычный диалог с заданным системным промптом.
 * Пример того, как наследовать BaseAgent.
 */
export class ChatAgent extends BaseAgent {
    /**
     * @param {import('../llm/client.js').Client} client
     * @param {string} [prompt]
     * @param {Record<string, any>} [options]
     */
    constructor(client, prompt = DEFAULT_PROMPT, options = {}) {
        super(client, options);
        this.prompt = prompt;
    }

    systemPrompt() {
        return this.prompt;
    }
}
