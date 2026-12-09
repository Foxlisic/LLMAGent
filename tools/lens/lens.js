#!/usr/bin/env node
/**
 * lens — raytracing: преломление света в стеклянном шаре на плоскости
 * с цветной XOR-текстурой.
 *
 * Только преломление: ни бликов (спекулярных отражений), ни коэффициентов
 * Френеля, ни теней. На входе в шар и на выходе луч преломляется по Снеллиусу;
 * если преломление невозможно (полное внутреннее отражение) — луч отражается
 * внутри шара и выходит позже: именно из-за этого нижняя часть шара светлая.
 * --dispersion — лёгкий разнос показателя преломления по каналам R/G/B
 * (это тоже преломление); --dispersion=0 даёт ахроматическую картинку.
 *
 * Запуск:
 *   node tools/lens/lens.js [--width 1280] [--height 922] [--out файл.png или папка]
 *       [--ior 1.52] [--dispersion 0.012] [--samples 3] [--fov 45] [--cell 0.18]
 *       [--eye 0 1.9 4.2] [--look 0 0.85 0] [--sun 135 25] [--bounces 12]
 *       [--lod 12] [--fog 14 70] [--seed 7] [--xor-only] [--help]
 *
 * Зависимостей нет: PNG пишется сам (node:zlib только для deflate). Сцена:
 * шар радиусом 1 касается плоскости y = 0; пол — клетки размера --cell,
 * цвет клетки = палитра, индексированная значением (ix ^ iz).
 */

import { deflateSync } from 'node:zlib';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------- аргументы

/** @param {string[]} argv @returns {Record<string, string[]>} */
function parseArgs(argv) {
    /** @type {Record<string, string[]>} */
    const raw = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!a.startsWith('--')) continue;
        const eq = a.indexOf('=');
        const name = eq >= 0 ? a.slice(2, eq) : a.slice(2);
        /** @type {string[]} */
        const values = [];
        if (eq >= 0) values.push(a.slice(eq + 1));
        else while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) values.push(argv[++i]);
        raw[name] = values;
    }
    return raw;
}

/** @param {Record<string, string[]>} raw @param {string} name @param {number} def */
function num(raw, name, def) {
    const v = raw[name];
    if (!v || v.length === 0) return def;
    const n = Number(v[0]);
    return Number.isFinite(n) ? n : def;
}

/** @param {Record<string, string[]>} raw @param {string} name @param {number[]} def */
function vec(raw, name, def) {
    const v = raw[name];
    if (!v || v.length === 0) return def;
    const nums = v.map(Number).filter(Number.isFinite);
    return nums.length >= def.length ? nums.slice(0, def.length) : def;
}

/** @param {Record<string, string[]>} raw @param {string} name */
function flag(raw, name) {
    const v = raw[name];
    if (!v) return false;
    return v.length === 0 || v[0] === 'true' || v[0] === '1';
}

/** @param {Record<string, string[]>} raw @param {string} name @param {string} def */
function str(raw, name, def) {
    const v = raw[name];
    return v && v.length > 0 ? v.join(' ') : def;
}

/** @param {Record<string, string[]>} raw */
export function resolveOptions(raw) {
    const width = Math.max(16, Math.round(num(raw, 'width', 1280)));
    const height = Math.max(16, Math.round(num(raw, 'height', Math.round(width * 0.72))));
    const fog = vec(raw, 'fog', [14, 70]);
    return {
        width,
        height,
        out: str(raw, 'out', 'tools/lens/out/lens.png'),
        ior: num(raw, 'ior', 1.52),
        dispersion: flag(raw, 'xor-only') ? 0 : num(raw, 'dispersion', 0.012),
        samples: Math.max(1, Math.round(num(raw, 'samples', 3))),
        fov: num(raw, 'fov', 45),
        cell: num(raw, 'cell', 0.18),
        xorOnly: flag(raw, 'xor-only'),
        lod: num(raw, 'lod', 12),
        lodMax: Math.max(0, Math.round(num(raw, 'lod-max', 4))),
        bounces: Math.max(1, Math.round(num(raw, 'bounces', 12))),
        fogStart: fog[0],
        fogEnd: fog[1],
        eye: vec(raw, 'eye', [0, 1.9, 4.2]),
        look: vec(raw, 'look', [0, 0.85, 0]),
        sunAz: num(raw, 'sun', 135),
        sunEl: num(raw, 'sun-el', 25),
        seed: Math.max(0, Math.round(num(raw, 'seed', 7))),
        quiet: flag(raw, 'quiet'),
    };
}

