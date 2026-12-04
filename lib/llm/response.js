// @ts-check
import { LlmError } from './errors.js';

/**
 * @typedef {{id: ?string, type: string, function: {name: string, arguments: string}}} ToolCall
 * @typedef {{prompt_tokens?: number, completion_tokens?: number, total_tokens?: number}} Usage
 */

/**
 * Итог одного запроса к /v1/chat/completions (обычного или потокового).
 */
export class Response {
    /**
     * @param {object} p
     * @param {string} [p.content]
     * @param {string} [p.reasoning] - размышления thinking-моделей
     * @param {?string} [p.finishReason]
     * @param {ToolCall[]} [p.toolCalls]
     * @param {Usage} [p.usage]
     * @param {number} [p.seconds]
     */
    constructor({ content = '', reasoning = '', finishReason = null, toolCalls = [], usage = {}, seconds = 0 } = {}) {
        this.content = content;
        this.reasoning = reasoning;
        this.finishReason = finishReason;
        this.toolCalls = toolCalls;
        this.usage = usage;
        this.seconds = seconds;
        Object.freeze(this);
    }

    /**
     * Разбор обычного (не потокового) ответа сервера.
     * @param {any} data
     * @param {number} [seconds]
     */
    static fromCompletion(data, seconds = 0) {
        const choice = data?.choices?.[0];
        if (!choice || typeof choice !== 'object') {
            throw new LlmError('В ответе сервера нет choices');
        }
        const message = choice.message ?? {};
        return new Response({
            content: String(message.content ?? ''),
            // reasoning_content — «размышления» thinking-моделей (llama.cpp, vLLM)
            reasoning: String(message.reasoning_content ?? message.reasoning ?? ''),
            finishReason: choice.finish_reason ?? null,
            toolCalls: Array.isArray(message.tool_calls) ? message.tool_calls : [],
            usage: data.usage && typeof data.usage === 'object' ? data.usage : {},
            seconds,
        });
    }

    hasToolCalls() {
        return this.toolCalls.length > 0;
    }

    /**
     * Сообщение ассистента для истории диалога.
     * Размышления в историю не кладём: они не нужны модели и занимают контекст.
     * @returns {{role: 'assistant', content: string, tool_calls?: ToolCall[]}}
     */
    toMessage() {
        /** @type {{role: 'assistant', content: string, tool_calls?: ToolCall[]}} */
        const message = { role: 'assistant', content: this.content };
        if (this.hasToolCalls()) {
            message.tool_calls = [...this.toolCalls];
        }
        return message;
    }
}
