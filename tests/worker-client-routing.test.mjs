import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createWorkerEngine } from '../src/core/worker-engine.mjs';
import { createBookService } from '../src/core/book-service.mjs';

const sourceMessages = [
  { id: 'source-user', conversationId: 'conversation', role: 'user', text: '记住这次约定' },
  { id: 'source-assistant', conversationId: 'conversation', role: 'assistant', text: '好的', status: 'delivered' },
  { id: 'current-user', conversationId: 'conversation', role: 'user', text: '继续' },
];
const outputs = {
  emotion_update: { description: '平静', pad: { p: 0, a: 0, d: 0 } },
  env_update: { description: '书房', terminate: true },
  associate_memory: '约定', memory_dream: { memories: [{ id: 'm1', desc: '约定', time: null, covered: null, evidence: [{ source_message: 'source-user', quote: '这次约定' }] }], relations: [] },
  persona_dream: { trait: '耐心', habit: '阅读' }, dream: '梦境文本', diary: { emotion: '平静', reasoning: '回顾', diary: '今天读书' },
  work_memory_convolution: '约定摘要', tone: '<dialog>你好</dialog>', speech: '朗读文本',
};
const jsonWorkers = ['emotion_update', 'env_update', 'memory_dream', 'persona_dream', 'diary'];
function fixture(t, overrides = {}) {
  const requests = [], commits = [], records = new Map();
  const engine = createWorkerEngine({
    workerClient: { request: async request => { requests.push(request); return { text: jsonWorkers.includes(request.name) ? JSON.stringify(outputs[request.name]) : outputs[request.name] }; } },
    runtime: { runWorker: () => { throw new Error('runtime forbidden for workers'); } },
    getConfig: name => ({ messages: [{ role: 'user', content: '{{worker_input}} {{tone_recent_dialogs}}' }], response_format: { type: jsonWorkers.includes(name) ? 'json_object' : 'text' }, metadata: { provider: 'client-provider', model: 'client-model' } }),
    getSnapshot: () => ({ variables: {}, versions: { state: 1, memory: 1, persona: 1 }, sourceMessages, persona: { mutable: { dialogue: '保留的样例' } }, workMemory: { in_time: Array.from({ length: 6 }, (_, i) => ({ id: 'memory-' + i, desc: 'Working entry ' + i })), convolution: '' } }),
    commit: async entry => commits.push(entry), saveTask: async record => records.set(record.id, structuredClone(record)), listTasks: () => [...records.values()],
    recall: async () => ({ memories: [] }), tts: async ({ text }) => ({ url: 'local-audio', text }), ...overrides,
  });
  t.after(() => engine.close()); return { engine, requests, commits, records };
}

test('All ten LLM workers use Client exactly once per standalone stage and preserve dedicated TTS', async t => {
  const { engine, requests, commits } = fixture(t);
  for (const name of Object.keys(outputs)) {
    const before = requests.length;
    const task = await engine.run(name, { characterId: 'aiko', conversationId: 'conversation', input: '<dialog>你好</dialog>' });
    assert.equal(task.status, 'completed', `${name}: ${task.error}`); assert.equal(requests.length - before, 1, name);
    assert.equal(requests.at(-1).name, name); assert.equal(requests.at(-1).provider, 'client-provider'); assert.equal(requests.at(-1).model, 'client-model');
    if (name === 'speech') assert.deepEqual(task.result, { url: 'local-audio', text: '朗读文本' });
  }
  assert.equal(commits.find(entry => entry.name === 'persona_dream').result.dialogue, '保留的样例');
  assert.deepEqual(commits.find(entry => entry.name === 'env_update').result, { description: '书房' });
});