// ---------------------------------------------------------------- векторы

/** @type {(x:number,y:number,z:number)=>[number,number,number]} */
const V = (x, y, z) => [x, y, z];
const add = (a, b) => V(a[0] + b[0], a[1] + b[1], a[2] + b[2]);
const sub = (a, b) => V(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const mul = (a, k) => V(a[0] * k, a[1] * k, a[2] * k);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => V(a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]);
const length = (a) => Math.sqrt(dot(a, a));
/** @param {[number,number,number]} a */
function norm(a) {
    const l = length(a) || 1;
    return V(a[0] / l, a[1] / l, a[2] / l);
}
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const frac = (x) => x - Math.floor(x);

// ---------------------------------------------------------------- оптика

/**
 * Преломление по Снеллиусу. n — нормаль границы, направленная навстречу лучу
 * (dot(n, d) < 0), eta = n1 / n2.
 * @param {[number,number,number]} d направление луча (единичное)
 * @param {[number,number,number]} n нормаль навстречу лучу
 * @param {number} eta отношение показателей преломления n1/n2
 * @returns {[number,number,number]|null} null — полное внутреннее отражение
 */
export function refract(d, n, eta) {
    const cosi = -dot(n, d);
    const k = 1 - eta * eta * (1 - cosi * cosi);
    if (k < 0) return null;
    return norm(add(mul(d, eta), mul(n, eta * cosi - Math.sqrt(k))));
}

/** Зеркальное отражение от границы с нормалью n. */
export function reflect(d, n) {
    return sub(d, mul(n, 2 * dot(d, n)));
}

/**
 * Пересечение луча o + t*d (t > 0) со сферой (c, r).
 * @returns {number|null} t ближайшей точки входа или null
 */
export function sphereHit(o, d, c, r) {
    const oc = sub(o, c);
    const b = dot(oc, d);
    const cq = dot(oc, oc) - r * r;
    const disc = b * b - cq;
    if (disc < 0) return null;
    const sq = Math.sqrt(disc);
    const t1 = -b - sq;
    if (t1 > 1e-9) return t1;
    const t2 = -b + sq;
    return t2 > 1e-9 ? t2 : null;                  // начало луча внутри шара
}

// ---------------------------------------------------------------- сцена

const GOLDEN = 0.6180339887498949;
const SKY_ZENITH = V(0.16, 0.40, 0.84);
const SKY_HORIZON = V(0.78, 0.87, 0.97);
const MAX_FOOT = 40;                               // предельный размер пятна пикселя на полу
const MIP_BLOCKS = 8;                              // сколько блоков 2^k усреднять по одной оси

/** Цвет клетки палитры по индексу XOR-мозаики. */
function hsv(/** @type {number} */ h, /** @type {number} */ s, /** @type {number} */ v) {
    const i = Math.floor(h * 6);
    const f = h * 6 - i;
    const p = v * (1 - s);
    const q = v * (1 - f * s);
    const t = v * (1 - (1 - f) * s);
    switch (i % 6) {
        case 0: return V(v, t, p);
        case 1: return V(q, v, p);
        case 2: return V(p, v, t);
        case 3: return V(p, q, v);
        case 4: return V(t, p, v);
        default: return V(v, p, q);
    }
}

/**
 * Сцена: шар радиусом R касается плоскости y = 0, пол — XOR-мозаика.
 * @param {ReturnType<typeof resolveOptions>} o
 */
