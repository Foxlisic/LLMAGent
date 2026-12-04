// @ts-check
// read_image: перечитать картинку диалога по номеру из отметки [Картинка #N …]. Картинки хранит окно (БД чата);
// источник даёт только картинки этого чата. В результате инструмента картинку не передать — агент прикладывает её
// следующим сообщением (BaseAgent.attachImage). Модель чата не понимает картинки — отдаём только описание.
import { ToolFailure } from './failure.js';

/** Подсказка в системный промпт (часть «images» в lib/agent/prompts.js) */
export const HINT = 'Картинки диалога в тексте — отметки [Картинка #N «имя», Ш×В — распознано: …]: сама картинка '
    + 'видна только в ходе, где её прислали, и ещё несколько ходов. Если описания не хватает (мелкий текст, детали), '
    + 'read_image(id) — картинка придёт следующим сообщением. Без нужды не вызывай.';

/**
 * @typedef {{id: number, name: string, width: number, height: number, description: string, status: string,
 *   url: string}} StoredImage
 * @typedef {{get(id: number): ?StoredImage}} ImageSource
 */

export class ImageTools {
    /**
     * @param {ImageSource} source картинки этого чата
     * @param {import('../agent/base-agent.js').BaseAgent} agent
     * @param {boolean} sees понимает ли модель чата картинки
     */
    constructor(source, agent, sees) {
        this.source = source;
        this.agent = agent;
        this.sees = sees;
    }

    /** @param {import('./runner.js').ToolRunner} runner */
    register(runner) {
        runner.addHandler('image.read', (v) => this.read(v), HINT, 'images');
    }

    /** @param {Record<string, string>} v */
    read(v) {
        const id = Math.trunc(Number(v.id ?? 0));
        const img = id > 0 ? this.source.get(id) : null;
        if (img === null) throw new ToolFailure(`Нет картинки #${id} в этом диалоге`);
        const head = `Картинка #${img.id} «${img.name}», ${img.width}×${img.height}`;
        const known = img.status === 'done' ? `\nРаспознано раньше:\n${img.description}` : '';
        if (!this.sees) {
            return `${head}: модель этого чата не понимает картинки — доступно только описание.${known}`;
        }
        this.agent.attachImage({ id: img.id, url: img.url, width: img.width, height: img.height });
        return `${head} — приложена следующим сообщением.`;
    }
}
