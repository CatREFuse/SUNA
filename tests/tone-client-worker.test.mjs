import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWorkerEngine } from '../src/core/worker-engine.mjs';
import { createBookService } from '../src/core/book-service.mjs';

const input = '<dialog>第一句</dialog><dialog>第二句</dialog>';
const wait = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function engineFixture(t, { request, workerRequest } = {}) {
  const calls = [], runtimeCalls = [], workerCalls = [], commits = [];
  const engine = createWorkerEngine({
    workerClient: request === null ? undefined : { request: async args => {
      if(args.name==='tone'){calls.push(args);return request ? request(args) : {text: input, usage:{outputTokens:12}};}
      workerCalls.push(args);return workerRequest ? workerRequest(args) : {result:'长期记忆检索'};
    } },
    runtime: {runWorker:async()=>{runtimeCalls.push('DSH');assert.fail('Worker must not use DSH');}},
    getConfig: () => ({ messages: [{ role: 'system', content: '{{tone_recent_dialogs}}' }, { role: 'user', content: '{{worker_input}}' }], response_format: { type: 'text' }, metadata: { provider: 'tone-provider', model: 'tone-model' }, revision: 7 }),
    getSnapshot: () => ({ variables: {}, sourceMessages: [{ conversationId: 'conversation', role: 'user', text: '前一轮问题' }, { conversationId: 'conversation', role: 'assistant', text: '前一轮回复', status: 'delivered' }, { conversationId: 'conversation', role: 'user', text: '当前输入' }] }),
    saveTask: async () => {}, commit: async entry => commits.push(entry), recall: async () => ({ memories: [] }),
  });
  t.after(() => engine.close());
  return { engine, calls, runtimeCalls, workerCalls, commits };
}

test('Tone makes one client request without runtime, preserves rolling context and independent model metadata', async t => {
  const { engine, calls, commits } = engineFixture(t, { workerRequest: null });
  const result = await engine.run('tone', { characterId: 'aiko', conversationId: 'conversation', input, testMode: true });
  assert.equal(result.status, 'completed'); assert.equal(result.fallback, undefined); assert.equal(result.result, input);
  assert.equal(calls.length, 1); assert.equal(calls[0].provider, 'tone-provider'); assert.equal(calls[0].model, 'tone-model');
  assert.equal(calls[0].testMode, true); assert.equal(calls[0].messages[1].content, input);
  assert.match(calls[0].messages[0].content, /前一轮问题/); assert.match(calls[0].messages[0].content, /前一轮回复/);
  assert.equal(result.toneContextMode, 'rolling'); assert.equal(result.request.promptRevision, 7);
  assert.deepEqual(result.usage, { outputTokens: 12 }); assert.equal(commits.length, 0);
});

for (const [name, output] of [['changed bubble count', '<dialog>合并</dialog>'], ['nested XML', '<dialog><b>非法</b></dialog><dialog>第二句</dialog>'], ['nontext result', { wrong: true }]]) {
  test(`Tone ${name} falls back to input after exactly one client request`, async t => {
    const { engine, calls, runtimeCalls } = engineFixture(t, { request: async () => ({ result: output }) });
    const result = await engine.run('tone', { characterId: 'aiko', input });
    assert.equal(result.status, 'completed'); assert.equal(result.fallback, true); assert.equal(result.result, input);
    assert.ok(result.warning.code); assert.equal(calls.length, 1); assert.equal(runtimeCalls.length, 0);
  });
}

test('Tone request failure and missing client preserve original content without runtime fallback', async t => {
  for (const request of [null, async () => { throw Object.assign(new Error('provider unavailable'), { code: 'PROVIDER_UNAVAILABLE' }); }]) {
    const { engine, calls, runtimeCalls } = engineFixture(t, { request });
    const result = await engine.run('tone', { characterId: 'aiko', input });
    assert.equal(result.fallback, true); assert.equal(result.result, input); assert.equal(runtimeCalls.length, 0);
    assert.equal(calls.length, request === null ? 0 : 1);
    assert.equal(result.warning.code, request === null ? 'WORKER_CLIENT_UNAVAILABLE' : 'PROVIDER_UNAVAILABLE');
  }
});