function createScene(o) {
    const R = 1;
    const CENTER = V(0, R, 0);
    const GROUND_Y = 0;
    const EPS = 1e-6;
    const CELL = o.cell;
    const EYE = V(o.eye[0], o.eye[1], o.eye[2]);
    const LOOK = V(o.look[0], o.look[1], o.look[2]);
    const az = o.sunAz * Math.PI / 180;
    const el = o.sunEl * Math.PI / 180;
    const SUN = norm(V(Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az)));
    const SUN_XZ = norm(V(SUN[0], 0, SUN[2]));

    /** Небо: градиент к зениту плюс лёгкая светлость в сторону солнца (без диска). */
    function grayOf(/** @type {[number,number,number]} */ c) {
        const g = (c[0] + c[1] + c[2]) / 3;
        return V(g, g, g);
    }

    function sky(/** @type {[number,number,number]} */ d) {
        const t = clamp01(d[1] + 0.06);
        const glow = Math.pow(Math.max(0, dot(norm(V(d[0], 0, d[2])), SUN_XZ)), 3) * 0.10;
        const warm = o.xorOnly ? glow : [glow, glow * 0.95, glow * 0.8];
        const zen = o.xorOnly ? grayOf(SKY_ZENITH) : SKY_ZENITH;
        const hor = o.xorOnly ? grayOf(SKY_HORIZON) : SKY_HORIZON;
        const add3 = (/** @type {number} */ a, /** @type {number} */ b, /** @type {number} */ k) =>
            a + (b - a) * t + (Array.isArray(warm) ? warm[k] : warm);
        return V(add3(hor[0], zen[0], 0), add3(hor[1], zen[1], 1), add3(hor[2], zen[2], 2));
    }


    /** Цвет клетки (ix, iz) — индекс цвета берётся из ix ^ iz. */
    /** Цвет по индексу XOR-мозаики (ix ^ iz). */
    function palette(/** @type {number} */ x) {
        if (o.xorOnly) {
            const g = 0.22 + 0.72 * frac(x * 0.055);
            return V(g, g, g);
        }
        const hue = frac(x * GOLDEN);
        const sat = 0.52 + 0.38 * frac(x * 0.137 + 0.31);
        const val = 0.96 - 0.14 * frac(x * 0.419);
        return hsv(hue, sat, val);
    }

    function cellColor(/** @type {number} */ ix, /** @type {number} */ iz) {
        return palette(ix ^ iz);
    }

    /** Клетка с внутренней шахматкой — фактура, а не плоские пятна. */
    function cellFine(/** @type {[number,number,number]} */ p, /** @type {number} */ ix, /** @type {number} */ iz) {
        if (o.xorOnly) return cellColor(ix, iz);
        const fx = Math.floor(p[0] / (CELL / 4));
        const fz = Math.floor(p[2] / (CELL / 4));
        const shade = ((fx ^ fz) & 1) === 1 ? 0.9 : 1;
        const c = cellColor(ix, iz);
        return V(c[0] * shade, c[1] * shade, c[2] * shade);
    }

    /** Степень укрупнения клетки для данного расстояния (1, 2, 4, 8, 16). */
    function lodLevel(/** @type {number} */ dist) {
        if (o.lod <= 0) return 0;
        const l = Math.floor(Math.log2(Math.max(1, dist) / o.lod));
        return Math.min(o.lodMax, Math.max(0, l));
    }

    /**
     * Среднее палитры по выровненному блоку 2^k × 2^k клеток (k ≥ 1).
     * Индекс XOR-палитры = ix ^ iz, а для блока со сдвигом (a, b)
     * ix ^ iz = ((a ^ b) << k) | t, где t пробегает [0, 2^k) ровно 2^k раз.
     * Значит среднее зависит только от (a ^ b) и k — считаем один раз и кэшируем.
     */
    const mipCache = /** @type {Map<number, [number, number, number]>[]} */ ([]);
    function mipAvg(/** @type {number} */ a, /** @type {number} */ b, /** @type {number} */ k) {
        let cache = mipCache[k];
        if (!cache) cache = mipCache[k] = new Map();
        const key = a ^ b;
        const hit = cache.get(key);
        if (hit) return hit;
        const n = 1 << k;
        const base = key * n;
        const acc = V(0, 0, 0);
        for (let t = 0; t < n; t++) {
            const c = palette(base + t);
            acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2];
        }
        const avg = mul(acc, 1 / n);
        cache.set(key, avg);
        return avg;
    }

    /**
     * Цвет пола с учётом площади, которую пиксель занимает на поверхности:
     * вдали клетки мельче пикселя и без усреднения по площади дают муар.
     * hx, hz — полуразмеры пятна пикселя на полу.
     *
     * Пятно меньше клетки — берём саму клетку (с шахматкой). Иначе подбираем
     * уровень k, при котором пятно укладывается в несколько блоков по 2^k
     * клеток, и усредняем по всем перекрытым блокам, взвешивая по площади
     * перекрытия: никаких «пропусков» клеток, поэтому ни муара, ни шума.
     */
    function floorColorAt(
        /** @type {[number,number,number]} */ p,
        /** @type {number} */ hx,
        /** @type {number} */ hz,
        /** @type {number} */ dist,
    ) {
        const ix = Math.floor(p[0] / CELL);
        const iz = Math.floor(p[2] / CELL);
        if (hx < CELL * 0.35 && hz < CELL * 0.35) return cellFine(p, ix, iz);

        const x0 = p[0] - hx, x1 = p[0] + hx, z0 = p[2] - hz, z1 = p[2] + hz;
        const nx = Math.floor(x1 / CELL) - Math.floor(x0 / CELL) + 1;
        const nz = Math.floor(z1 / CELL) - Math.floor(z0 / CELL) + 1;

        let k = 0;
        while ((nx >> (k + 1)) > MIP_BLOCKS || (nz >> (k + 1)) > MIP_BLOCKS) k++;
        k = Math.max(k, lodLevel(dist));
        if (k > o.lodMax) k = o.lodMax;

        const n = 1 << k;
        const b0 = Math.floor(Math.floor(x0 / CELL) / n), b1 = Math.floor(Math.floor(x1 / CELL) / n);
        const c0 = Math.floor(Math.floor(z0 / CELL) / n), c1 = Math.floor(Math.floor(z1 / CELL) / n);

        let r = 0, g = 0, b = 0, wsum = 0;
        for (let bi = b0; bi <= b1; bi++) {
            const ox = Math.min(x1, (bi + 1) * n * CELL) - Math.max(x0, bi * n * CELL);
            if (ox <= 0) continue;
            for (let bj = c0; bj <= c1; bj++) {
                const oz = Math.min(z1, (bj + 1) * n * CELL) - Math.max(z0, bj * n * CELL);
                if (oz <= 0) continue;
                const w = ox * oz;
                const c = k === 0 ? cellColor(bi, bj) : mipAvg(bi, bj, k);
                r += c[0] * w; g += c[1] * w; b += c[2] * w; wsum += w;
            }
        }
        if (wsum <= 1e-12) return cellFine(p, ix, iz);
        return V(r / wsum, g / wsum, b / wsum);
    }

    /** Дымка: пол у горизонта растворяется в небе. */
    // дальняя дымка: в --xor-only — нейтральная (серая), иначе кадр краснеет вдали
    const HAZE = o.xorOnly
        ? (() => { const l = (SKY_HORIZON[0] + SKY_HORIZON[1] + SKY_HORIZON[2]) / 3; return V(l, l, l); })()
        : SKY_HORIZON;

    function fog(/** @type {[number,number,number]} */ c, /** @type {number} */ dist) {
        if (o.fogEnd <= o.fogStart) return c;
        const t = clamp01((dist - o.fogStart) / (o.fogEnd - o.fogStart));
        const k = t * t * (3 - 2 * t);
        const h = o.xorOnly ? grayOf(SKY_HORIZON) : SKY_HORIZON;
        return V(c[0] + (h[0] - c[0]) * k, c[1] + (h[1] - c[1]) * k, c[2] + (h[2] - c[2]) * k);
    }


    /**
     * Луч: преломления на входе/выходе шара, полное внутреннее отражение —
     * отражение внутри шара, дальше пол или небо.
     * @param {[number,number,number]} dir @param {number} iorV @param {number} pixU @param {number} pixV
     */
    function trace(dir, iorV, pixU, pixV) {
        let origin = EYE;
        let d = dir;
        let inside = false;
        let traveled = 0;

        for (let bounce = 0; bounce < o.bounces; bounce++) {
            const ts = sphereHit(origin, d, CENTER, R);
            const tg = inside || d[1] >= 0 ? null : (GROUND_Y - origin[1]) / d[1];

            if (ts !== null && (tg === null || ts < tg)) {
                const p = add(origin, mul(d, ts));
                const outward = norm(sub(p, CENTER));
                const n = inside ? mul(outward, -1) : outward;   // нормаль навстречу лучу
                const eta = inside ? iorV : 1 / iorV;            // n1/n2
                traveled += ts;
                const r = refract(d, n, eta);
                if (r === null) {                                // полное внутреннее отражение
                    d = reflect(d, n);
                    origin = add(p, mul(d, EPS));
                    continue;
                }
                d = r;
                origin = add(p, mul(d, EPS));
                inside = !inside;
                continue;
            }

            if (tg !== null) {
                const p = add(origin, mul(d, tg));
                traveled += tg;
                const grazing = Math.max(Math.abs(d[1]), 1e-3);
                const hx = Math.min(traveled * pixU / grazing, MAX_FOOT);
                const hz = Math.min(traveled * pixV / grazing, MAX_FOOT);
                return fog(floorColorAt(p, hx, hz, traveled), traveled);
            }

            return sky(d);
        }
        return sky(d);
    }

    return { trace, sky, floorColorAt, cellColor, palette, mipAvg, lodLevel, EYE, LOOK, CENTER, R };
}

