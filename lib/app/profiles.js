// @ts-check
// Профили — полные заготовки настроек: модель, распознавание картинок, рассуждения, профиль песочницы, части
// системного промпта, инструменты. Базовый профиль — сами файлы storage/ (config.json, llm.json, docker.json,
// tool.json, prompts.json — поверх встроенных промптов); в окне он только для чтения. Свой профиль — папка storage/profiles/<slug>/ с файлами
// тех же имён (и prompts.json), в которых записаны только отличия от базового:
//   config.json, llm.json, docker.json, prompts.json — JSON Merge Patch (RFC 7386): объекты сливаются, null удаляет
//     ключ, массивы и прочее заменяются целиком;
//   tool.json — {"tools": {"имя": отличия | полный новый инструмент | null — удалить}}.
// Поменяли базовые файлы — профили получают изменения везде, где своё не записано.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, resolveSettings } from '../../config.js';
import { DEFAULT_PROMPTS, loadPrompts } from '../agent/prompts.js';
import { ModelRegistry } from '../llm/index.js';
import { REASONING_LEVELS } from '../llm/reasoning.js';
import { ToolRegistry } from '../tools/registry.js';

export const BASE_SLUG = 'base';
export const BASE_TITLE = 'Базовый (storage/*.json)';
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const FILES = /** @type {const} */ (['config', 'llm', 'docker', 'prompts']);

/**
 * @typedef {{prompt: string, parts: Record<string, string>}} Prompts
 * @typedef {{config: Record<string, any>, llm: Record<string, any>, docker: Record<string, any>,
 *   tools: Record<string, any>[], prompts: Prompts}} ProfileData  профиль целиком (база + отличия)
 */

/**
 * JSON Merge Patch: применить отличия
 * @param {any} base
 * @param {any} patch
 * @returns {any}
 */
export function mergePatch(base, patch) {
    if (!isObject(patch)) return clone(patch);
    /** @type {Record<string, any>} */
    const out = isObject(base) ? clone(base) : {};
    for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete out[k];
        else out[k] = mergePatch(out[k], v);
    }
    return out;
}

/**
 * JSON Merge Patch: отличия target от base (undefined — отличий нет)
 * @param {any} base
 * @param {any} target
 * @returns {any}
 */
export function diffPatch(base, target) {
    if (isObject(base) && isObject(target)) {
        /** @type {Record<string, any>} */
        const out = {};
        for (const k of Object.keys(base)) {
            if (!Object.hasOwn(target, k)) out[k] = null;
        }
        for (const [k, v] of Object.entries(target)) {
            const d = Object.hasOwn(base, k) ? diffPatch(base[k], v) : clone(v);
            if (d !== undefined) out[k] = d;
        }
        return Object.keys(out).length === 0 ? undefined : out;
    }
    return same(base, target) ? undefined : clone(target);
}

/**
 * Отличия списка инструментов: {имя: отличия | новый целиком | null}
 * @param {Record<string, any>[]} base
 * @param {Record<string, any>[]} target
 */
export function diffTools(base, target) {
    const b = byName(base);
    const t = byName(target);
    /** @type {Record<string, any>} */
    const out = {};
    for (const name of Object.keys(b)) {
        if (!Object.hasOwn(t, name)) out[name] = null;
    }
    for (const [name, tool] of Object.entries(t)) {
        const d = Object.hasOwn(b, name) ? diffPatch(b[name], tool) : clone(tool);
        if (d !== undefined) out[name] = d;
    }
    return out;
}

/**
 * Применить отличия к списку инструментов: порядок базы, новые — в конце (в порядке записи)
 * @param {Record<string, any>[]} base
 * @param {Record<string, any>} patch
 */
export function applyTools(base, patch) {
    /** @type {Record<string, any>[]} */
    const out = [];
    const seen = new Set();
    for (const tool of base) {
        seen.add(tool.name);
        const p = Object.hasOwn(patch, tool.name) ? patch[tool.name] : undefined;
        if (p === null) continue;
        out.push(p === undefined ? clone(tool) : { ...mergePatch(tool, p), name: tool.name });
    }
    for (const [name, p] of Object.entries(patch)) {
        if (!seen.has(name) && isObject(p)) out.push({ ...clone(p), name });
    }
    return out;
}

