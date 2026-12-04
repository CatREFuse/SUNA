import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { removeLanguageRepetitionLimits } from '../src/core/prompt-style-rules.mjs';
import { loadR601Config } from '../src/core/r601-config.mjs';

test('active defaults retire style cooldowns while preserving delivery, evidence and source contracts', () => {
  const config = loadR601Config();
  const entries = config.entries;
  const system = entries.find(e => e.scope === 'runtime' && e.name === 'system');
  const tone = entries.find(e => e.scope === 'worker' && e.name === 'tone');
  const diary = entries.find(e => e.scope === 'worker' && e.name === 'diary');
  for (const entry of [system, tone, diary]) {
    assert.doesNotMatch(entry.content, /强去重|跨轮去重|跨轮重复|近 3 轮重复表达|语气词限流|语气词冷却|严禁机械重复|防重复切入/);
    assert.equal(removeLanguageRepetitionLimits(entry.content), entry.content);
  }
  assert.match(system.content, /避免重复触发/);
  assert.match(entries.find(e => e.name === 'send_message').content, /不重复发送已受理内容/);
  assert.match(entries.find(e => e.name === 'update_emotion').content, /不将已有情绪或历史事件重复作为新刺激/);
  assert.match(system.metadata.sourceRecord['模板内容'], /近 3 轮强去重机制/);
  assert.match(tone.metadata.sourceRecord['llm_config.messages'], /近 3 轮重复表达修复/);
  assert.match(diary.metadata.sourceRecord['llm_config.messages'], /严禁机械重复/);
  assert.equal(JSON.parse(tone.content).response_format.type, 'text');
  const schema = JSON.parse(diary.content).response_format.json_schema.schema;
  assert.deepEqual(schema.required, ['emotion', 'reasoning', 'diary']);
  const aiko = JSON.parse(readFileSync(new URL('../src/core/data/aiko.json', import.meta.url)));
  assert.doesNotMatch(JSON.stringify(aiko), /不固定复读|避免连续重复语气词/);
  assert.match(JSON.stringify(aiko), /喜欢口癖/);
});

test('style adaptation is narrow and preserves personality, memories and idempotency language', () => {
  const retained = '不连续发送重复内容。重复工作令人无聊。不要频繁撒娇、卖萌或索取关注。不把重复陈述当成新证据。';
  assert.equal(removeLanguageRepetitionLimits(retained), retained);
  assert.equal(removeLanguageRepetitionLimits('适当使用术语。最近一条消息已经使用过这类表达时，本轮不再重复，避免廉价机器腔。'), '适当使用术语。');
  assert.equal(removeLanguageRepetitionLimits('不要反复说“收到”或拆成许多气泡。'), '不要拆成许多气泡。');
});
