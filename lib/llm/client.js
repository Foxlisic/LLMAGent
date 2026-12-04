// @ts-check
import http from 'node:http';
import https from 'node:https';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { LlmError } from './errors.js';
import { parseProxy, usesProxy } from './proxy.js';
import { Response } from './response.js';

/**
 * @typedef {import('./response.js').ToolCall} ToolCall
 * @typedef {(content: string, reasoning: string) => (boolean|void)} OnDelta
 *   кусок ответа; вернёт false — генерация прерывается (finishReason = 'stopped')
 * @typedef {{signal?: AbortSignal}} Control
 *   signal — отмена запроса (кнопка «Стоп» в GUI, Ctrl+C в консоли)
 * @typedef {object} ClientConfig
 * @property {string} [base_url]        адрес сервера без /v1
 * @property {?string} [model]          имя модели; null — первая из /v1/models
 * @property {?string} [api_key]
 * @property {number} [connect_timeout] секунд на соединение
 * @property {number} [timeout]         секунд на весь запрос
 * @property {?number} [temperature]
 * @property {?number} [max_tokens]
 * @property {?string} [reasoning_effort]        уровень рассуждений (reasoning.js); null — решает сервер
 * @property {?number} [reasoning_budget_tokens] потолок токенов на рассуждения; null/0 — без потолка
 * @property {Record<string, any>} [options]  поля запроса по умолчанию
 * @property {boolean} [stream]         false — сервер без потоковой выдачи
 * @property {Record<string, string>} [headers]
 * @property {?string} [proxy]          socks5://[user:pass@]host:port
 */

/**
 * Клиент OpenAI-совместимого API (/v1/models, /v1/chat/completions): Strata, Ollama, vLLM,
 * llama.cpp, OpenAI, OpenRouter. Без состояния диалога — им управляет агент.
 */
export class Client {
    /** @param {ClientConfig} config */
    constructor(config = {}) {
        this.baseUrl = String(config.base_url ?? 'http://127.0.0.1:8081').replace(/\/+$/, '');
        /** @type {?string} */
        this._model = config.model || null;
        /** @type {?string} */
        this.apiKey = config.api_key || null;
        this.connectTimeout = Number(config.connect_timeout ?? 5);
        this.timeout = Number(config.timeout ?? 600);
        /** @type {Record<string, any>} параметры генерации по умолчанию */
        this.defaults = {
            temperature: config.temperature ?? null,
            max_tokens: config.max_tokens ?? null,
            reasoning_effort: config.reasoning_effort ?? null,
            reasoning_budget_tokens: config.reasoning_budget_tokens || null,
            ...(config.options ?? {}),
        };
        this.streaming = config.stream ?? true;
        /** @type {Record<string, string>} */
        this.headers = config.headers ?? {};
        this.proxy = parseProxy(config.proxy ?? null);
        /** @type {?import('node:http').Agent} */
        this._agent = usesProxy(this.proxy, this.baseUrl) && this.proxy
            ? new SocksProxyAgent(this.proxy.url, { timeout: this.connectTimeout * 1000 })
            : null;
    }

    /** Уровень рассуждений, который уходит в запросах (null — решает сервер) */
    reasoning() {
        return this.defaults.reasoning_effort ?? null;
    }

    /**
     * Сменить уровень рассуждений для следующих запросов (/think в диалоге). Системный промпт и история не
     * меняются — начало контекста по-прежнему переиспользуется сервером.
     * @param {?string} level уже проверенный checkReasoning(); null — решает сервер
     */
    setReasoning(level) {
        this.defaults.reasoning_effort = level;
    }

    /** Прокси для показа (пароль скрыт) или null */
    proxyShown() {
        return this.proxy?.shown ?? null;
    }

    /** @returns {Promise<string[]>} id моделей, которые отдаёт сервер */
    async models() {
        const data = await this._json('GET', '/v1/models');
        return (Array.isArray(data.data) ? data.data : []).map((m) => m?.id).filter(Boolean);
    }

    /** Модель из настроек или первая из /v1/models */
    async model() {
        if (this._model === null) {
            const first = (await this.models())[0];
            if (!first) {
                throw new LlmError('Сервер не вернул ни одной модели');
            }
            this._model = first;
        }
        return this._model;
    }

    /**
     * Обычный запрос: ждём ответ целиком.
     * @param {object[]} messages
     * @param {Record<string, any>} [options] любые поля запроса (temperature, max_tokens, tools, ...)
     * @param {Control} [control]
     */
    async chat(messages, options = {}, control = {}) {
        const started = performance.now();
        const data = await this._json('POST', '/v1/chat/completions', await this._payload(messages, options, false), control);
        return Response.fromCompletion(data, (performance.now() - started) / 1000);
    }