test('Client-only dream cycle preserves frozen evidence, stage order and idempotent completed-task reuse', async t => {
  const { engine, requests, commits } = fixture(t);
  const args = { characterId: 'aiko', conversationId: 'conversation', taskId: 'dream-once' };
  const result = await engine.run('dream_cycle', args);
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(requests.map(request => request.name), ['associate_memory', 'memory_dream', 'persona_dream', 'dream', 'work_memory_convolution']);
  assert.equal(commits.find(entry => entry.name === 'memory_dream').source.sourceMessages[0].id, 'source-user');
  const count = commits.length; await engine.run('dream_cycle', args); assert.equal(requests.length, 5); assert.equal(commits.length, count);
});

test('Missing Client never falls back to runtime and Tone alias cannot execute other workers', async t => {
  let runtimeCalls = 0, toneCalls = 0;
  const { engine } = fixture(t, { workerClient: undefined, toneClient: { request: async () => { toneCalls++; return { text: outputs.tone }; } }, runtime: { runWorker: async () => { runtimeCalls++; } } });
  const missing = await engine.run('emotion_update', { characterId: 'aiko' });
  assert.equal(missing.code, 'WORKER_CLIENT_UNAVAILABLE'); assert.equal(missing.status, 'failed');
  const tone = await engine.run('tone', { characterId: 'aiko', input: outputs.tone }); assert.equal(tone.status, 'completed');
  assert.equal(toneCalls, 1); assert.equal(runtimeCalls, 0);
});

for (const [name, response] of [['emotion_update', { text: '{bad JSON' }], ['emotion_update', { result: { description: '缺少 PAD' } }], ['memory_dream', { result: { memories: [{ id: 'fake', desc: '捏造', evidence: [{ source_message: 'missing', quote: '捏造' }] }], relations: [] } }]]) {
  test(`${name} invalid Client output cannot commit`, async t => {
    let requests = 0;
    const { engine, commits } = fixture(t, { workerClient: { request: async () => { requests++; return response; } } });
    const task = await engine.run(name, { characterId: 'aiko' }); assert.equal(task.status, 'failed'); assert.equal(requests, 1); assert.equal(commits.length, 0);
  });
}

test('Cancellation after Client settles never commits or retries', async t => {
  let start, finish, calls = 0; const started = new Promise(resolve => start = resolve), done = new Promise(resolve => finish = resolve);
  const { engine, commits } = fixture(t, { workerClient: { request: async ({ signal }) => { calls++; start(signal); await done; return { result: outputs.emotion_update }; } } });
  const controller = new AbortController(); const running = engine.run('emotion_update', { characterId: 'aiko', signal: controller.signal });
  const signal = await started; controller.abort(); assert.equal(signal.aborted, true); finish();
  assert.equal((await running).status, 'cancelled'); assert.equal(commits.length, 0); assert.equal(calls, 1);
});

test('Cancellation while saving a ready result prevents writes; explicit resume commits that result once', async t => {
  const controller = new AbortController();
  let cancelled = false;
  const { engine, requests, commits } = fixture(t, {
    saveTask: async task => {
      if (!cancelled && task.steps.some(step => step.status === 'ready')) {
        cancelled = true;
        await Promise.resolve();
        controller.abort();
      }
    },
  });
  const task = await engine.run('env_update', { characterId: 'aiko', signal: controller.signal });
  assert.equal(task.status, 'cancelled');
  assert.equal(task.steps[0].status, 'ready');
  assert.equal(commits.length, 0);
  assert.equal(requests.length, 1);
  const resumed = await engine.resume(task.id);
  assert.equal(resumed.status, 'completed');
  assert.equal(commits.length, 1);
  assert.equal(requests.length, 1, 'explicit resume reuses the persisted ready result');
  await engine.resume(task.id);
  assert.equal(commits.length, 1);
});

test('Core validates published JSON schema even when an injected Client returns unchecked objects', async t => {
  let calls = 0;
  const { engine, commits } = fixture(t, {
    workerClient: { request: async () => { calls++; return { result: { description: '书房', forbidden: true } }; } },
    getConfig: () => ({ messages: [{ role: 'user', content: '{{worker_input}}' }], response_format: { type: 'json_schema', json_schema: { name: 'environment', schema: { type: 'object', properties: { description: { type: 'string' } }, required: ['description'], additionalProperties: false } } } }),
  });
  const result = await engine.run('env_update', { characterId: 'aiko', input: '环境变化' });
  assert.equal(result.status, 'failed'); assert.equal(result.code, 'WORKER_CLIENT_RESULT'); assert.equal(calls, 1); assert.equal(commits.length, 0);
});

