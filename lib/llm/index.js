// Слой модели: клиент OpenAI-совместимого API, реестр моделей, ответ, ошибки.
export { Client, consumeChunk, parseSseLine } from './client.js';
export { LlmError } from './errors.js';
export { ModelRegistry } from './model-registry.js';
export { REASONING_LEVELS, checkReasoning, checkReasoningBudget } from './reasoning.js';
export { isLocalAddress, mask, parseProxy, usesProxy } from './proxy.js';
export { Response } from './response.js';
