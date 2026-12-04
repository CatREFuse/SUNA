// Synthetic in-memory Worker ports only: no model accounts, network or live data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bindDreamSampleSources, createWorkerEngine, sampleDialogs } from '../src/core/worker-engine.mjs';

const at = '2026-11-04T00:00:00.000Z';
const clone = value => structuredClone(value);
const source = (id, overrides = {}) => ({ id, conversationId: 'direct-a', sender: { type: 'human', id: 'visitor' }, createdAt: at, text: 'I will return tomorrow.', ...overrides });
const sampled = (overrides = {}) => ({ role: 'user', time: at, text: 'I will return tomorrow.', ...overrides });
const hasOwn = (value, key) => Object.hasOwn(value, key);
function freeze(value) { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }

test('new dialog samples retain actual string IDs and canonical conversation IDs without changing their source', () => {
  const history = freeze([
    source('human-id', { conversationId: undefined, conversation_id: 'legacy-direct', blocks: [{ type: 'text', text: 'nested original' }] }),
    source('assistant-id', { conversationId: undefined, conversation_id: 'legacy-direct', sender: { type: 'character', id: 'a' }, text: 'See you.', createdAt: '2026-11-04T00:00:01.000Z' }),
    source('next-human', { conversationId: undefined, conversation_id: 'legacy-direct', createdAt: '2026-11-04T00:00:02.000Z' }),
  ]);
  const before = clone(history), result = sampleDialogs(history);
  assert.deepEqual(result.map(turn => turn.map(message => [message.id, message.conversationId, message.role])), [[['human-id', 'legacy-direct', 'user'], ['assistant-id', 'legacy-direct', 'assistant']]]);
  assert.deepEqual(history, before);
  result[0][0].blocks[0].text = 'changed output';
  assert.equal(history[0].blocks[0].text, 'nested original');
  const invalid = sampleDialogs([
    source(123), source('', { sender: { type: 'character' } }), source('close-turn'),
  ]);
  assert.equal(hasOwn(invalid[0][0], 'id'), false, 'numeric IDs must not be converted into evidence IDs');
  assert.equal(hasOwn(invalid[0][1], 'id'), false, 'empty IDs are not provenance');
});

test('legacy binding uses exact canonical role/time/text and deep-clones samples without altering full sources', () => {
  const input = freeze([[sampled({ blocks: [{ type: 'image', alt: 'synthetic nested data' }] })]]);
  const sources = freeze([
    source('exact-id', { role: 'assistant' }), // Trusted sender type canonicalizes this to user.
    source('unselected', { text: 'This full source is not sampled.' }),
  ]);
  const beforeInput = clone(input), beforeSources = clone(sources);
  const result = bindDreamSampleSources(input, sources);
  assert.deepEqual(result, [[{ ...sampled({ blocks: [{ type: 'image', alt: 'synthetic nested data' }] }), id: 'exact-id', conversationId: 'direct-a' }]]);
  assert.deepEqual(input, beforeInput); assert.deepEqual(sources, beforeSources);
  assert.notEqual(result, input); assert.notEqual(result[0], input[0]); assert.notEqual(result[0][0].blocks, input[0][0].blocks);
  result[0][0].blocks[0].alt = 'output mutation'; assert.equal(input[0][0].blocks[0].alt, 'synthetic nested data');
  const aliases = bindDreamSampleSources([[{ role: 'assistant', createdAt: at, content: 'literal legacy content' }]], [source('legacy-content', { sender: { type: 'character' }, text: undefined, content: 'literal legacy content', conversationId: undefined, conversation_id: 'old-conversation' })]);
  assert.equal(aliases[0][0].id, 'legacy-content'); assert.equal(aliases[0][0].conversationId, 'old-conversation');
});