    /**
     * Потоковый запрос: onDelta(content, reasoning) на каждый кусок текста.
     * Отмена через onDelta → false или control.signal даёт ответ с finishReason 'stopped'.
     * @param {object[]} messages
     * @param {OnDelta} onDelta
     * @param {Record<string, any>} [options]
     * @param {Control} [control]
     */
    async stream(messages, onDelta, options = {}, control = {}) {
        if (!this.streaming) {
            // Сервер без потоковой выдачи: тот же интерфейс, ответ приходит одним куском
            const response = await this.chat(messages, options, control);
            if (response.content !== '' || response.reasoning !== '') {
                onDelta(response.content, response.reasoning);
            }
            return response;
        }

        const started = performance.now();
        const state = newStreamState();
        const body = await this._payload(messages, options, true);
        let buffer = '';

        const { status, errorBody, aborted } = await this._send('POST', '/v1/chat/completions', body, control, (chunk, stop) => {
            buffer += chunk;
            // Server-Sent Events: строки "data: {...}", конец потока — "data: [DONE]"
            let nl;
            while ((nl = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, nl).replace(/\r$/, '');
                buffer = buffer.slice(nl + 1);
                const payload = parseSseLine(line);
                if (payload === null) {
                    continue;
                }
                consumeChunk(payload, state, onDelta);
                if (state.error !== null || state.stopped) {
                    stop();
                    return;
                }
            }
        });

        if (state.error !== null) {
            throw new LlmError('Ошибка в потоке: ' + state.error);
        }
        if (status >= 400) {
            throw new LlmError(`HTTP ${status}: ${errorBody.trim().slice(0, 500)}`);
        }
        return new Response({
            content: state.content,
            reasoning: state.reasoning,
            finishReason: state.stopped || aborted ? 'stopped' : state.finish,
            toolCalls: state.tools.filter(Boolean),
            usage: state.usage,
            seconds: (performance.now() - started) / 1000,
        });
    }

    /**
     * @param {object[]} messages
     * @param {Record<string, any>} options
     * @param {boolean} stream
     */
    async _payload(messages, options, stream) {
        const payload = { model: await this.model(), messages, ...this.defaults, ...options, stream };
        return Object.fromEntries(Object.entries(payload).filter(([, v]) => v !== null && v !== undefined));
    }

    /**
     * Обычный JSON-запрос, возвращает разобранный ответ.
     * @param {string} method
     * @param {string} path
     * @param {?object} [body]
     * @param {Control} [control]
     */
    async _json(method, path, body = null, control = {}) {
        let raw = '';
        const { status, errorBody, aborted } = await this._send(method, path, body, control, (chunk) => {
            raw += chunk;
        });
        if (aborted) {
            throw new LlmError(`${method} ${path}: запрос прерван`);
        }
        if (status >= 400) {
            throw new LlmError(`HTTP ${status} ${method} ${path}: ${errorBody.trim().slice(0, 500)}`);
        }
        let data;
        try {
            data = JSON.parse(raw);
        } catch {
            data = null;
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw new LlmError(`${method} ${path}: ответ не JSON`);
        }
        if (data.error) {
            throw new LlmError(`${method} ${path}: ${data.error.message ?? JSON.stringify(data.error)}`);
        }
        return data;
    }

    /**
     * Один HTTP-запрос. Тело ответа при статусе < 400 отдаётся в onChunk по мере прихода;
     * при ошибке HTTP — копится в errorBody. stop() из onChunk прерывает передачу без ошибки.
     * @param {string} method
     * @param {string} path
     * @param {?object} body
     * @param {Control} control
     * @param {(chunk: string, stop: () => void) => void} onChunk
     * @returns {Promise<{status: number, errorBody: string, aborted: boolean}>}
     */
    _send(method, path, body, control, onChunk) {
        const url = new URL(this.baseUrl + path);
        const lib = url.protocol === 'https:' ? https : http;
        /** @type {Record<string, string|number>} */
        const headers = { Accept: 'application/json', ...this.headers };
        if (this.apiKey !== null) {
            headers.Authorization = 'Bearer ' + this.apiKey;
        }
        const data = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');
        if (data !== null) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = data.length;
        }

