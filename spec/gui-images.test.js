// Проверка и пересборка картинок окна (gui/main/images.js) — с подставным nativeImage
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IMAGE_MAX_INPUT_BYTES, cleanName, createCodec, sniff } from '../gui/main/images.js';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]);

/** nativeImage: размер задаём, resize запоминаем, toPNG — «новые» байты */
function fakeNative(width, height, { empty = false } = {}) {
    const calls = [];
    const make = (w, h) => ({
        isEmpty: () => empty,
        getSize: () => ({ width: w, height: h }),
        resize: (o) => {
            calls.push(o);
            const k = o.width ? o.width / w : o.height / h;
            return make(Math.round(w * k), Math.round(h * k));
        },
        toPNG: () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9]),
    });
    return { api: { createFromBuffer: () => make(width, height) }, calls };
}

test('sniff: формат по первым байтам; cleanName: без пути и управляющих символов', () => {
    assert.equal(sniff(PNG), 'png');
    assert.equal(sniff(JPEG), 'jpeg');
    assert.equal(sniff(new TextEncoder().encode('<svg onload=alert(1)>')), null);
    assert.equal(cleanName('../../etc/a\u0000b.png'), 'ab.png');
    assert.equal(cleanName('C:\\Users\\x\\скрин.png'), 'скрин.png');
    assert.equal(cleanName(''), 'картинка.png');
});

test('normalize: пересборка в PNG, большие — уменьшаются; не картинка и пустое — ошибка', () => {
    const small = fakeNative(800, 600);
    const r = createCodec(small.api).normalize(JPEG, 'фото.jpg');
    assert.deepEqual([r.name, r.width, r.height, [...r.data]], ['фото.jpg', 800, 600, [0x89, 0x50, 0x4e, 0x47, 9, 9]]);
    assert.deepEqual(small.calls, []);

    const big = fakeNative(4000, 1000);
    const b = createCodec(big.api).normalize(PNG, 'wide.png');
    assert.deepEqual([b.width, b.height, big.calls], [1568, 392, [{ width: 1568, quality: 'best' }]]);
    const tall = fakeNative(1000, 3136);
    assert.deepEqual(createCodec(tall.api).normalize(PNG, 't.png').height, 1568);

    const codec = createCodec(fakeNative(10, 10).api);
    assert.throws(() => codec.normalize(new Uint8Array([1, 2, 3]), 'x.gif'), /только PNG или JPEG/);
    assert.throws(() => codec.normalize(new Uint8Array(0), 'x.png'), /пустой файл/);
    assert.throws(() => codec.normalize(new Uint8Array(IMAGE_MAX_INPUT_BYTES + 1).fill(0x89), 'x.png'), /больше 20 МБ/);
    assert.throws(() => createCodec(fakeNative(1, 1, { empty: true }).api).normalize(PNG, 'x.png'), /не удалось прочитать/);
});
