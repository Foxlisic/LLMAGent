// @ts-check
// Свойства проекта, папки и чата (окно). Одинаковый набор на всех уровнях:
//   prompt          — главный системный промпт (ChatAgent);
//   prompts         — остальные части системного промпта и промпт сжатия диалога (lib/agent/prompts.js), ключ → текст;
//   tools_off       — выключенные инструменты (по умолчанию включены все из storage/tool.json);
//   model           — модель из storage/llm.json;
//   vision_model    — кто распознаёт присланные картинки: модель из llm.json с vision: true; null — модель чата;
//   reasoning       — уровень рассуждений (reasoning_effort); null — как у модели в llm.json;
//   docker_profile  — профиль песочницы из storage/docker.json по умолчанию;
//   root            — рабочий каталог (корень проекта для инструментов и памяти).
// В БД хранятся только отличия от настроек по умолчанию (config.json, llm.json, docker.json): поменяли настройки
// по умолчанию — меняется всё, где свойство не задано своё. Наследование — при создании: папка получает копию
// свойств проекта, чат — папки (или проекта); потом изменения родителя на детей не влияют (см. ChatService).
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../../config.js';
import { DEFAULT_PROMPT } from '../../lib/agent/chat-agent.js';
import { DEFAULT_PROMPTS, PROMPT_PARTS, loadPrompts } from '../../lib/agent/prompts.js';
import { BASE_SLUG } from '../../lib/app/profiles.js';
import { ModelRegistry } from '../../lib/llm/index.js';
import { REASONING_LEVELS } from '../../lib/llm/reasoning.js';
import { ToolRegistry } from '../../lib/tools/registry.js';

/**
 * @typedef {import('../../lib/app/profiles.js').Profiles} Profiles
 * @typedef {{profile: string, prompt: string, prompts: Record<string, string>, tools_off: string[], model: string,
 *   vision_model: ?string, reasoning: ?string, docker_profile: ?string,
 *   root: string}} Values
 * @typedef {{name: string, description: string}} Option
 * @typedef {Option & {reasoning: ?string, vision: boolean}} ModelOption
 *   reasoning — reasoning_effort модели в llm.json; vision — понимает картинки (vision: true в llm.json)
 * @typedef {{name: string, label: string, description: string}} ToolOption
 * @typedef {{key: string, title: string, where: string}} PromptOption
 * @typedef {{models: ModelOption[], reasoning: string[], profiles: Option[], tools: ToolOption[],
 *   prompts: PromptOption[]}} Options
 */

export const FIELDS = /** @type {const} */ (['profile', 'prompt', 'prompts', 'tools_off', 'model', 'vision_model', 'reasoning', 'docker_profile', 'root']);

export class SettingsCatalog {
    /**
     * @param {{load?: () => Record<string, any>, root?: ?string, profiles?: ?Profiles}} [opts]
     *   load — настройки (loadConfig); root — рабочий каталог по умолчанию (LOCAI_TOOLS_ROOT при запуске окна);
     *   profiles — профили (Персонализация): значения по умолчанию и варианты — из профиля свойств
     */
    constructor({ load = loadConfig, root = null, profiles = null } = {}) {
        this._load = load;
        this._root = root;
        this.profiles = profiles;
    }

    /**
     * Профиль свойств: свой (есть такой) или базовый
     * @param {unknown} slug
     */
    profileOf(slug) {
        return typeof slug === 'string' && slug !== BASE_SLUG && this.profiles?.has(slug) ? slug : BASE_SLUG;
    }

    /**
     * Настройки агента для профиля (базовый — load(); свой — его собранные файлы поверх)
     * @param {unknown} slug
     */
    config(slug) {
        const p = this.profileOf(slug);
        return p === BASE_SLUG || this.profiles === null ? this._load() : this.profiles.config(p, this._load());
    }

    /**
     * Настройки по умолчанию и из чего выбирать — из профиля (файлы читаются заново: их правят руками)
     * @param {unknown} [slug] профиль; нет или не найден — базовый
     * @returns {{defaults: Values, options: Options}}
     */
    info(slug = null) {
        const config = this.config(slug);
        const raw = readJson(config.config_file) ?? {};
        const basePrompts = config.prompts_file ? loadPrompts(config.prompts_file) : { prompt: DEFAULT_PROMPT, parts: { ...DEFAULT_PROMPTS } };
        const registry = new ModelRegistry(config.llm_file, config.config_file);
        const models = Object.entries(registry.all()).map(([name, m]) => ({
            name, description: String(m.description ?? ''),
            reasoning: typeof m.reasoning_effort === 'string' ? m.reasoning_effort : null,
            vision: /** @type {Record<string, any>} */ (m).vision === true,
        }));

        const docker = readJson(config.docker_file);
        const profiles = docker?.profiles && typeof docker.profiles === 'object'
            ? Object.entries(docker.profiles).map(([name, p]) => ({ name, description: String(p?.description ?? '') }))
            : [];
        const defaultProfile = profiles.length === 0
            ? null
            : (typeof docker?.default_profile === 'string' ? docker.default_profile : profiles[0].name);

        const tools = new ToolRegistry(config.tools_file, config.allowed_commands).all()
            .filter(ToolRegistry.isEnabled)
            .map((t) => ({ name: t.name, label: String(t.label ?? t.name), description: String(t.description ?? '') }));

        return {
            defaults: {
                profile: this.profileOf(slug),
                prompt: basePrompts.prompt,
                prompts: { ...basePrompts.parts },
                tools_off: [],
                model: registry.selected(),
                vision_model: typeof raw.vision_model === 'string' && raw.vision_model !== '' ? raw.vision_model : null,
                reasoning: typeof raw.reasoning === 'string' && raw.reasoning !== '' ? raw.reasoning : null,
                docker_profile: defaultProfile,
                root: this._root ?? config.tools_root ?? process.cwd(),
            },
            options: {
                models, reasoning: [...REASONING_LEVELS], profiles, tools,
                prompts: PROMPT_PARTS.map(({ key, title, where }) => ({ key, title, where })),
            },
        };
    }

