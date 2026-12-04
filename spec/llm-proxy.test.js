import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LlmError, isLocalAddress, mask, parseProxy, usesProxy } from '../lib/llm/index.js';

test('parseProxy: форматы и значения по умолчанию', () => {
    assert.equal(parseProxy(''), null);
    assert.equal(parseProxy('none'), null);
    assert.equal(parseProxy('OFF'), null);
    assert.equal(parseProxy(null), null);
    assert.equal(parseProxy(123), null);

    const bare = parseProxy('10.0.0.5:9050');
    assert.equal(bare?.url, 'socks5h://10.0.0.5:9050', 'без схемы — socks5h (DNS через прокси)');
    assert.equal(bare?.local, false);

    assert.equal(parseProxy('proxy.lan')?.url, 'socks5h://proxy.lan:1080', 'порт по умолчанию 1080');
    assert.equal(parseProxy('socks5://127.0.0.1:1080')?.url, 'socks5://127.0.0.1:1080');
    assert.equal(parseProxy('socks5://127.0.0.1:1080')?.local, true);
    assert.equal(parseProxy('socks5h://[::1]:1080')?.url, 'socks5h://[::1]:1080');
});

test('parseProxy: логин и пароль — в url, но не в тексте для показа', () => {
    const p = parseProxy('socks5h://user:s3cr%40t@proxy.lan:1081');
    assert.equal(p?.url, 'socks5h://user:s3cr%40t@proxy.lan:1081');
    assert.equal(p?.shown, 'socks5h://user:***@proxy.lan:1081');
    assert.ok(!p?.shown.includes('s3cr'));
});

test('parseProxy: только socks5, порт в пределах', () => {
    assert.throws(() => parseProxy('http://proxy:3128'), (e) => e instanceof LlmError && /только socks5/.test(e.message));
    assert.throws(() => parseProxy('socks4://proxy:1080'), LlmError);
    assert.throws(() => parseProxy('socks5://user:pw@proxy:99999'), (e) => !e.message.includes(':pw@'), 'пароль не попадает в ошибку');
});

test('usesProxy: удалённый прокси не используется для локального сервера модели', () => {
    const remote = parseProxy('socks5h://10.0.0.5:9050');
    const local = parseProxy('127.0.0.1:1080');
    assert.equal(usesProxy(remote, 'http://127.0.0.1:8081'), false);
    assert.equal(usesProxy(remote, 'http://localhost:8081'), false);
    assert.equal(usesProxy(remote, 'https://api.openai.com'), true);
    assert.equal(usesProxy(local, 'http://127.0.0.1:8081'), true, 'локальный прокси (ssh -D) — для всех');
    assert.equal(usesProxy(null, 'https://api.openai.com'), false);
});

test('isLocalAddress и mask', () => {
    for (const h of ['localhost', '127.0.0.1', '127.5.5.5', '::1', '[::1]', '0.0.0.0']) {
        assert.ok(isLocalAddress(h), h);
    }
    assert.ok(!isLocalAddress('10.0.0.1'));
    assert.equal(mask('socks5://u:p@h:1'), 'socks5://u:***@h:1');
    assert.equal(mask('u:p@h:1'), 'u:***@h:1');
    assert.equal(mask('socks5://h:1'), 'socks5://h:1');
});