test('ambiguous, absent, invalid and globally duplicated source IDs are never guessed', () => {
  const cases = [
    [source('one'), source('two', { conversationId: 'other-conversation' })],
    [source('duplicate'), source('duplicate', { role: 'system', sender: { type: 'system' }, text: 'different canonical row' })],
    [source('')], [source(42)], [source('not-exact', { text: 'I will return tomorrow. ' })], [],
  ];
  for (const sources of cases) {
    const result = bindDreamSampleSources([[sampled()]], sources)[0][0];
    assert.equal(hasOwn(result, 'id'), false); assert.equal(hasOwn(result, 'conversationId'), false);
  }
  const ambiguousWithConversation = bindDreamSampleSources([[sampled({ conversationId: 'direct-a' })]], cases[0])[0][0];
  assert.equal(hasOwn(ambiguousWithConversation, 'id'), false, 'a stored conversation hint must not turn an ambiguous canonical triple into a guessed ID');
  for (const entry of [sampled({ text: ' I will return tomorrow.' }), sampled({ time: '2026-11-04T08:00:00+08:00' }), sampled({ role: 'assistant' })]) {
    assert.equal(hasOwn(bindDreamSampleSources([[entry]], [source('exact-id')])[0][0], 'id'), false, 'no trimming, timestamp normalization or role substitution');
  }
});

test('existing IDs require the same frozen row and conversation; invalid IDs lose provenance without remapping', () => {
  const sources = [source('correct'), source('wrong-row', { text: 'A different message.' })];
  const valid = bindDreamSampleSources([[sampled({ id: 'correct', conversation_id: 'direct-a' })]], sources)[0][0];
  assert.equal(valid.id, 'correct'); assert.equal(valid.conversationId, 'direct-a'); assert.equal(hasOwn(valid, 'conversation_id'), false);
  for (const entry of [
    sampled({ id: 'wrong-row', conversationId: 'direct-a' }), sampled({ id: 'missing', conversation_id: 'direct-a' }),
    sampled({ id: 'correct', conversationId: 'foreign-conversation' }), sampled({ id: 1, conversationId: 'direct-a' }), sampled({ id: '', conversationId: 'direct-a' }),
  ]) {
    const result = bindDreamSampleSources([[entry]], sources)[0][0];
    assert.equal(hasOwn(result, 'id'), false, 'a bad existing ID must not be silently rebound to the exact-text row');
    assert.equal(hasOwn(result, 'conversationId'), false); assert.equal(hasOwn(result, 'conversation_id'), false);
    assert.equal(result.text, entry.text);
  }
});

const memory = (id = 'frozen-human', quote = 'return tomorrow') => ({ memories: [{ id: 'temporary-memory', desc: 'A synthetic visitor intends to return.', evidence: [{ source_message: id, quote }] }], relations: [] });
function snapshot(sourceMessages, dreamSampled = [[sampled()]]) {
  return { variables: { system_time: at, dream_sampled_messages: clone(dreamSampled), source_messages: clone(sourceMessages) }, versions: { memory: 7 }, sourceMessages: clone(sourceMessages), workMemory: { convolution: '', in_time: [] }, persona: { mutable: { trait: 'quiet', habit: 'reading', dialogue: 'unchanged' } } };
}
function restoredDream({ frozenSources = [source('frozen-human'), source('not-sampled', { text: 'Unselected frozen source.' })], dreamSampled = [[sampled()]], steps = [], ...overrides } = {}) {
  return { id: 'original-dream', engine: 'suna-worker-v1', type: 'dream_cycle', args: { characterId: 'a', conversationId: 'direct-a' }, status: 'failed', createdAt: at,
    frozenSnapshot: snapshot(frozenSources, dreamSampled), dreamSampled: clone(dreamSampled), related: { associate_memory: { memories: [] }, recalled_memories: { memories: [] } }, steps: clone(steps), ...overrides };
}
function setup({ records = [], sourceMessages = [source('current-only', { text: 'Future source must not replace frozen history.' })], memoryResult = memory() } = {}) {
  const store = new Map(records.map(record => [record.id, clone(record)])), calls = [], commits = [], snapshots = [];
  const outputs = { associate_memory: 'synthetic lookup', memory_dream: memoryResult, persona_dream: { trait: 'quiet', habit: 'reading' }, dream: 'A synthetic fictional dream.', work_memory_convolution: 'A synthetic summary.' };
  const engine = createWorkerEngine({
    clock: () => at, random: () => { throw new Error('restored sampling must not run'); },
    getConfig: name => ({ messages: [{ role: 'system', content: name }, { role: 'user', content: name === 'memory_dream' ? '{"sample":{{dream_sampled_messages}},"sources":{{source_messages}}}' : '{{worker_input}}' }], response_format: { type: ['memory_dream', 'persona_dream'].includes(name) ? 'json_object' : 'text' } }),
    getSnapshot: args => { snapshots.push(clone(args)); return snapshot(sourceMessages); },
    workerClient: { request: async request => { calls.push(request); return { result: clone(outputs[request.name]) }; } },
    recall: async () => { throw new Error('restored associated memory must not be recomputed'); },
    commit: async value => { commits.push(clone(value)); },
    saveTask: async task => { store.set(task.id, clone(task)); }, listTasks: () => [...store.values()],
  });
  return { engine, store, calls, commits, snapshots };
}
const parsedMemory = request => JSON.parse(request.messages.find(message => message.role === 'user').content);