export class Profiles {
    /**
     * @param {{storageDir: string, profilesDir?: string, buildDir?: string, allowedCommands?: () => string[]}} opts
     *   storageDir — базовые файлы; profilesDir — свои профили (storage/profiles); buildDir — собранные файлы
     *   профилей (для проверки и сеансов)
     */
    constructor({ storageDir, profilesDir, buildDir }) {
        this.storageDir = storageDir;
        this.profilesDir = profilesDir ?? path.join(storageDir, 'profiles');
        this.buildDir = buildDir ?? path.join(os.tmpdir(), 'locai-profiles');
    }

    /** Все профили: базовый первым, свои — по имени */
    list() {
        /** @type {{slug: string, title: string, readonly: boolean}[]} */
        const out = [{ slug: BASE_SLUG, title: BASE_TITLE, readonly: true }];
        if (fs.existsSync(this.profilesDir)) {
            for (const e of fs.readdirSync(this.profilesDir, { withFileTypes: true })) {
                if (e.isDirectory() && SLUG_RE.test(e.name) && e.name !== BASE_SLUG) {
                    out.push({ slug: e.name, title: e.name, readonly: false });
                }
            }
        }
        return [out[0], ...out.slice(1).sort((a, b) => a.slug.localeCompare(b.slug))];
    }

    /** @param {string} slug */
    has(slug) {
        return slug === BASE_SLUG || (SLUG_RE.test(slug) && fs.existsSync(this._dir(slug)));
    }

    /**
     * Базовый профиль — из storage/ и встроенных промптов
     * @returns {ProfileData}
     */
    base() {
        return {
            config: readJson(path.join(this.storageDir, 'config.json')) ?? {},
            llm: readJson(path.join(this.storageDir, 'llm.json')) ?? { models: {} },
            docker: readJson(path.join(this.storageDir, 'docker.json')) ?? {},
            tools: readJson(path.join(this.storageDir, 'tool.json'))?.tools ?? [],
            prompts: loadPrompts(path.join(this.storageDir, 'prompts.json')),
        };
    }

    /**
     * Профиль целиком: база + записанные отличия
     * @param {string} slug
     * @returns {ProfileData}
     */
    load(slug) {
        const base = this.base();
        if (slug === BASE_SLUG) return base;
        this._require(slug);
        const dir = this._dir(slug);
        /** @type {Record<string, any>} */
        const patch = {};
        for (const f of FILES) patch[f] = readJson(path.join(dir, `${f}.json`), true) ?? {};
        const tools = readJson(path.join(dir, 'tool.json'), true)?.tools ?? {};
        return {
            config: mergePatch(base.config, patch.config),
            llm: mergePatch(base.llm, patch.llm),
            docker: mergePatch(base.docker, patch.docker),
            tools: applyTools(base.tools, tools),
            prompts: mergePatch(base.prompts, patch.prompts),
        };
    }

    /**
     * Проверить и сохранить профиль: в файлы — только отличия от базового (файл без отличий удаляется)
     * @param {string} slug
     * @param {ProfileData} data
     */
    save(slug, data) {
        if (slug === BASE_SLUG) throw new Error('Базовый профиль — это файлы storage/*.json: его правят в них. Склонируйте, чтобы изменить');
        this._require(slug);
        const clean = this.validate(data);
        const base = this.base();
        const dir = this._dir(slug);
        /** @type {Record<string, any>} */
        const patches = {
            config: diffPatch(base.config, clean.config),
            llm: diffPatch(base.llm, clean.llm),
            docker: diffPatch(base.docker, clean.docker),
            prompts: diffPatch(base.prompts, clean.prompts),
        };
        const tools = diffTools(base.tools, clean.tools);
        patches.tool = Object.keys(tools).length > 0 ? { tools } : undefined;
        for (const [f, p] of Object.entries(patches)) {
            const file = path.join(dir, `${f}.json`);
            if (p === undefined) fs.rmSync(file, { force: true });
            else writeJson(file, p);
        }
        return this.load(slug);
    }

