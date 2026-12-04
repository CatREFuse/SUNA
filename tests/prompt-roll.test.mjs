import test from 'node:test';
import assert from 'node:assert/strict';
import { renderPrompt, validatePrompt } from '../src/core/prompts.mjs';

test('each authored roll occurrence samples a fresh inclusive 1..100 integer', () => {
  const values = [1, 100, 37];
  assert.equal(renderPrompt('{{utils.roll}} / @{utils.roll} / {{ utils.roll }}', {}, { roll: () => values.shift() }).text, '1 / 100 / 37');
  assert.equal(values.length, 0);
  for (const invalid of [0, 101, 1.5, NaN]) assert.throws(() => renderPrompt('{{utils.roll}}', {}, { roll: () => invalid }), /1 至 100/);
  for (let i = 0; i < 200; i++) {
    const value = Number(renderPrompt('{{utils.roll}}').text);
    assert.ok(Number.isInteger(value) && value >= 1 && value <= 100);
  }
});

test('persona JSON resolves nested legacy rolls without changing saved persona or parsing other template expressions', () => {
  const persona = { dialogue: 'seed = @{utils.roll}; {{utils.roll}}; {{unknown}}' };
  const before = structuredClone(persona); let calls = 0;
  const text = renderPrompt('<persona>{{persona_mutable}}</persona>', { persona_mutable: persona }, { roll: () => ++calls }).text;
  assert.deepEqual(JSON.parse(text.slice(9, -10)), { dialogue: 'seed = 1; 2; {{unknown}}' });
  assert.deepEqual(persona, before);
});

test('literal roll references in user input, memory and external documents remain data', () => {
  let calls = 0;
  const text = renderPrompt('{{user_input}} {{work_memory}} {{recalled_memories}}', {
    user_input: '@{utils.roll}', work_memory: '{{utils.roll}}', recalled_memories: '@{utils.roll}',
  }, { roll: () => { calls++; return 50; } }).text;
  assert.equal(text, '@{utils.roll} {{utils.roll}} @{utils.roll}');
  assert.equal(calls, 0);
});

test('system bindings stay stable across turns while each user-side value is freshly sampled', () => {
  const render = value => {
    const bindings = [];
    const text = renderPrompt('{{persona_mutable}}', { persona_mutable: { dialogue: 'seed = @{utils.roll}' } }, { roll: () => value, rollBindings: bindings }).text;
    return { text, bindings };
  };
  const first = render(1), next = render(100);
  assert.equal(first.text, next.text);
  assert.deepEqual(first.bindings, [{ name: 'utils.roll.1', value: 1 }]);
  assert.deepEqual(next.bindings, [{ name: 'utils.roll.1', value: 100 }]);
  assert.doesNotMatch(first.text, /@\{|{{/);
});

test('disabled conditional blocks do not sample rolls; validation recognizes the builtin', () => {
  let calls = 0;
  assert.equal(renderPrompt('<x s-if="enabled == false">{{utils.roll}}</x>', { enabled: true }, { roll: () => { calls++; return 1; } }).text, '');
  assert.equal(calls, 0);
  assert.equal(validatePrompt('{{utils.roll}} @{utils.roll}').valid, true);
  assert.equal(validatePrompt('{{utils.missing}}').valid, false);
});

test('Web Crypto rejection sampling discards the biased tail and preserves both inclusive endpoints', t => {
  const words = [2 ** 32 - 1, 0, 99]; let calls = 0;
  t.mock.method(globalThis.crypto, 'getRandomValues', buffer => { buffer[0] = words[calls++]; return buffer; });
  assert.equal(renderPrompt('{{utils.roll}} {{utils.roll}}').text, '1 100');
  assert.equal(calls, 3);
});