async function bookFixture(t, client) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'suna-all-worker-client-')); let runtimeCalls = 0;
  const book = createBookService({ dataDir, workerClient: client, runtime: { runWorker: async () => { runtimeCalls++; throw new Error('runtime forbidden'); } } });
  t.after(async () => { await book.close(); await rm(dataDir, { recursive: true, force: true }); });
  return { book, runtimeCalls: () => runtimeCalls };
}

test('Worker capabilities reflect Client availability rather than runtime', async t => {
  const missing = await bookFixture(t); assert.equal(missing.book.snapshot().capabilities.workerClientAvailable, false); assert.equal(missing.book.snapshot().capabilities.workerRuntimeAvailable, false);
  const ready = await bookFixture(t, { request: async () => ({ text: 'ready' }) }); assert.equal(ready.book.snapshot().capabilities.workerClientAvailable, true); assert.equal(ready.book.snapshot().capabilities.workerRuntimeAvailable, true);
});

test('Developer JSON and text worker requests use Client, preserve provider metadata and write only isolated fork', async t => {
  const requests = [];
  const { book, runtimeCalls } = await bookFixture(t, { request: async request => { requests.push(request); request.onEvent?.({ type: 'client.requested' }); return { text: request.name === 'emotion_update' ? JSON.stringify(outputs.emotion_update) : '测试摘要' }; } });
  assert.throws(() => book.createTestSession({}), { code: 'DEVELOPER_MODE_REQUIRED' }); book.setSettings({ developerMode: true });
  const session = book.createTestSession({}); const before = book.snapshot().characters;
  const emotion = await book.runTest({ sessionId: session.id, worker: 'emotion_update', input: '新事情', provider: 'override', model: 'worker-model' });
  assert.equal(emotion.status, 'completed', emotion.error); assert.equal(emotion.writes[0].type, 'emotion'); assert.equal(emotion.steps[0].type, 'client.requested');
  assert.equal(requests[0].provider, 'override'); assert.equal(requests[0].model, 'worker-model'); assert.equal(requests[0].testMode, true); assert.match(requests[0].workspace, new RegExp(session.id));
  const text = await book.runTest({ sessionId: session.id, worker: 'dream', input: '测试输入' });
  assert.equal(text.status, 'completed', text.error); assert.equal(text.output, '测试摘要'); assert.equal(text.writes[0].type, 'dream');
  const empty = await book.runTest({ sessionId: session.id, worker: 'work_memory_convolution' });
  assert.equal(empty.status, 'completed'); assert.deepEqual(empty.writes, []);
  assert.equal(requests.length, 2); assert.equal(runtimeCalls(), 0); assert.deepEqual(book.snapshot().characters, before);
});

test('Developer invalid JSON/result shape is rejected before isolated writes', async t => {
  let calls = 0;
  const { book, runtimeCalls } = await bookFixture(t, { request: async () => ++calls === 1 ? { text: 'malformed' } : { result: { description: '缺少 PAD' } } });
  book.setSettings({ developerMode: true }); const session = book.createTestSession({}); const before = book.getTestSession(session.id).snapshot.characters;
  for (let i = 0; i < 2; i++) { const task = await book.runTest({ sessionId: session.id, worker: 'emotion_update' }); assert.equal(task.status, 'failed'); assert.equal(task.code, i === 0 ? 'INVALID_WORKER_RESULT' : 'WORKER_CLIENT_RESULT'); assert.equal(task.writes.length, 0); }
  assert.deepEqual(book.getTestSession(session.id).snapshot.characters, before); assert.equal(calls, 2); assert.equal(runtimeCalls(), 0);
});