        return new Promise((resolve, reject) => {
            let settled = false;
            let status = 0;
            let errorBody = '';
            let stopped = false;
            /** @type {NodeJS.Timeout|undefined} */
            let connectTimer;

            const finish = (/** @type {?Error} */ err, aborted = false) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(totalTimer);
                clearTimeout(connectTimer);
                control.signal?.removeEventListener('abort', onAbort);
                if (err) {
                    reject(err instanceof LlmError ? err : new LlmError(this._describe(err)));
                } else {
                    resolve({ status, errorBody, aborted });
                }
            };
            const stop = () => {
                stopped = true;
                req.destroy();
                finish(null);
            };
            const onAbort = () => {
                req.destroy();
                finish(null, true);
            };

            const req = lib.request(url, { method, headers, agent: this._agent ?? undefined });
            const totalTimer = setTimeout(() => {
                req.destroy(Object.assign(new Error(`${this.timeout} с`), { code: 'LOCAI_TIMEOUT' }));
            }, this.timeout * 1000);

            req.on('socket', (socket) => {
                if (socket.connecting) {
                    connectTimer = setTimeout(() => {
                        req.destroy(Object.assign(new Error(`соединение дольше ${this.connectTimeout} с`), { code: 'LOCAI_TIMEOUT' }));
                    }, this.connectTimeout * 1000);
                    socket.once('connect', () => clearTimeout(connectTimer));
                }
            });
            req.on('response', (res) => {
                clearTimeout(connectTimer);
                status = res.statusCode ?? 0;
                res.setEncoding('utf8'); // склейка многобайтовых символов на границах кусков
                res.on('data', (/** @type {string} */ chunk) => {
                    if (stopped || settled) {
                        return;
                    }
                    if (status >= 400) {
                        errorBody += chunk;
                    } else {
                        onChunk(chunk, stop);
                    }
                });
                res.on('end', () => finish(null));
                res.on('error', (err) => (stopped ? finish(null) : finish(err)));
            });
            req.on('error', (err) => (stopped ? finish(null) : finish(err)));

            if (control.signal?.aborted) {
                onAbort();
                return;
            }
            control.signal?.addEventListener('abort', onAbort, { once: true });
            req.end(data ?? undefined);
        });
    }

    /** @param {any} err */
    _describe(err) {
        const via = this.proxy === null ? '' : `, прокси ${this.proxy.shown}`;
        const code = String(err?.code ?? '');
        if (code === 'ECONNREFUSED') {
            return `Сервер модели недоступен (${this.baseUrl}${via}). Он запущен?`;
        }
        if (code === 'LOCAI_TIMEOUT' || code === 'ETIMEDOUT') {
            return `Таймаут запроса к ${this.baseUrl} (${err.message})`;
        }
        return `Ошибка соединения с ${this.baseUrl}${via}: ${err?.message ?? err}${code ? ` (${code})` : ''}`;
    }
}

function newStreamState() {
    return {
        content: '',
        reasoning: '',
        /** @type {?string} */
        finish: null,
        /** @type {ToolCall[]} */
        tools: [],
        usage: {},
        /** @type {?string} ошибка, пришедшая внутри потока */
        error: null,
        /** прервано из onDelta */
        stopped: false,
    };
}

/**
 * Строка SSE → объект данных или null (пустые строки, комментарии, event:, [DONE], не JSON).
 * @param {string} line
 */
export function parseSseLine(line) {
    if (!line.startsWith('data:')) {
        return null;
    }
    const payload = line.slice(5).trim();
    if (payload === '' || payload === '[DONE]') {
        return null;
    }
    try {
        const data = JSON.parse(payload);
        return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
    } catch {
        return null;
    }
}

/**
 * Один кусок потока: текст, размышления, вызовы инструментов (склейка по index), причина остановки.
 * @param {any} data
 * @param {ReturnType<typeof newStreamState>} state
 * @param {OnDelta} onDelta
 */
export function consumeChunk(data, state, onDelta) {
    if (data.error !== undefined && data.error !== null) {
        state.error = typeof data.error === 'object'
            ? String(data.error.message ?? JSON.stringify(data.error))
            : String(data.error);
        return;
    }
    if (data.usage && typeof data.usage === 'object') {
        state.usage = data.usage;
    }
    const choice = data.choices?.[0];
    if (!choice || typeof choice !== 'object') {
        return;
    }
    const delta = choice.delta ?? {};

    const content = String(delta.content ?? '');
    const reasoning = String(delta.reasoning_content ?? delta.reasoning ?? '');
    if (content !== '' || reasoning !== '') {
        state.content += content;
        state.reasoning += reasoning;
        if (onDelta(content, reasoning) === false) {
            state.stopped = true;
        }
    }

    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        const i = Number.isInteger(call.index) ? call.index : state.tools.length;
        state.tools[i] ??= { id: null, type: 'function', function: { name: '', arguments: '' } };
        if (call.id !== undefined && call.id !== null) {
            state.tools[i].id = call.id;
        }
        state.tools[i].function.name += call.function?.name ?? '';
        state.tools[i].function.arguments += call.function?.arguments ?? '';
    }

    if (choice.finish_reason) {
        state.finish = choice.finish_reason;
    }
}

export { newStreamState };
