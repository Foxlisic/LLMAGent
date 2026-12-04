// @ts-check
// read_image: перечитать картинку диалога по номеру из отметки [Картинка #N …]. Картинки хранит окно (БД чата);
// источник даёт только картинки этого чата. В результате инструмента картинку не передать — агент прикладывает её
// следующим сообщением (BaseAgent.attachImage). Модель чата не понимает картинки — отдаём только описание.
import fs from 'node:fs';
import path from 'node:path';
import { ToolFailure } from './failure.js';

/** Подсказка в системный промпт (часть «images» в lib/agent/prompts.js) */
export const HINT = 'Картинки диалога в тексте — отметки [Картинка #N «имя», Ш×В — распознано: …]: сама картинка '
    + 'видна только в ходе, где её прислали, и ещё несколько ходов. Если описания не хватает (мелкий текст, детали), '
    + 'read_image(id) — картинка придёт следующим сообщением. Без нужды не вызывай.';

/** Подсказка к show_image (часть «show_image» в lib/agent/prompts.js) */
export const SHOW_HINT = 'Показать пользователю картинку (график, диаграмму, скриншот, картинку из проекта) — '
    + 'show_image(path): PNG или JPEG из песочницы (путь от её рабочей папки; песочница должна быть запущена '
    + 'sandbox_start — после разового sandbox_run файлов уже нет) или из проекта (source="project"). Он вернёт '
    + 'номер N — вставь картинку в ответ Markdown-ом ![подпись](image:N) там, где она нужна; не вставленные '
    + 'окажутся внизу ответа. SVG и другие форматы сначала переведи в PNG в песочнице. Не выдумывай номера.';

/** Больше — не берём (до пересборки) */
export const SHOW_MAX_BYTES = 20 * 1024 * 1024;

/**
 * @typedef {{id: number, name: string, width: number, height: number, description: string, status: string,
 *   url: string}} StoredImage
 * @typedef {{get(id: number): ?StoredImage}} ImageSource
 * @typedef {(data: Uint8Array, name: string, title: string) => {id: number, width: number, height: number}} ImageSink
 *   куда класть картинку для ответа: окно проверяет и пересобирает её (PNG), сохраняет и показывает
 * @typedef {{source?: ?ImageSource, sink?: ?ImageSink, sandbox?: ?import('./sandbox-tools.js').SandboxTools,
 *   root?: ?string, sees?: boolean}} ImageToolsOptions
 */

export class ImageTools {
    /**
     * @param {import('../agent/base-agent.js').BaseAgent} agent
     * @param {ImageToolsOptions} opts source — картинки этого чата (read_image), sink — картинки в ответ
     *   (show_image), sandbox и root — откуда их брать, sees — понимает ли модель чата картинки
     */
    constructor(agent, opts) {
        this.agent = agent;
        this.source = opts.source ?? null;
        this.sink = opts.sink ?? null;
        this.sandbox = opts.sandbox ?? null;
        this.root = opts.root ?? null;
        this.sees = opts.sees === true;
    }

    /** @param {import('./runner.js').ToolRunner} runner */
    register(runner) {
        if (this.source !== null) runner.addHandler('image.read', (v) => this.read(v), HINT, 'images');
        if (this.sink !== null) runner.addHandler('image.show', (v) => this.show(v), SHOW_HINT, 'show_image');
    }

    /**
     * show_image: файл из песочницы или проекта → окно (проверка, пересборка в PNG) → номер для ![…](image:N)
     * @param {Record<string, string>} v
     */
    async show(v) {
        const file = String(v.path ?? '').trim();
        if (file === '') throw new ToolFailure('Нужен path');
        const where = String(v.source ?? (this.sandbox?.running() ? 'sandbox' : 'project'));
        /** @type {Uint8Array} */
        let data;
        if (where === 'sandbox') {
            if (this.sandbox === null || !this.sandbox.running()) {
                throw new ToolFailure('Песочница не запущена: запусти sandbox_start и создай файл в ней, либо source="project"');
            }
            data = await this.sandbox.readFile(file, SHOW_MAX_BYTES);
        } else if (where === 'project') {
            data = this._projectFile(file);
        } else {
            throw new ToolFailure(`source: sandbox или project, а не «${where}»`);
        }
        const name = path.basename(file);
        const title = String(v.title ?? '').trim();
        let img;
        try {
            img = /** @type {ImageSink} */ (this.sink)(data, name, title);
        } catch (e) {
            throw new ToolFailure(e instanceof Error ? e.message : String(e));
        }
        return `Картинка #${img.id} «${name}», ${img.width}×${img.height} добавлена к ответу. Чтобы показать её `
            + `в нужном месте, вставь в ответ ![${title || 'подпись'}](image:${img.id}) — иначе она будет внизу ответа.`;
    }

    /** @param {string} file */
    _projectFile(file) {
        if (this.root === null) throw new ToolFailure('Проект недоступен');
        const full = path.resolve(this.root, file);
        let real;
        try {
            real = fs.realpathSync(full);
        } catch {
            throw new ToolFailure(`Файл не найден в проекте: ${file}`);
        }
        const root = fs.realpathSync(this.root);
        if (real !== root && !real.startsWith(root + path.sep)) throw new ToolFailure(`Путь вне проекта: ${file}`);
        const st = fs.statSync(real);
        if (!st.isFile()) throw new ToolFailure(`Не файл: ${file}`);
        if (st.size > SHOW_MAX_BYTES) throw new ToolFailure(`Файл больше ${SHOW_MAX_BYTES / 1024 / 1024} МБ: ${file}`);
        return new Uint8Array(fs.readFileSync(real));
    }

    /** @param {Record<string, string>} v */
    read(v) {
        const id = Math.trunc(Number(v.id ?? 0));
        const img = id > 0 && this.source !== null ? this.source.get(id) : null;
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
