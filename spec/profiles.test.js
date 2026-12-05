// Профили (lib/app/profiles.js): отличия от базовых storage/*.json, клонирование, проверка
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ROOT } from '../config.js';
import { BASE_SLUG, Profiles, applyTools, diffPatch, diffTools, mergePatch } from '../lib/app/profiles.js';
import { tmpDir } from './helpers/tmp.js';

function setup(t) {
    const dir = tmpDir(t, 'locai-profiles-');
    const storage = path.join(dir, 'storage');
    fs.mkdirSync(storage);
    for (const f of ['config.json', 'llm.json', 'docker.json', 'tool.json']) {
        fs.copyFileSync(path.join(ROOT, 'storage', f), path.join(storage, f));
    }
    return { storage, profiles: new Profiles({ storageDir: storage, buildDir: path.join(dir, 'build') }) };
}

test('mergePatch / diffPatch: объекты сливаются, null удаляет, массивы целиком; diff ∘ merge = цель', () => {
    const base = { a: 1, b: { c: 2, d: [1, 2] }, e: 'x' };
    const target = { a: 1, b: { c: 3, d: [1] }, f: true };
    const patch = diffPatch(base, target);
    assert.deepEqual(patch, { e: null, b: { c: 3, d: [1] }, f: true });
    assert.deepEqual(mergePatch(base, patch), target);
    assert.equal(diffPatch(base, structuredClone(base)), undefined);
});

test('diffTools / applyTools: изменения по имени, новые в конце, null — удалить', () => {
    const base = [{ name: 'a', description: 'A', params: { p: { type: 'string' } } }, { name: 'b', description: 'B' }];
    const target = [{ name: 'a', description: 'A2', params: {} }, { name: 'c', description: 'C' }];
    const patch = diffTools(base, target);
    assert.deepEqual(patch, { b: null, a: { description: 'A2', params: { p: null } }, c: { name: 'c', description: 'C' } });
    assert.deepEqual(applyTools(base, patch), target);
});

test('профиль: клон базового без отличий — пустая папка; правки — только отличия в файлах тех же имён', (t) => {
    const { profiles } = setup(t);
    assert.deepEqual(profiles.list().map((p) => [p.slug, p.readonly]), [[BASE_SLUG, true]]);
    assert.equal(profiles.clone(BASE_SLUG, 'review'), 'review');
    assert.deepEqual(fs.readdirSync(path.join(profiles.profilesDir, 'review')), []);
    const data = profiles.load('review');
    data.config.model = 'ollama';
    data.config.reasoning = 'low';
    data.docker.profiles.php.memory = '2g';
    data.prompts.parts.tools = 'Свои правила.';
    data.tools = data.tools.filter((x) => x.name !== 'search');
    data.tools.find((x) => x.name === 'read_file').description = 'Прочитать файл целиком';
    data.tools.push({ name: 'git_log', description: 'Журнал git', command: ['git', 'log', '-n', '{n}'], params: { n: { type: 'integer', required: true } } });
    assert.throws(() => profiles.save('review', data), /git_log»: Программа «git» не в списке разрешённых/);
    data.tools.at(-1).command = ['cat', '{path}'];
    data.tools.at(-1).params = { path: { type: 'path', required: true } };
    profiles.save('review', data);
    const dir = path.join(profiles.profilesDir, 'review');
    const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    assert.deepEqual(fs.readdirSync(dir).sort(), ['config.json', 'docker.json', 'prompts.json', 'tool.json']);
    assert.deepEqual(read('config.json'), { model: 'ollama', reasoning: 'low' });
    assert.deepEqual(read('docker.json'), { profiles: { php: { memory: '2g' } } });
    assert.deepEqual(read('prompts.json'), { parts: { tools: 'Свои правила.' } });
    assert.deepEqual(Object.keys(read('tool.json').tools).sort(), ['git_log', 'read_file', 'search']);
    assert.equal(read('tool.json').tools.search, null);

    // клон своего — та же сборка; удаление
    profiles.clone('review', 'review-2');
    assert.deepEqual(profiles.load('review-2'), profiles.load('review'));
    profiles.remove('review-2');
    assert.deepEqual(profiles.list().map((p) => p.slug), [BASE_SLUG, 'review']);

    // вернули как в базе — файлы с отличиями исчезают
    profiles.save('review', profiles.load(BASE_SLUG));
    assert.deepEqual(fs.readdirSync(dir), []);
});

test('профиль: проверки и запреты', (t) => {
    const { profiles } = setup(t);
    assert.throws(() => profiles.save(BASE_SLUG, profiles.load(BASE_SLUG)), /Базовый профиль — это файлы storage/);
    assert.throws(() => profiles.clone(BASE_SLUG, 'Плохое имя'), /латиница/);
    profiles.clone(BASE_SLUG, 'x');
    assert.throws(() => profiles.clone(BASE_SLUG, 'x'), /уже есть/);
    assert.throws(() => profiles.remove(BASE_SLUG), /удалить нельзя/);
    const bad = profiles.load('x');
    bad.config.model = 'nope';
    bad.config.vision_model = 'ollama';
    bad.config.reasoning = 'max';
    bad.docker.default_profile = 'nope';
    bad.prompts.prompt = ' ';
    bad.tools.push({ ...bad.tools[0] });
    assert.throws(() => profiles.save('x', bad), (e) => {
        for (const re of [/Модель: нет «nope»/, /модель «ollama» не понимает картинки/, /Рассуждения: «max»/, /Песочница: нет профиля «nope»/,
            /Главный системный промпт: пустой/, /имя повторяется/]) assert.match(e.message, re);
        return true;
    });
});