// ---------------------------------------------------------------- рендер

/**
 * Отрендерить сцену.
 * @param {Partial<ReturnType<typeof resolveOptions>>=} partial
 * @returns {{width:number, height:number, rgb:Buffer}} rgb — 3 байта на пиксель, строками
 */
export function renderScene(partial) {
    const o = { ...resolveOptions({}), ...partial };
    if (o.xorOnly) o.dispersion = 0;   // серая мозаика + дисперсия = цветной муар
    const W = o.width, H = o.height;
    const scene = createScene(o);

    const forward = norm(sub(scene.LOOK, scene.EYE));
    const right = norm(cross(forward, V(0, 1, 0)));
    const up = cross(right, forward);
    const halfH = Math.tan((o.fov * Math.PI) / 360);
    const aspect = W / H;
    const halfW = halfH * aspect;                  // половина кадра по горизонтали
    const pixU = (2 * halfW) / W;                  // угол пикселя по горизонтали, рад
    const pixV = (2 * halfH) / H;                  // ... и по вертикали

    // детерминированный шум для сглаживания
    let rngState = (o.seed * 2654435761) >>> 0;
    const rnd = () => {
        rngState = (rngState * 1664525 + 1013904223) >>> 0;
        return rngState / 4294967296;
    };

    /** Показатели преломления для R, G, B (дисперсия — разброс по каналам). */
    const iors = o.dispersion > 0
        ? [o.ior - o.dispersion, o.ior, o.ior + o.dispersion]
        : [o.ior, o.ior, o.ior];

    const img = Buffer.alloc(W * H * 3);
    const started = Date.now();
    let nextReport = 0;

    for (let y = 0; y < H; y++) {
        const v = 1 - (2 * (y + 0.5)) / H;
        for (let x = 0; x < W; x++) {
            const u = (2 * (x + 0.5)) / W - 1;
            const acc = [0, 0, 0];
            for (let s = 0; s < o.samples; s++) {
                // джиттер — в пределах одного пикселя (u,v нормированы на -1..1)
                const jx = o.samples > 1 ? (rnd() - 0.5) * (2 / W) : 0;
                const jy = o.samples > 1 ? (rnd() - 0.5) * (2 / H) : 0;
                const dir = norm(add(add(forward, mul(right, (u + jx) * halfW)), mul(up, (v + jy) * halfH)));
                for (let ch = 0; ch < 3; ch++) {
                    const c = scene.trace(dir, iors[ch], pixU, pixV);
                    acc[ch] += c[ch];
                }
            }
            const k = (y * W + x) * 3;
            for (let ch = 0; ch < 3; ch++) {
                const c = acc[ch] / o.samples;
                img[k + ch] = Math.round(clamp01(c) * 255);
            }
        }
        if (!o.quiet && H * 0.1 <= y + 1 && y + 1 >= nextReport) {
            nextReport = y + 1 + Math.floor(H / 10);
            process.stderr.write(`  рендер ${Math.floor(((y + 1) / H) * 100)}%\n`);
        }
    }

    if (!o.quiet) {
        process.stderr.write(`lens: ${W}×${H}, ior=${o.ior}, dispersion=${o.dispersion}, ` +
            `samples=${o.samples}, cell=${o.cell} → ${o.out}, за ${(Date.now() - started) / 1000} с\n`);
    }
    return { width: W, height: H, rgb: img };
}

