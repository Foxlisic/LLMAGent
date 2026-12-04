import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LlmError, Response } from '../lib/llm/index.js';

test('Response.fromCompletion: текст, размышления, вызовы, usage', () => {
    const call = { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } };
    const r = Response.fromCompletion({
        choices: [{ message: { content: 'Привет', reasoning_content: 'думаю', tool_calls: [call] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
    }, 1.5);
    assert.equal(r.content, 'Привет');
    assert.equal(r.reasoning, 'думаю');
    assert.equal(r.finishReason, 'tool_calls');
    assert.deepEqual(r.toolCalls, [call]);
    assert.equal(r.usage.completion_tokens, 2);
    assert.equal(r.seconds, 1.5);
    assert.ok(r.hasToolCalls());
    assert.ok(Object.isFrozen(r));
});

test('Response: reasoning вместо reasoning_content, пустой content', () => {
    const r = Response.fromCompletion({ choices: [{ message: { content: null, reasoning: 'r' } }] });
    assert.equal(r.content, '');
    assert.equal(r.reasoning, 'r');
    assert.equal(r.finishReason, null);
    assert.deepEqual(r.usage, {});
});

test('Response.toMessage: размышления не попадают в историю', () => {
    const plain = new Response({ content: 'ответ', reasoning: 'долго думал' });
    assert.deepEqual(plain.toMessage(), { role: 'assistant', content: 'ответ' });
    const call = { id: 'x', type: 'function', function: { name: 'n', arguments: '{}' } };
    assert.deepEqual(new Response({ toolCalls: [call] }).toMessage(), { role: 'assistant', content: '', tool_calls: [call] });
});

test('Response.fromCompletion: нет choices — ошибка', () => {
    assert.throws(() => Response.fromCompletion({}), LlmError);
    assert.throws(() => Response.fromCompletion({ choices: [] }), /нет choices/);
});
