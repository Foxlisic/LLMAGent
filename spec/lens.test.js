import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { encodePNG, refract, reflect, renderScene, sphereHit, resolveOutPath } from '../tools/lens/lens.js';

const LENS = path.join(import.meta.dirname, '..', 'tools', 'lens', 'lens.js');

/** @param {number} v @param {number} tol */
function near(/** @type {number} */ v, /** @type {number} */ tol) {
    assert.ok(Math.abs(v) <= tol, `|${v}| <= ${tol}`);
}

test('refract: нормальный луч не отклоняется', () => {
    const r = refract([0, -1, 0], [0, 1, 0], 1 / 1.52);
    assert.ok(r);
    near(r[0], 1e-12); near(r[1] + 1, 1e-12); near(r[2], 1e-12);
});

test('refract: из воздуха в стекло луч прижимается к нормали', () => {
    const r = refract([0.6, -0.8, 0], [0, 1, 0], 1 / 1.52);
    assert.ok(r);
    near(Math.hypot(r[0], r[2]) - 0.6 / 1.52, 1e-9);   // sin θ2 = sin θ1 / n
    near(Math.hypot(r[0], r[1], r[2]) - 1, 1e-12);     // единичный
});

test('refract: полное внутреннее отражение и критический угол', () => {
    const sinC = 1 / 1.52;
    const over = sinC * 1.2;
    assert.equal(refract([over, -Math.sqrt(1 - over * over), 0], [0, 1, 0], 1.52), null);
    const g = refract([sinC, -Math.sqrt(1 - sinC * sinC), 0], [0, 1, 0], 1.52);
    assert.ok(g);
    near(g[1], 1e-6);                                   // преломлённый луч вдоль границы
});

test('reflect: зеркальное отражение', () => {
    const r = reflect([0.5, -0.5, 0], [0, 1, 0]);
    near(r[0] - 0.5, 1e-12); near(r[1] - 0.5, 1e-12);
});

test('sphereHit: вход, выход изнутри, промах', () => {
    const c = [0, 1, 0];
    const t = sphereHit([0, 1, -5], [0, 0, 1], c, 1);
    assert.ok(t !== null);
    near(t - 4, 1e-9);
    const out = sphereHit([0, 1, 0], [0, 0, 1], c, 1);
    assert.ok(out !== null);
    near(out - 1, 1e-9);
    assert.equal(sphereHit([0, 5, -5], [0, 0, 1], c, 1), null);
});

test('encodePNG: PNG заданного размера', () => {
    const w = 3, h = 2;
    const rgb = Buffer.alloc(w * h * 3);
    for (let i = 0; i < rgb.length; i++) rgb[i] = i % 256;
    const png = encodePNG(w, h, rgb);
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR');
    assert.equal(png.subarray(16, 20).readUInt32BE(0), w);
    assert.equal(png.subarray(20, 24).readUInt32BE(0), h);
    assert.equal(png.subarray(24, 29).toString('hex'), '0802000000'); // 8 бит, truecolor
    assert.equal(png.subarray(-8, -4).toString('ascii'), 'IEND');
});

test('renderScene: шар на XOR-полу; один и тот же seed — один и тот же кадр', () => {
    const opts = { width: 120, height: 90, samples: 1, cell: 0.25, dispersion: 0, quiet: true };
    const a = renderScene(opts);
    assert.equal(a.width, 120);
    assert.equal(a.height, 90);
    assert.equal(a.rgb.length, 120 * 90 * 3);
    assert.deepEqual(a.rgb, renderScene(opts).rgb, 'детерминированный рендер');

    /** @param {number} x @param {number} y */
    const px = (/** @type {number} */ x, /** @type {number} */ y) =>
        a.rgb.subarray((y * 120 + x) * 3, (y * 120 + x) * 3 + 3);

    const ball = px(60, 55);                     // центр шара
    assert.ok(ball[2] > 0.5 && ball[2] > ball[0], `в шаре (TIR → небо): ${ball}`);

    const l = px(10, 80), r = px(110, 80);       // пол по бокам: цветной
    assert.ok(Math.max(l[0], l[1], l[2]) - Math.min(l[0], l[1], l[2]) > 0.05, `пол цветной: ${l}`);
    assert.ok(Math.max(r[0], r[1], r[2]) - Math.min(r[0], r[1], r[2]) > 0.05, `пол цветной: ${r}`);

    const sky1 = px(10, 5), sky2 = px(110, 5);   // небо: голубое, без шара
    assert.ok(sky1[2] > sky1[0], `небо голубое: ${sky1}`);
    assert.ok(Math.abs(sky1[2] - sky2[2]) < 0.25, 'небо однотонное по горизонтали');
});

