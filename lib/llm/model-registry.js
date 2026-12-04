// @ts-check
import fs from 'node:fs';
import { LlmError } from './errors.js';
import { checkReasoning, checkReasoningBudget } from './reasoning.js';

/**
 * Модели из storage/llm.json и выбранная в storage/config.json.
 *
 * Модель в llm.json (все поля, кроме base_url, необязательные):
 *   description     — для списка
 *   api             — протокол; пока только "openai" (OpenAI-совместимый /v1/chat/completions)
 *   base_url        — адрес без /v1
 *   model           — имя модели на сервере; null — первая из /v1/models
 *   api_key_env     — имя переменной окружения с ключом (рекомендуется)
 *   api_key         — ключ прямо в файле (не коммитьте такой файл)
 *   stream          — false для серверов без потоковой выдачи (по умолчанию true)
 *   options         — поля запроса по умолчанию: temperature, max_tokens / max_completion_tokens, ...
 *   headers         — дополнительные HTTP-заголовки {имя: значение}
 *   proxy           — SOCKS5-прокси socks5://[user:pass@]host:port
 *   context_tokens  — окно модели (для учёта контекста агентом)
 *   reasoning_effort        — уровень рассуждений: none | minimal | low | medium | high | xhigh (см. reasoning.js);
 *                             нет поля — решает сервер (у Strata — high)
 *   reasoning_budget_tokens — потолок токенов на рассуждения (Strata); 0 или нет поля — без потолка
 *   timeout, connect_timeout — секунд
 *
 * @typedef {Record<string, any>} ModelDef
 */
export class ModelRegistry {
    /**
     * @param {string} llmFile
     * @param {string} configFile
     * @param {Record<string, string|undefined>} [env] переменные окружения (для тестов — свои)
     */
    constructor(llmFile, configFile, env = process.env) {
        this.llmFile = llmFile;
        this.configFile = configFile;
        this.env = env;

        let data = null;
        try {
            data = JSON.parse(fs.readFileSync(llmFile, 'utf8'));
        } catch {
            data = null;
        }
        const models = data?.models;
        if (!models || typeof models !== 'object' || Array.isArray(models) || Object.keys(models).length === 0) {
            throw new LlmError(`${llmFile}: ожидается JSON вида {"models": {"имя": {...}}}`);
        }
        for (const [name, m] of Object.entries(models)) {
            if (!m || typeof m !== 'object' || !m.base_url) {
                throw new LlmError(`${llmFile}: у модели «${name}» нет base_url`);
            }
            if ((m.api ?? 'openai') !== 'openai') {
                throw new LlmError(`${llmFile}: модель «${name}»: протокол «${m.api}» не поддерживается (есть: openai)`);
            }
            if (m.proxy !== undefined && m.proxy !== null && typeof m.proxy !== 'string') {
                throw new LlmError(`${llmFile}: модель «${name}»: proxy — строка socks5://[user:pass@]host:port`);
            }
        }
        /** @type {Record<string, ModelDef>} */
        this.models = models;
    }

    /** @returns {Record<string, ModelDef>} */
    all() {
        return this.models;
    }

    /** Имя модели из config.json (или первая в llm.json) */
    selected() {
        const name = this._readConfig().model;
        return typeof name === 'string' && Object.hasOwn(this.models, name) ? name : Object.keys(this.models)[0];
    }

    /**
     * Выбрать модель по умолчанию (запись в config.json, остальные поля сохраняются).
     * @param {string} name
     */
    select(name) {
        this.get(name);
        const config = this._readConfig();
        config.model = name;
        // Атомарно: прерванная запись не оставит битый config.json
        const tmp = this.configFile + '.tmp';
        try {
            fs.writeFileSync(tmp, JSON.stringify(config, null, 4) + '\n');
            fs.renameSync(tmp, this.configFile);
        } catch {
            fs.rmSync(tmp, { force: true });
            throw new LlmError(`Не удалось записать ${this.configFile}`);
        }
    }

    /** @param {string} name */
    get(name) {
        if (!Object.hasOwn(this.models, name)) {
            throw new LlmError(`Нет модели «${name}» в llm.json. Есть: ${Object.keys(this.models).join(', ')}`);
        }
        return this.models[name];
    }

    /**
     * Ключ модели: из переменной окружения или из файла; null — ключ не нужен или не задан.
     * @param {ModelDef} model
     * @param {Record<string, string|undefined>} [env]
     */
    static apiKey(model, env = process.env) {
        if (model.api_key_env) {
            const key = env[model.api_key_env];
            return key !== undefined && key !== '' ? key : null;
        }
        return model.api_key || null;
    }

    /**
     * Настройки клиента для модели name (null — выбранная), поверх общих из config.js.
     * Переменные LOCAI_BASE_URL / LOCAI_MODEL / LOCAI_API_KEY важнее всего;
     * прокси: LOCAI_PROXY > proxy модели > proxy в config.js.
     * @param {Record<string, any>} config
     * @param {?string} [name]
     * @returns {Record<string, any>}
     */
    apply(config, name = null) {
        name ??= this.selected();
        const m = this.get(name);
        const env = this.env;

        if (m.api_key_env && ModelRegistry.apiKey(m, env) === null && env.LOCAI_API_KEY === undefined) {
            throw new LlmError(`Для модели «${name}» нужен ключ: задайте переменную окружения ${m.api_key_env}`);
        }

        /** @type {Record<string, any>} */
        const out = {
            ...config,
            llm: name,
            base_url: m.base_url,
            model: m.model ?? null,
            api_key: ModelRegistry.apiKey(m, env),
            stream: m.stream ?? true,
            options: m.options ?? {},
            headers: m.headers ?? {},
            proxy: env.LOCAI_PROXY ? env.LOCAI_PROXY : (m.proxy ?? config.proxy ?? null),
        };
        const reasoning = checkReasoning(m.reasoning_effort, `${this.llmFile}: модель «${name}»`);
        if (reasoning !== null) {
            out.reasoning_effort = reasoning;
        }
        const budget = checkReasoningBudget(m.reasoning_budget_tokens, `${this.llmFile}: модель «${name}»`);
        if (budget !== null) {
            out.reasoning_budget_tokens = budget;
        }
        for (const key of ['context_tokens', 'timeout', 'connect_timeout']) {
            if (m[key] !== undefined && m[key] !== null) {
                out[key] = m[key];
            }
        }
        for (const [key, envName] of [['base_url', 'LOCAI_BASE_URL'], ['model', 'LOCAI_MODEL'], ['api_key', 'LOCAI_API_KEY']]) {
            const value = env[envName];
            if (value !== undefined && value !== '') {
                out[key] = value;
            }
        }
        return out;
    }

    /** @returns {Record<string, any>} */
    _readConfig() {
        if (!fs.existsSync(this.configFile)) {
            return {};
        }
        let config;
        try {
            config = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
        } catch {
            config = null;
        }
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
            throw new LlmError(`${this.configFile}: неверный JSON`);
        }
        return config;
    }
}