    /**
     * Новый профиль — копия выбранного (его отличия от базового)
     * @param {string} from
     * @param {string} slug
     */
    clone(from, slug) {
        const name = String(slug ?? '').trim();
        if (!SLUG_RE.test(name)) throw new Error('Имя профиля: латиница в нижнем регистре, цифры, - и _ (до 40 символов)');
        if (name === BASE_SLUG || fs.existsSync(this._dir(name))) throw new Error(`Профиль «${name}» уже есть`);
        const data = this.load(from);
        fs.mkdirSync(this._dir(name), { recursive: true });
        try {
            this.save(name, data);
        } catch (e) {
            fs.rmSync(this._dir(name), { recursive: true, force: true });
            throw e;
        }
        return name;
    }

    /** @param {string} slug */
    remove(slug) {
        if (slug === BASE_SLUG) throw new Error('Базовый профиль удалить нельзя');
        this._require(slug);
        fs.rmSync(this._dir(slug), { recursive: true, force: true });
    }

    /**
     * Проверка профиля целиком: собираем файлы и читаем их теми же классами, что и агент
     * @param {ProfileData} data
     * @returns {ProfileData}
     */
    validate(data) {
        const errors = [];
        const clean = /** @type {ProfileData} */ (clone(data));
        if (!isObject(clean.config) || !isObject(clean.llm) || !isObject(clean.docker) || !Array.isArray(clean.tools)
            || !isObject(clean.prompts)) {
            throw new Error('Профиль: ожидаются config, llm, docker, tools, prompts');
        }
        const dir = this.build('check', clean);
        let models = /** @type {?ModelRegistry} */ (null);
        let config = /** @type {Record<string, any>} */ ({});
        try {
            config = Object.fromEntries(Object.entries(resolveSettings(path.join(dir, 'config.json'), {}))
                .map(([k, v]) => [k, v.value]));
        } catch (e) {
            errors.push(`Настройки: ${message(e)}`);
        }
        try {
            models = new ModelRegistry(path.join(dir, 'llm.json'), path.join(dir, 'config.json'), {});
        } catch (e) {
            errors.push(`Модели: ${message(e)}`);
        }
        if (models !== null) {
            const model = clean.config.model;
            if (model !== undefined && !Object.hasOwn(models.models, model)) errors.push(`Модель: нет «${model}» в llm.json`);
            const vision = clean.config.vision_model;
            if (vision !== undefined && vision !== null && vision !== '') {
                if (!Object.hasOwn(models.models, vision)) errors.push(`Распознавание картинок: нет модели «${vision}»`);
                else if (models.models[vision].vision !== true) errors.push(`Распознавание картинок: модель «${vision}» не понимает картинки`);
            }
        }
        const reasoning = clean.config.reasoning;
        if (reasoning !== undefined && reasoning !== null && reasoning !== '' && !REASONING_LEVELS.includes(reasoning)) {
            errors.push(`Рассуждения: «${reasoning}» — можно ${REASONING_LEVELS.join(', ')}`);
        }
        const profiles = isObject(clean.docker.profiles) ? clean.docker.profiles : {};
        if (clean.docker.default_profile !== undefined && !Object.hasOwn(profiles, clean.docker.default_profile)) {
            errors.push(`Песочница: нет профиля «${clean.docker.default_profile}» в docker.json`);
        }
        // имена — здесь (повторы), остальное — проверкой ToolRegistry (как у tools add / edit)
        writeJson(path.join(dir, 'empty-tool.json'), { tools: [] });
        const registry = new ToolRegistry(path.join(dir, 'empty-tool.json'), config.allowed_commands ?? []);
        const names = new Set();
        for (const tool of clean.tools) {
            const label = String(tool?.name ?? '');
            if (names.has(label)) {
                errors.push(`Инструмент «${label}»: имя повторяется`);
                continue;
            }
            names.add(label);
            for (const e of registry.validate(tool)) errors.push(`Инструмент «${label || '(без имени)'}»: ${e}`);
        }
        if (typeof clean.prompts.prompt !== 'string' || clean.prompts.prompt.trim() === '') {
            errors.push('Главный системный промпт: пустой');
        }
        for (const [k, v] of Object.entries(clean.prompts.parts ?? {})) {
            if (!Object.hasOwn(DEFAULT_PROMPTS, k)) errors.push(`Части промпта: нет части «${k}»`);
            else if (typeof v !== 'string' || v.trim() === '') errors.push(`Части промпта: «${k}» пустая`);
        }
        if (errors.length > 0) throw new Error(errors.join('\n'));
        return clean;
    }