test('resuming a legacy failed dream binds only its memory request, preserving frozen samples, sources and original task ID', async t => {
  const original = freeze(restoredDream({ steps: [{ stage: 'dream:memory', name: 'memory_dream', status: 'running' }] }));
  const before = clone(original), f = setup({ records: [original] }); t.after(() => f.engine.close());
  const result = await f.engine.resume(original.id);
  assert.equal(result.id, original.id); assert.equal(result.status, 'completed'); assert.equal(f.store.size, 1);
  assert.deepEqual(f.calls.map(request => request.name), ['memory_dream', 'persona_dream', 'dream']);
  const payload = parsedMemory(f.calls[0]);
  assert.equal(payload.sample[0][0].id, 'frozen-human'); assert.equal(payload.sample[0][0].conversationId, 'direct-a');
  assert.deepEqual(payload.sources, [before.frozenSnapshot.sourceMessages[0]], 'the legacy source_messages slot carries only verified sampled rows');
  assert.equal(payload.sources.some(message => message.id === 'current-only'), false);
  assert.deepEqual(result.dreamSampled, before.dreamSampled); assert.deepEqual(result.frozenSnapshot, before.frozenSnapshot); assert.deepEqual(original, before);
  assert.equal(hasOwn(result.dreamSampled[0][0], 'id'), false, 'binding is a request projection, not a persisted-history migration');
  assert.equal(f.commits.length, 4);
  for (const commit of f.commits) { assert.deepEqual(commit.source.sourceMessages, commit.name === 'memory_dream' ? payload.sources : before.frozenSnapshot.sourceMessages); assert.equal(commit.source.characterId, 'a'); assert.equal(commit.source.conversationId, 'direct-a'); }
});

test('binding a sample does not relax evidence: a prefixed quote still fails once with zero commits', async t => {
  const original = restoredDream(), f = setup({ records: [original], memoryResult: memory('frozen-human', 'Visitor: I will return tomorrow.') });
  t.after(() => f.engine.close());
  const failed = await f.engine.resume(original.id);
  assert.equal(failed.status, 'failed'); assert.equal(failed.code, 'INVALID_MEMORY_EVIDENCE');
  assert.deepEqual(f.calls.map(request => request.name), ['memory_dream']); assert.equal(f.commits.length, 0);
  assert.equal(parsedMemory(f.calls[0]).sample[0][0].id, 'frozen-human');
  assert.deepEqual(failed.dreamSampled, original.dreamSampled); assert.deepEqual(failed.frozenSnapshot, original.frozenSnapshot);
});