// ---------------------------------------------------------------- PNG

const CRC_TABLE = (() => {
    const table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c;
    }
    return table;
})();

/** @param {Buffer} buf */
function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

/** @param {string} type @param {Buffer} data */
function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, crc]);
}

/** @param {number} w @param {number} h @param {Buffer} rgb */
export function encodePNG(w, h, rgb) {
    const raw = Buffer.alloc((w * 3 + 1) * h);
    let pos = 0;
    for (let y = 0; y < h; y++) {
        raw[pos++] = 0;                              // filter: none
        rgb.copy(raw, pos, y * w * 3, (y + 1) * w * 3);
        pos += w * 3;
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        chunk('IDAT', deflateSync(raw, { level: 9 })),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

/**
 * Файл для кадра. Если --out — существующая папка или путь с косой чертой на конце,
 * берём имя по умолчанию: это спасает от EISDIR при `--out=.` / `--out=out/`.
 * @param {string} out @returns {string}
 */
export function resolveOutPath(out) {
    const clean = String(out ?? '').trim();
    if (!clean) return 'lens.png';
    if (clean.endsWith('/') || clean.endsWith(path.sep)) return path.join(clean, 'lens.png');
    try {
        if (statSync(clean).isDirectory()) return path.join(clean, 'lens.png');
    } catch {
        /* файла/папки нет — считаем это файлом */
    }
    return clean;
}

const USAGE = 'lens: node tools/lens/lens.js [--width 1280] [--height 922] [--out файл.png или папка] ' +
    '[--ior 1.52] [--dispersion 0.012] [--samples 3] [--fov 45] [--cell 0.18] ' +
    '[--eye 0 1.9 4.2] [--look 0 0.85 0] [--sun 135] [--sun-el 25] [--bounces 12] ' +
    '[--lod 12] [--fog 14 70] [--seed 7] [--xor-only] [--quiet]';

const SELF = fileURLToPath(import.meta.url);
const IS_MAIN = process.argv[1] ? path.resolve(process.argv[1]) === SELF : false;

if (IS_MAIN) {
    const raw = parseArgs(process.argv.slice(2));
    if (flag(raw, 'help')) {
        process.stdout.write(USAGE + '\n');
        process.exit(0);
    }
    const opts = resolveOptions(raw);
    opts.out = resolveOutPath(opts.out);
    const { width, height, rgb } = renderScene(opts);
    mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
    writeFileSync(opts.out, encodePNG(width, height, rgb));
}