test('renderScene: --xor-only → оттенки серого; ior=1 → преломления нет', () => {
    // только пол (камера смотрит вниз): --xor-only даёт оттенки серого
    const gray = renderScene({ width: 80, height: 60, samples: 1, cell: 0.3, xorOnly: true, eye: [0, 4, 0.5], look: [0, 0, 0], fov: 20, quiet: true });
    for (let i = 0; i < gray.rgb.length; i += 3) {
        assert.ok(gray.rgb[i] === gray.rgb[i + 1] && gray.rgb[i + 1] === gray.rgb[i + 2], 'R = G = B');
    }
    // ior = 1: шар оптически невидим (преломления нет), при ior = 1.52 та же сцена
    // становится другой — преломление должно менять кадр.
    const cam = { width: 120, height: 90, samples: 1, cell: 0.25, dispersion: 0, quiet: true };
    const flat = renderScene({ ...cam, ior: 1 });
    const glass = renderScene({ ...cam, ior: 1.52 });
    let diff = 0;
    for (let i = 0; i < flat.rgb.length; i += 3) {
        if (Math.abs(flat.rgb[i] - glass.rgb[i]) > 4) diff++;
    }
    assert.ok(diff > 1000, `при ior=1.52 преломление меняет кадр (пикселей с отличием: ${diff})`);
    // при ior=1 шар оптически прозрачен: путь луча не зависит от числа "преломлений"
    // при ior=1 луч идёт прямо: вход, выход, пол — хватает 4 шагов; больше не нужно
    const few = renderScene({ ...cam, ior: 1, bounces: 4, quiet: true });
    assert.equal(few.rgb.equals(flat.rgb), true,
        'ior=1: луч проходит шар за 3 границы — кадр не зависит от запаса шагов');
    const many = renderScene({ ...cam, ior: 1, bounces: 40, quiet: true });
    assert.equal(many.rgb.equals(flat.rgb), true, 'ior=1: тот же кадр при большом запасе шагов');
});

test('renderScene: суперсэмплинг не даёт зерна (шум соседних пикселей мал)', () => {
    const cam = { width: 160, height: 120, cell: 0.25, quiet: true };
    /** средняя разница яркости соседних пикселей по горизонтали */
    const grain = (/** @type {Buffer} */ rgb, /** @type {number} */ w, /** @type {number} */ h) => {
        let sum = 0, n = 0;
        for (let y = 20; y < h - 20; y++) {
            for (let x = 20; x < w - 21; x++) {
                const i = (y * w + x) * 3;
                const l1 = (rgb[i] + rgb[i + 1] + rgb[i + 2]) / 3;
                const l2 = (rgb[i + 3] + rgb[i + 4] + rgb[i + 5]) / 3;
                sum += Math.abs(l1 - l2); n++;
            }
        }
        return sum / n;
    };
    const one = renderScene({ ...cam, samples: 1 });
    const many = renderScene({ ...cam, samples: 3 });
    const g1 = grain(one.rgb, cam.width, cam.height);
    const g3 = grain(many.rgb, cam.width, cam.height);
    assert.ok(g1 < 12, `один сэмпл: шум соседних пикселей ${g1.toFixed(2)} — пол должен быть гладким`);
    assert.ok(g3 < g1 * 2 + 1, `3 сэмпла не шумнее одного: ${g3.toFixed(2)} против ${g1.toFixed(2)}`);
});

test('lens.js CLI: --out — папка → lens.png внутри неё (не EISDIR)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'locai-lens-dir-'));
    assert.equal(resolveOutPath(dir), path.join(dir, 'lens.png'));
    assert.equal(resolveOutPath('out/'), path.join('out', 'lens.png'));
    assert.equal(resolveOutPath('a/b/frame.png'), 'a/b/frame.png');

    const res = spawnSync(process.execPath, [LENS, '--width=48', '--height=32', `--out=${dir}`, '--quiet'],
        { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const png = fs.readFileSync(path.join(dir, 'lens.png'));
    assert.equal(png.subarray(20, 24).readUInt32BE(0), 32);

    const dot = spawnSync(process.execPath, [LENS, '--width=32', '--height=24', '--out=.', '--quiet'],
        { encoding: 'utf8', cwd: dir });
    assert.equal(dot.status, 0, dot.stderr);
    assert.ok(fs.existsSync(path.join(dir, 'lens.png')), '--out=. пишет lens.png в текущую папку');
});

test('lens.js CLI: пишет PNG нужного размера и печатает usage', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'locai-lens-'));
    const out = path.join(dir, 'lens.png');
    const res = spawnSync(process.execPath, [LENS, '--width=48', '--height=32', `--out=${out}`, '--quiet'],
        { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const png = fs.readFileSync(out);
    assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG');
    assert.equal(png.subarray(16, 20).readUInt32BE(0), 48);
    assert.equal(png.subarray(20, 24).readUInt32BE(0), 32);

    const help = spawnSync(process.execPath, [LENS, '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /--ior/);
});
