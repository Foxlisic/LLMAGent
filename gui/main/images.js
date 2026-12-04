// @ts-check
// Картинки от пользователя: проверка и пересборка. Файл не хранится и не уходит модели как есть: его декодирует
// nativeImage (Electron) в пиксели, при необходимости уменьшает и заново кодирует в PNG. Так отсекаются
// метаданные (EXIF, геометка), лишние данные после картинки и «картинки», которые на деле не картинки.
// Без Electron: nativeImage передаётся снаружи (main.js), тесты подставляют свой.

/** Больше — не принимаем (до пересборки) */
export const IMAGE_MAX_INPUT_BYTES = 20 * 1024 * 1024;
/** Длинная сторона после пересборки — больше модели всё равно не нужно */
export const IMAGE_MAX_SIDE = 1568;
/** Картинок к одному сообщению */
export const IMAGE_MAX_COUNT = 8;

/**
 * @typedef {{name: string, width: number, height: number, data: Uint8Array}} CleanImage  data — PNG
 * @typedef {{normalize(data: Uint8Array, name: string): CleanImage}} ImageCodec
 * @typedef {{isEmpty(): boolean, getSize(): {width: number, height: number},
 *   resize(o: {width?: number, height?: number, quality?: string}): NativeImageLike, toPNG(): Uint8Array}} NativeImageLike
 * @typedef {{createFromBuffer(b: Buffer): NativeImageLike}} NativeImageApi
 */

/**
 * Формат по первым байтам (расширение и MIME от окна не в счёт)
 * @param {Uint8Array} data
 * @returns {?('png'|'jpeg')}
 */
export function sniff(data) {
    const b = data;
    if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
        && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'png';
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
    return null;
}

/**
 * Имя для показа и для модели: без пути и управляющих символов, до 100 символов
 * @param {unknown} name
 */
export function cleanName(name) {
    const base = String(name ?? '').split(/[\\/]/).pop() ?? '';
    // eslint-disable-next-line no-control-regex
    const s = [...base.replace(/[\u0000-\u001f\u007f]/g, '').trim()];
    if (s.length === 0) return 'картинка.png';
    return s.length > 100 ? s.slice(0, 99).join('') + '…' : s.join('');
}

/**
 * @param {NativeImageApi} nativeImage
 * @returns {ImageCodec}
 */
export function createCodec(nativeImage) {
    return {
        normalize(data, name) {
            const label = cleanName(name);
            if (!(data instanceof Uint8Array) || data.byteLength === 0) throw new Error(`«${label}»: пустой файл`);
            if (data.byteLength > IMAGE_MAX_INPUT_BYTES) {
                throw new Error(`«${label}»: больше ${IMAGE_MAX_INPUT_BYTES / 1024 / 1024} МБ`);
            }
            if (sniff(data) === null) throw new Error(`«${label}»: можно только PNG или JPEG`);
            let img = nativeImage.createFromBuffer(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
            if (img.isEmpty()) throw new Error(`«${label}»: картинку не удалось прочитать`);
            let { width, height } = img.getSize();
            const side = Math.max(width, height);
            if (side > IMAGE_MAX_SIDE) {
                img = img.resize(width >= height
                    ? { width: IMAGE_MAX_SIDE, quality: 'best' }
                    : { height: IMAGE_MAX_SIDE, quality: 'best' });
                ({ width, height } = img.getSize());
            }
            const png = img.toPNG();
            if (png.byteLength === 0) throw new Error(`«${label}»: картинку не удалось пересобрать`);
            return { name: label, width, height, data: new Uint8Array(png) };
        },
    };
}