test('Tone cancellation reaches client and prevents late result or original fallback', async t => {
  const started = wait(), finished = wait();
  const { engine, calls, runtimeCalls } = engineFixture(t, { request: async args => { started.resolve(); await finished.promise; return { text: input }; } });
  const controller = new AbortController();
  const running = engine.run('tone', { characterId: 'aiko', input, signal: controller.signal });
  await started.promise; controller.abort(); assert.equal(calls[0].signal.aborted, true); finished.resolve();
  const result = await running; assert.equal(result.status, 'cancelled'); assert.equal(result.result, undefined);
  assert.equal(result.fallback, undefined); assert.equal(calls.length, 1); assert.equal(runtimeCalls.length, 0);
});

test('Other workers use Client requests and never use DSH or Tone-only client', async t => {
  const { engine, calls, runtimeCalls, workerCalls } = engineFixture(t);
  const result = await engine.run('associate_memory', { characterId: 'aiko' });
  assert.equal(result.status, 'completed'); assert.equal(workerCalls.length, 1); assert.equal(workerCalls[0].name, 'associate_memory'); assert.equal(runtimeCalls.length, 0); assert.equal(calls.length, 0);
});

async function bookFixture(t, workerClient) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'suna-tone-client-'));
  const runtimeCalls = [];
  const book = createBookService({ dataDir, workerClient, runtime: { runWorker: async args => { runtimeCalls.push(args); throw new Error('Tone must not use runtime'); } } });
  t.after(async () => { await book.close(); await rm(dataDir, { recursive: true, force: true }); });
  book.setSettings({ developerMode: true });
  return { book, runtimeCalls };
}

test('Developer Tone test shares client single request, model override, usage and isolated rolling context', async t => {
  const calls = [];
  const { book, runtimeCalls } = await bookFixture(t, { request: async args => { calls.push(args); return { text: input, usage: { input: 17 } }; } });
  const session = book.createTestSession({ characterId: 'aiko', conversationId: 'welcome' });
  const before = book.snapshot().messages;
  const run = await book.runTest({ sessionId: session.id, worker: 'tone', input, provider: 'override-provider', model: 'override-model' });
  assert.equal(run.status, 'completed'); assert.equal(run.output, input); assert.equal(calls.length, 1); assert.equal(runtimeCalls.length, 0);
  assert.equal(calls[0].testMode, true); assert.equal(calls[0].provider, 'override-provider'); assert.equal(calls[0].model, 'override-model');
  assert.match(calls[0].workspace, new RegExp(session.id)); assert.deepEqual(run.usage, { input: 17 });
  assert.ok(run.request.messages.some(message => message.content.includes('第一句'))); assert.equal(run.writes.length, 0);
  assert.deepEqual(book.snapshot().messages, before);
});

test('Developer Tone test validates output once and cancellation never returns original text', async t => {
  const started = wait(), finished = wait(); let calls = 0;
  const { book, runtimeCalls } = await bookFixture(t, { request: async () => { calls++; if (calls === 1) return { text: '<dialog>合并</dialog>' }; started.resolve(); await finished.promise; return { text: input }; } });
  const session = book.createTestSession({});
  const invalid = await book.runTest({ sessionId: session.id, worker: 'tone', input });
  assert.equal(invalid.status, 'completed'); assert.equal(invalid.output, input); assert.equal(invalid.fallback, true); assert.equal(calls, 1);
  const running = book.runTest({ sessionId: session.id, worker: 'tone', input });
  await started.promise; book.cancelTest(session.id); finished.resolve();
  const result = await running; assert.equal(result.status, 'cancelled'); assert.equal(result.output, undefined);
  assert.equal(calls, 2); assert.equal(runtimeCalls.length, 0);
});
