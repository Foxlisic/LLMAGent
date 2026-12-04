// Эталоны того, что видит модель (тексты, описания инструментов, ответы, вызовы docker и т.п.).
// Эталон — spec/golden/<имя>.json. Первые эталоны записаны, когда Node-версия совпадала с PHP байт в байт
// (сверка шагов 20–25), — так защита от случайных изменений осталась и после удаления PHP.
//
// Изменили текст для модели намеренно → обновить эталоны и посмотреть их diff перед коммитом:
//   UPDATE_GOLDEN=1 npm test   (или make golden)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = fileURLToPath(new URL('../golden/', import.meta.url));

/**
 * Сравнить value с эталоном name (или записать его при UPDATE_GOLDEN=1).
 * value — то, что сериализуется в JSON (строки, числа, массивы, объекты); пути и случайные id — заменить заранее.
 * @param {string} name
 * @param {unknown} value
 */
export function golden(name, value) {
    const file = path.join(DIR, name + '.json');
    const json = JSON.stringify(value, null, 2) + '\n';
    if (process.env.UPDATE_GOLDEN === '1') {
        fs.mkdirSync(DIR, { recursive: true });
        fs.writeFileSync(file, json);
        return;
    }
    if (!fs.existsSync(file)) {
        assert.fail(`Нет эталона spec/golden/${name}.json — создать: UPDATE_GOLDEN=1 npm test`);
    }
    // по частям, чтобы сообщение об ошибке указывало, что именно разошлось
    const expected = JSON.parse(fs.readFileSync(file, 'utf8'));
    const actual = JSON.parse(json);
    if (Array.isArray(expected) && Array.isArray(actual)) {
        assert.equal(actual.length, expected.length, `${name}: другое число элементов`);
        actual.forEach((x, i) => assert.deepEqual(x, expected[i], `${name}[${i}] не совпадает с эталоном (намеренно? UPDATE_GOLDEN=1 npm test)`));
        return;
    }
    if (isObject(expected) && isObject(actual)) {
        assert.deepEqual(Object.keys(actual), Object.keys(expected), `${name}: другие ключи`);
        for (const k of Object.keys(expected)) {
            assert.deepEqual(actual[k], expected[k], `${name}.${k} не совпадает с эталоном (намеренно? UPDATE_GOLDEN=1 npm test)`);
        }
        return;
    }
    assert.deepEqual(actual, expected, `${name} не совпадает с эталоном`);
}

/** @param {unknown} v */
function isObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}
