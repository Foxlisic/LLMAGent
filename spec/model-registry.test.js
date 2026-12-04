import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { LlmError, ModelRegistry } from '../lib/llm/index.js';
import { tmpDir } from './helpers/tmp.js';

const MODELS = {
    models: {
        local: { base_url: 'http://127.0.0.1:8081', model: 'qwen', context_tokens: 64000, options: { temperature: 0.6 } },
        cloud: { base_url: 'https://api.example.com', model: 'big', api_key_env: 'CLOUD_KEY', timeout: 300, proxy: 'socks5h://h:1080', stream: false, headers: { 'X-A': 'b' } },
        inline: { base_url: 'http://h', api_key: 'in-file' },
    },
};

/** @param {import('node:test').TestContext} t */
function setup(t, models = MODELS, selected = null) {
    const dir = tmpDir(t);
    const llm = path.join(dir, 'llm.json');
    const cfg = path.join(dir, 'config.json');
    fs.writeFileSync(llm, JSON.stringify(models));
    if (selected !== null) {
        fs.writeFileSync(cfg, JSON.stringify(selected));
    }
    return { dir, llm, cfg };
}

test('selected(): из config.json, иначе первая модель', (t) => {
    const a = setup(t);
    assert.equal(new ModelRegistry(a.llm, a.cfg, {}).selected(), 'local');
    const b = setup(t, MODELS, { model: 'inline' });
    assert.equal(new ModelRegistry(b.llm, b.cfg, {}).selected(), 'inline');
    const c = setup(t, MODELS, { model: 'нет-такой' });
    assert.equal(new ModelRegistry(c.llm, c.cfg, {}).selected(), 'local');
});

test('select(): атомарная запись, другие поля config.json сохраняются', (t) => {
    const s = setup(t, MODELS, { model: 'local', other: 42 });
    const reg = new ModelRegistry(s.llm, s.cfg, {});
    reg.select('cloud');
    assert.deepEqual(JSON.parse(fs.readFileSync(s.cfg, 'utf8')), { model: 'cloud', other: 42 });
    assert.ok(!fs.existsSync(s.cfg + '.tmp'));
    assert.throws(() => reg.select('nope'), /Нет модели «nope» в llm\.json\. Есть: local, cloud, inline/);
});

test('apply(): поля модели поверх общих настроек', (t) => {
    const s = setup(t);
    const reg = new ModelRegistry(s.llm, s.cfg, { CLOUD_KEY: 'sk-1' });
    const base = { timeout: 600, connect_timeout: 5, context_tokens: 128000, proxy: 'socks5h://cfg:1' };

    const local = reg.apply(base);
    assert.equal(local.llm, 'local');
    assert.equal(local.model, 'qwen');
    assert.equal(local.api_key, null);
    assert.equal(local.stream, true);
    assert.equal(local.context_tokens, 64000);
    assert.equal(local.timeout, 600);
    assert.equal(local.proxy, 'socks5h://cfg:1', 'proxy из config — если у модели нет своего');
    assert.deepEqual(local.options, { temperature: 0.6 });

    const cloud = reg.apply(base, 'cloud');
    assert.equal(cloud.api_key, 'sk-1');
    assert.equal(cloud.timeout, 300);
    assert.equal(cloud.stream, false);
    assert.equal(cloud.proxy, 'socks5h://h:1080');
    assert.deepEqual(cloud.headers, { 'X-A': 'b' });
    assert.equal(base.llm, undefined, 'исходный объект настроек не меняется');

    assert.equal(reg.apply(base, 'inline').api_key, 'in-file');
});

test('apply(): переменные LOCAI_* важнее всего', (t) => {
    const s = setup(t);
    const env = { LOCAI_BASE_URL: 'http://env:1', LOCAI_MODEL: 'env-model', LOCAI_API_KEY: 'env-key', LOCAI_PROXY: 'socks5://p:2' };
    const out = new ModelRegistry(s.llm, s.cfg, env).apply({ proxy: '' }, 'cloud');
    assert.equal(out.base_url, 'http://env:1');
    assert.equal(out.model, 'env-model');
    assert.equal(out.api_key, 'env-key');
    assert.equal(out.proxy, 'socks5://p:2');
});

test('apply(): нет ключа в переменной — ошибка с её именем', (t) => {
    const s = setup(t);
    assert.throws(() => new ModelRegistry(s.llm, s.cfg, {}).apply({}, 'cloud'),
        (e) => e instanceof LlmError && e.message === 'Для модели «cloud» нужен ключ: задайте переменную окружения CLOUD_KEY');
    assert.doesNotThrow(() => new ModelRegistry(s.llm, s.cfg, { LOCAI_API_KEY: 'x' }).apply({}, 'cloud'));
});

test('проверка llm.json', (t) => {
    const bad = (models) => {
        const s = setup(t, models);
        return () => new ModelRegistry(s.llm, s.cfg, {});
    };
    assert.throws(bad({}), /ожидается JSON вида/);
    assert.throws(bad({ models: {} }), /ожидается JSON вида/);
    assert.throws(bad({ models: { a: { model: 'x' } } }), /у модели «a» нет base_url/);
    assert.throws(bad({ models: { a: { base_url: 'h', api: 'anthropic' } } }), /протокол «anthropic» не поддерживается/);
    assert.throws(bad({ models: { a: { base_url: 'h', proxy: 5 } } }), /proxy — строка/);
    const s = setup(t);
    fs.writeFileSync(s.cfg, '{oops');
    assert.throws(() => new ModelRegistry(s.llm, s.cfg, {}).selected(), /неверный JSON/);
});

test('N3: reasoning_effort и reasoning_budget_tokens модели → настройки клиента; неверные — ошибка с именем модели', (t) => {
    const s = setup(t, { models: {
        thinking: { base_url: 'http://h', reasoning_effort: 'LOW', reasoning_budget_tokens: 2048 },
        plain: { base_url: 'http://h' },
        bad: { base_url: 'http://h', reasoning_effort: 'turbo' },
        badBudget: { base_url: 'http://h', reasoning_budget_tokens: -1 },
        zero: { base_url: 'http://h', reasoning_effort: 'none', reasoning_budget_tokens: 0 },
    } });
    const reg = new ModelRegistry(s.llm, s.cfg, {});
    const c = reg.apply({}, 'thinking');
    assert.deepEqual([c.reasoning_effort, c.reasoning_budget_tokens], ['low', 2048], 'уровень приводится к нижнему регистру');
    const p = reg.apply({}, 'plain');
    assert.ok(!('reasoning_effort' in p) && !('reasoning_budget_tokens' in p), 'не задано — в запрос не идёт, решает сервер');
    assert.deepEqual([reg.apply({}, 'zero').reasoning_effort, 'reasoning_budget_tokens' in reg.apply({}, 'zero')], ['none', false]);
    assert.throws(() => reg.apply({}, 'bad'), (e) => e instanceof LlmError && /модель «bad»: уровень рассуждений «turbo» неизвестен\. Можно: none, minimal, low, medium, high, xhigh/.test(e.message));
    assert.throws(() => reg.apply({}, 'badBudget'), /модель «badBudget»: reasoning_budget_tokens — целое число ≥ 0, а не -1/);
});
