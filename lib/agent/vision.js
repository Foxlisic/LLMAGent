// @ts-check
// Картинки во входе агента: распознавание (отдельный запрос к модели, которая понимает картинки) и текстовая
// отметка о картинке. Отметка идёт в вопрос агенту рядом с самой картинкой, а в истории диалога — вместо неё:
// картинки уходят модели только в том ходе, где их прислали (так они не занимают контекст дальше).
import { len, sub } from '../support/text.js';

/** Системный промпт запроса распознавания (часть «vision» в lib/agent/prompts.js — её можно заменить своей) */
export const VISION_PROMPT = 'Ты распознаёшь картинку, которую пользователь прислал ИИ-агенту. Опиши по-русски, '
    + 'коротко и по делу: что на ней (тип: скриншот, схема, фото, документ, график…), весь видимый текст дословно '
    + '(код, ошибки, подписи, числа — без пересказа), важные детали и их расположение. Без вступлений и догадок о '
    + 'том, зачем её прислали. Твоё описание заменит картинку в дальнейшем диалоге.';

/** Описание длиннее — обрезается (оно живёт в истории диалога) */
export const DESCRIPTION_MAX_CHARS = 4000;

/**
 * @typedef {{id: number, name: string, width: number, height: number, description: string, status: string}} ImageNote
 *   status: pending | done | error | skipped
 */

/**
 * Распознать картинку: один запрос без инструментов.
 * @param {import('../llm/client.js').Client} client клиент модели, которая понимает картинки
 * @param {string} dataUrl data:image/png;base64,…
 * @param {string} name имя файла (для модели)
 * @param {{prompt?: string, signal?: AbortSignal}} [opts]
 * @returns {Promise<string>}
 */
export async function describeImage(client, dataUrl, name, opts = {}) {
    const messages = [
        { role: 'system', content: opts.prompt ?? VISION_PROMPT },
        {
            role: 'user',
            content: [
                { type: 'text', text: `Картинка «${name}».` },
                { type: 'image_url', image_url: { url: dataUrl } },
            ],
        },
    ];
    const response = await client.chat(messages, {}, { signal: opts.signal });
    const text = response.content.trim();
    if (text === '') throw new Error('модель вернула пустое описание');
    return len(text) > DESCRIPTION_MAX_CHARS ? sub(text, 0, DESCRIPTION_MAX_CHARS - 1) + '…' : text;
}

/**
 * Текстовые отметки о картинках сообщения — в вопрос агенту и в историю вместо картинок
 * @param {ImageNote[]} images
 */
export function imagesNote(images) {
    return images.map((img) => {
        const head = `[Картинка #${img.id} «${img.name}», ${img.width}×${img.height}`;
        if (img.status === 'done') return `${head} — распознано:\n${img.description}\n]`;
        return `${head} — не распознана${img.description ? `: ${img.description}` : ''}]`;
    }).join('\n');
}

/**
 * Вопрос с отметками о картинках
 * @param {string} text
 * @param {ImageNote[]} images
 */
export function withImages(text, images) {
    if (images.length === 0) return text;
    const note = imagesNote(images);
    return text.trim() === '' ? note : `${text}\n\n${note}`;
}