    /**
     * Действующие значения: свои поверх настроек по умолчанию
     * @param {Record<string, any>} stored
     * @returns {Values}
     */
    effective(stored) {
        const { defaults } = this.info(stored?.profile);
        /** @type {Record<string, any>} */
        const out = { ...defaults };
        for (const f of FIELDS) {
            if (stored && Object.hasOwn(stored, f)) out[f] = stored[f];
        }
        out.profile = defaults.profile; // профиль удалён — базовый
        // части промпта: свои поверх встроенных (неизвестные ключи — отбрасываются)
        out.prompts = { ...defaults.prompts };
        for (const [k, text] of Object.entries(stored?.prompts ?? {})) {
            if (Object.hasOwn(defaults.prompts, k) && typeof text === 'string') out.prompts[k] = text;
        }
        return /** @type {Values} */ (out);
    }

    /**
     * Проверить значения из окна и оставить только отличия от настроек по умолчанию
     * @param {Record<string, any>} values
     * @returns {Record<string, any>}
     */
    clean(values) {
        const profile = this.profileOf(values.profile);
        const { defaults, options } = this.info(profile);
        /** @type {Record<string, any>} */
        const out = profile === BASE_SLUG ? {} : { profile };

        const prompt = typeof values.prompt === 'string' ? values.prompt.replace(/\r\n/g, '\n').trim() : '';
        if (prompt !== '' && prompt !== defaults.prompt) out.prompt = prompt;

        /** @type {Record<string, string>} */
        const parts = {};
        const given = values.prompts && typeof values.prompts === 'object' ? values.prompts : {};
        for (const [k, raw] of Object.entries(given)) {
            if (!Object.hasOwn(defaults.prompts, k)) throw new Error(`Нет части промпта «${k}»`);
            const text = typeof raw === 'string' ? raw.replace(/\r\n/g, '\n').trim() : '';
            if (text !== '' && text !== defaults.prompts[k]) parts[k] = text;
        }
        if (Object.keys(parts).length > 0) out.prompts = parts;

        if (!Array.isArray(values.tools_off)) throw new Error('Инструменты: ожидается список');
        const known = new Set(options.tools.map((t) => t.name));
        const off = [...new Set(values.tools_off.map(String))];
        const unknown = off.filter((n) => !known.has(n));
        if (unknown.length > 0) throw new Error(`Нет инструментов: ${unknown.join(', ')}`);
        if (off.length > 0) out.tools_off = off.sort();

        const model = String(values.model ?? '');
        if (!options.models.some((m) => m.name === model)) throw new Error(`Нет модели «${model}» в llm.json`);
        if (model !== defaults.model) out.model = model;

        const vision = values.vision_model === null || values.vision_model === undefined ? '' : String(values.vision_model);
        if (vision !== '') {
            const m = options.models.find((x) => x.name === vision);
            if (!m) throw new Error(`Нет модели «${vision}» в llm.json`);
            if (!m.vision) throw new Error(`Модель «${vision}» не понимает картинки (нет vision: true в llm.json)`);
            out.vision_model = vision;
        }

        const reasoning = values.reasoning === null || values.reasoning === undefined ? '' : String(values.reasoning);
        if (reasoning !== '') {
            if (!options.reasoning.includes(reasoning)) {
                throw new Error(`Уровень рассуждений «${reasoning}» неизвестен. Можно: ${options.reasoning.join(', ')}`);
            }
            out.reasoning = reasoning;
        }

        if (options.profiles.length > 0) {
            const profile = String(values.docker_profile ?? '');
            if (!options.profiles.some((p) => p.name === profile)) throw new Error(`Нет профиля «${profile}» в docker.json`);
            if (profile !== defaults.docker_profile) out.docker_profile = profile;
        }

        const root = typeof values.root === 'string' ? values.root.trim() : '';
        if (root !== '' && root !== defaults.root) {
            if (!path.isAbsolute(root)) throw new Error('Рабочий каталог: нужен полный путь (от /)');
            let isDir = false;
            try {
                isDir = fs.statSync(root).isDirectory();
            } catch {
                isDir = false;
            }
            if (!isDir) throw new Error(`Рабочий каталог не найден: ${root}`);
            out.root = root;
        }
        return out;
    }
}

/** @param {string} file */
function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return null;
    }
}