    /**
     * Собрать файлы профиля (config.json, llm.json, docker.json, tool.json) в отдельную папку — для проверки и для
     * сеанса агента (подставить пути вместо storage/)
     * @param {string} name
     * @param {ProfileData} data
     */
    build(name, data) {
        const dir = path.join(this.buildDir, name);
        fs.mkdirSync(dir, { recursive: true });
        writeJson(path.join(dir, 'config.json'), data.config);
        writeJson(path.join(dir, 'llm.json'), data.llm);
        writeJson(path.join(dir, 'docker.json'), data.docker);
        writeJson(path.join(dir, 'tool.json'), { tools: data.tools });
        writeJson(path.join(dir, 'prompts.json'), data.prompts);
        return dir;
    }

    /**
     * Настройки агента для профиля: базовые (load — как у консоли, с подменами окна и тестов), поверх — настройки
     * из config.json профиля, которые отличаются от базового, и пути к собранным файлам профиля
     * @param {string} slug
     * @param {Record<string, any>} base loadConfig() базового профиля
     */
    config(slug, base) {
        if (slug === BASE_SLUG) return base;
        const dir = this.build(`s-${slug}`, this.load(slug));
        const mine = loadConfig({ file: path.join(dir, 'config.json'), env: {} });
        const theirs = loadConfig({ file: path.join(this.storageDir, 'config.json'), env: {} });
        /** @type {Record<string, any>} */
        const out = { ...base };
        for (const [k, v] of Object.entries(mine)) {
            if (!k.endsWith('_file') && JSON.stringify(v) !== JSON.stringify(theirs[k])) out[k] = v;
        }
        return {
            ...out,
            config_file: path.join(dir, 'config.json'),
            llm_file: path.join(dir, 'llm.json'),
            docker_file: path.join(dir, 'docker.json'),
            tools_file: path.join(dir, 'tool.json'),
            prompts_file: path.join(dir, 'prompts.json'),
            profile: slug,
        };
    }

    /** @param {string} slug */
    _dir(slug) {
        return path.join(this.profilesDir, slug);
    }

    /** @param {string} slug */
    _require(slug) {
        if (!this.has(slug)) throw new Error(`Нет профиля «${slug}»`);
    }
}

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** @param {any} v */
function clone(v) {
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

/** @param {any} a @param {any} b */
function same(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}

/** @param {Record<string, any>[]} tools */
function byName(tools) {
    return Object.fromEntries(tools.map((t) => [t.name, t]));
}

/** @param {unknown} e */
function message(e) {
    return e instanceof Error ? e.message : String(e);
}

/**
 * @param {string} file
 * @param {boolean} [strict] битый JSON — ошибка (в своих профилях), иначе null
 */
function readJson(file, strict = false) {
    if (!fs.existsSync(file)) return null;
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        if (strict) throw new Error(`${file}: неверный JSON (${message(e)})`);
        return null;
    }
}

/**
 * @param {string} file
 * @param {unknown} data
 */
function writeJson(file, data) {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 4) + '\n');
    fs.renameSync(tmp, file);
}
