import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ROOT, SETTINGS, SETTINGS_FILE, loadConfig, resolveSettings } from '../config.js';
import { ModelRegistry } from '../lib/llm/index.js';
import { tmpDir } from './helpers/tmp.js';

/** @param {import('node:test').TestContext} t @param {object} data */
function file(t, data) {
    const f = path.join(tmpDir(t), 'config.json');
    fs.writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data));
    return f;
}

test('storage/config.json проекта: все настройки на месте, значения = значения по умолчанию', () => {
    const data = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    assert.deepEqual(Object.keys(data), ['model', ...Object.keys(SETTINGS)], 'порядок как в схеме');
    for (const [k, s] of Object.entries(SETTINGS)) {
        assert.deepEqual(data[k], s.default, k);
    }
    const r = resolveSettings(SETTINGS_FILE, {});
    assert.ok(Object.values(r).every((x) => x.source !== 'по умолчанию' || x.value === null));
});

test('ключи loadConfig() совпадают с config.php (пока PHP-версия жива)', () => {
    const cfg = loadConfig();
    const php = fs.readFileSync(path.join(ROOT, 'config.php'), 'utf8');
    const top = [...php.matchAll(/^\s{4}'([a-z_]+)'\s*=>/gm)].map((m) => m[1]);
    assert.deepEqual([...top].sort(), Object.keys(cfg).sort());
    const pandoc = [...php.matchAll(/^\s{8}'([a-z_]+)'\s*=>/gm)].map((m) => m[1]);
    assert.deepEqual(pandoc.sort(), Object.keys(cfg.pandoc).sort());
});

test('значения из файла поверх значений по умолчанию; пути — от корня проекта', (t) => {
    const f = file(t, { model: 'x', timeout: 30, chat_fold_llm: false, pandoc_css: 'my/style.css', allowed_commands: ['rg'] });
    const c = loadConfig({ file: f, env: {} });
    assert.equal(c.timeout, 30);
    assert.equal(c.connect_timeout, 5, 'нет в файле — по умолчанию');
    assert.equal(c.chat_fold_llm, false);
    assert.deepEqual(c.allowed_commands, ['rg']);
    assert.equal(c.pandoc.css, path.join(ROOT, 'my/style.css'));
    assert.equal(c.config_file, f);
    assert.equal(c.llm_file, path.join(ROOT, 'storage/llm.json'));
    assert.equal(Object.hasOwn(c, 'model'), false, 'model — поле ModelRegistry, не настройка');
    assert.equal(loadConfig({ file: file(t, { pandoc_css: '' }), env: {} }).pandoc.css, '', 'пустой css — без стилей');
});

test('нет файла — все значения по умолчанию', (t) => {
    const c = loadConfig({ file: path.join(tmpDir(t), 'нет.json'), env: {} });
    assert.equal(c.timeout, 600);
    assert.equal(c.pandoc.mode, 'docker');
});

test('tools_root: файл > LOCAI_TOOLS_ROOT > текущая папка', (t) => {
    assert.equal(loadConfig({ file: file(t, { tools_root: '/srv/p' }), env: { LOCAI_TOOLS_ROOT: '/env' } }).tools_root, '/srv/p');
    const r = resolveSettings(file(t, {}), { LOCAI_TOOLS_ROOT: '/env' });
    assert.deepEqual(r.tools_root, { value: '/env', source: 'окружение' });
    assert.deepEqual(resolveSettings(file(t, {}), {}).tools_root, { value: process.cwd(), source: 'текущая папка' });
});

test('ошибки в файле: неизвестный ключ, тип, диапазон, перечисление — все сразу', (t) => {
    const f = file(t, { tmeout: 5, timeout: '600', context_fill: 1.5, pandoc_mode: 'podman', allowed_commands: ['rg', 1], chat_keep_turns: 2.5 });
    assert.throws(() => loadConfig({ file: f, env: {} }), (e) => {
        for (const part of ['неизвестная настройка «tmeout»', '«timeout»: ожидается число, а не "600"', '«context_fill»: от 0 до 1',
            '«pandoc_mode»: одно из: docker, host', '«allowed_commands»: ожидается массив строк', '«chat_keep_turns»: ожидается целое число',
            'node cli/locai.js config']) {
            assert.ok(e.message.includes(part), part + ' ← ' + e.message);
        }
        return true;
    });
    assert.throws(() => loadConfig({ file: file(t, '{oops'), env: {} }), /неверный JSON/);
    assert.throws(() => loadConfig({ file: file(t, '[1]'), env: {} }), /ожидается JSON-объект/);
});

test('llm use NAME сохраняет все настройки в config.json', (t) => {
    const dir = tmpDir(t);
    const llm = path.join(dir, 'llm.json');
    fs.writeFileSync(llm, JSON.stringify({ models: { a: { base_url: 'h' }, b: { base_url: 'h' } } }));
    const f = path.join(dir, 'config.json');
    fs.copyFileSync(SETTINGS_FILE, f);
    new ModelRegistry(llm, f, {}).select('b');
    const data = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.equal(data.model, 'b');
    assert.equal(data.timeout, 600);
    assert.doesNotThrow(() => loadConfig({ file: f, env: {} }));
});
