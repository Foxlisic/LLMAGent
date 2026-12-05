// @ts-check
// Части системного промпта (и промпт сжатия диалога), которые можно заменить своими: свойства проекта / папки /
// чата в окне → createSession({prompts}). Встроенные тексты остаются в своих модулях; здесь — их список с
// ключами и подписями. Порядок списка — порядок в системном промпте. Свои тексты не трогают эталоны (spec/golden):
// без них промпт тот же байт в байт.
import fs from 'node:fs';
import { ARCHIVE_HINT, CONTEXT_HINT, TOOLS_HINT } from './base-agent.js';
import { DEFAULT_PROMPT } from './chat-agent.js';
import { SUMMARIZE_PROMPT } from './folder.js';
import { FOOTER, HEADER } from './project-memory.js';
import { VISION_PROMPT } from './vision.js';
import { HINT as DOCS_HINT } from '../tools/doc-tools.js';
import { HINT as IMAGES_HINT, SHOW_HINT } from '../tools/image-tools.js';
import { HINT as MEMORY_HINT } from '../tools/memory-tools.js';
import { HINT as PANDOC_HINT } from '../tools/pandoc-tools.js';
import { HINT as SANDBOX_HINT } from '../tools/sandbox-tools.js';

/**
 * @typedef {{key: string, title: string, where: string, text: string}} PromptPart
 */

/** @type {PromptPart[]} */
export const PROMPT_PARTS = [
    { key: 'memory_header', title: 'Память проекта — перед MEMORY.md', where: 'перед текстом MEMORY.md (если файл есть)', text: HEADER },
    { key: 'memory_footer', title: 'Память проекта — после MEMORY.md', where: 'после текста MEMORY.md: как вести память и журнал', text: FOOTER },
    { key: 'tools', title: 'Инструменты — общие правила', where: 'если инструменты включены', text: TOOLS_HINT.replace(/^\n/, '') },
    { key: 'context', title: 'Занятый контекст', where: 'если включена строка о занятом контексте (context_notice)', text: CONTEXT_HINT },
    { key: 'archive', title: 'Архив сообщений', where: 'если включены read_chat_message / search_chat', text: ARCHIVE_HINT },
    { key: 'docs', title: 'Документы .md', where: 'если включены doc_outline / doc_section', text: DOCS_HINT },
    { key: 'memory', title: 'Правка памяти', where: 'если включён memory_update', text: MEMORY_HINT },
    { key: 'sandbox', title: 'Песочница', where: 'если включены sandbox_*', text: SANDBOX_HINT },
    { key: 'pandoc', title: 'Конвертация документов', where: 'если включён pandoc_convert', text: PANDOC_HINT },
    { key: 'images', title: 'Картинки диалога', where: 'если включён read_image (только в окне)', text: IMAGES_HINT },
    { key: 'show_image', title: 'Картинки в ответе', where: 'если включён show_image (только в окне)', text: SHOW_HINT },
    { key: 'summarize', title: 'Сжатие диалога', where: 'не в системном промпте: запрос к модели при сворачивании начала диалога', text: SUMMARIZE_PROMPT },
    { key: 'vision', title: 'Распознавание картинок', where: 'не в системном промпте агента: системный промпт запроса, который распознаёт присланную картинку', text: VISION_PROMPT },
];

/** Встроенные тексты по ключу */
export const DEFAULT_PROMPTS = Object.freeze(Object.fromEntries(PROMPT_PARTS.map((p) => [p.key, p.text])));

/**
 * Промпты базового профиля: встроенные тексты, поверх — storage/prompts.json ({"prompt": "...", "parts": {ключ:
 * текст}}; чего нет в файле — встроенное). Нет файла — встроенные.
 * @param {string} file
 * @returns {{prompt: string, parts: Record<string, string>}}
 */
export function loadPrompts(file) {
    const out = { prompt: DEFAULT_PROMPT, parts: { ...DEFAULT_PROMPTS } };
    if (!fs.existsSync(file)) return out;
    let data;
    try {
        data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        throw new Error(`${file}: неверный JSON (${e instanceof Error ? e.message : e})`);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file}: ожидается {"prompt": "...", "parts": {...}}`);
    if (data.prompt !== undefined) {
        if (typeof data.prompt !== 'string' || data.prompt.trim() === '') throw new Error(`${file}: «prompt» — непустая строка`);
        out.prompt = data.prompt;
    }
    for (const [k, v] of Object.entries(data.parts ?? {})) {
        if (!Object.hasOwn(DEFAULT_PROMPTS, k)) throw new Error(`${file}: нет части «${k}». Есть: ${Object.keys(DEFAULT_PROMPTS).join(', ')}`);
        if (typeof v !== 'string' || v.trim() === '') throw new Error(`${file}: часть «${k}» — непустая строка`);
        out.parts[k] = v;
    }
    return out;
}

/**
 * Для сеанса: какие тексты отличаются от встроенных (агент берёт встроенные сам)
 * @param {Record<string, string>} parts
 */
export function ownParts(parts) {
    return Object.fromEntries(Object.entries(parts).filter(([k, text]) => DEFAULT_PROMPTS[k] !== text));
}
