// @ts-check
// Профили для окна: что показать на странице «Персонализация → Профили» (профиль целиком, базовый — для пометок
// «своё», справочники для полей). Сами профили — lib/app/profiles.js.
import { PROMPT_PARTS } from '../../lib/agent/prompts.js';
import { BASE_SLUG } from '../../lib/app/profiles.js';
import { REASONING_LEVELS } from '../../lib/llm/reasoning.js';
import { HANDLERS, TYPES } from '../../lib/tools/registry.js';

/**
 * @param {import('../../lib/app/profiles.js').Profiles} profiles
 * @param {string} slug
 */
export function profileView(profiles, slug) {
    return {
        slug,
        readonly: slug === BASE_SLUG,
        list: profiles.list(),
        data: profiles.load(slug),
        base: profiles.load(BASE_SLUG),
        meta: {
            reasoning: [...REASONING_LEVELS],
            handlers: [...HANDLERS],
            types: [...TYPES],
            parts: PROMPT_PARTS.map(({ key, title, where }) => ({ key, title, where })),
        },
    };
}