test('a ready memory stage resumes its original evidence and commit without a model call or sample rewrite', async t => {
  const readySources = [source('ready-original')], result = memory('ready-original');
  const completed = [
    { stage: 'dream:persona', name: 'persona_dream', status: 'completed', result: { trait: 'kept', habit: 'kept', dialogue: 'kept' } },
    { stage: 'dream:content', name: 'dream', status: 'completed', result: 'Previously completed fiction.' },
    { stage: 'dream:convolution', name: 'work_memory_convolution', status: 'completed', result: 'Previously completed summary.' },
  ];
  const ambiguous = [[sampled({ id: 'untrusted-old-id', conversationId: 'unrelated' })]];
  const original = restoredDream({ frozenSources: [source('ambiguous-one'), source('ambiguous-two')], dreamSampled: ambiguous, dreamMemoryCommitted: true, steps: [
    { stage: 'dream:memory', name: 'memory_dream', status: 'ready', result, persistedResult: result, base: { memory: 3 }, source: { characterId: 'a', conversationId: 'direct-a', sourceMessages: readySources, marker: 'original-ready-source' } }, ...completed,
  ] });
  const f = setup({ records: [original] }); t.after(() => f.engine.close());
  const resumed = await f.engine.resume(original.id); assert.equal(resumed.status, 'completed'); assert.equal(f.calls.length, 0);
  assert.equal(f.commits.length, 1); assert.equal(f.commits[0].taskId, 'original-dream:dream:memory');
  assert.deepEqual(f.commits[0].source.sourceMessages, readySources); assert.deepEqual(f.commits[0].base, { memory: 3 }); assert.deepEqual(f.commits[0].result, result);
  assert.deepEqual(resumed.dreamSampled, ambiguous); assert.deepEqual(resumed.frozenSnapshot, original.frozenSnapshot);
  await f.engine.resume(original.id); assert.equal(f.commits.length, 1, 'a subsequent resume cannot commit the ready result twice');
});

test('completed stages with legacy ambiguous samples remain resumable without model calls or repeated commits', async t => {
  const original = restoredDream({ frozenSources: [source('one'), source('two')], dreamSampled: [[sampled({ id: 'stale-provenance' })]], dreamMemoryCommitted: true, steps: [
    { stage: 'dream:memory', name: 'memory_dream', status: 'completed', result: memory('historical-original') },
    { stage: 'dream:persona', name: 'persona_dream', status: 'completed', result: { trait: 'kept', habit: 'kept', dialogue: 'kept' } },
    { stage: 'dream:content', name: 'dream', status: 'completed', result: 'Completed fiction.' },
    { stage: 'dream:convolution', name: 'work_memory_convolution', status: 'completed', result: 'Completed summary.' },
  ] });
  const f = setup({ records: [original] }); t.after(() => f.engine.close());
  const resumed = await f.engine.resume(original.id);
  assert.equal(resumed.status, 'completed'); assert.equal(f.calls.length, 0); assert.equal(f.commits.length, 0);
  assert.deepEqual(resumed.dreamSampled, original.dreamSampled); assert.deepEqual(resumed.result.memories, original.steps[0].result);
});


test('a real unsampled frozen ID and its exact quote cannot authorize a new memory', async t => {
  const original = restoredDream();
  const f = setup({ records: [original], memoryResult: memory('not-sampled', 'Unselected frozen source.') });
  t.after(() => f.engine.close());
  const failed = await f.engine.resume(original.id);
  assert.equal(failed.code, 'INVALID_MEMORY_EVIDENCE');
  assert.equal(f.calls.length, 1); assert.equal(f.commits.length, 0);
  assert.doesNotMatch(JSON.stringify(f.calls[0].messages), /not-sampled|Unselected frozen/);
});

test('a numeric reference cannot stand in for a sampled string ID', async t => {
  const f = setup({ records: [restoredDream({ frozenSources: [source('42')] })], memoryResult: memory(42) });
  t.after(() => f.engine.close());
  assert.equal((await f.engine.resume('original-dream')).code, 'INVALID_MEMORY_EVIDENCE');
  assert.equal(f.commits.length, 0);
});
