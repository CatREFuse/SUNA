// Synthetic Client Worker calls and temporary SQLite only; no external model or live data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createWorkerEngine } from '../src/core/worker-engine.mjs';
import { editablePromptMetadata } from '../src/core/r601-config.mjs';
import { createBookService } from '../src/core/book-service.mjs';

const copy = value => structuredClone(value), at = '2026-11-04T12:00:00.000Z';
const invalid = code => Object.assign(new Error('synthetic transactional rejection'), { code });
const memory = (id = 'new-a', patch = {}) => ({ id, desc: 'A synthetic long memory.', covered: null, evidence: [], ...patch });
const valid = () => ({ memories: [memory()], relations: [] });
const frozen = () => ({ variables: { system_time: at, dream_sampled_messages: [], associate_memory: { memories: [{ id: 'untrusted-snapshot-only' }] } }, sourceMessages: [], versions: { memory: 3 }, workMemory: { convolution: 'original', in_time: [{ id: 'working-only', desc: 'working context' }] }, persona: { mutable: { dialogue: 'unchanged' } } });
const recalled = () => ({ associate_memory: { memories: [{ id: 'long-known', desc: 'Actual recalled long memory.', related: [{ id: 'long-neighbor', relation: 'actual nested relation' }] }] }, recalled_memories: { memories: [{ id: 'not-the-authority-field' }] } });
const originalTask = (patch = {}) => ({ id: 'original-dream', engine: 'suna-worker-v1', type: 'dream_cycle', args: { characterId: 'synthetic-role', conversationId: 'synthetic-direct' }, status: 'failed', code: 'INVALID_MEMORY_EVIDENCE', steps: [], frozenSnapshot: frozen(), dreamSampled: [], related: recalled(), createdAt: at, ...patch });
function fixture({ task = originalTask(), request, commit } = {}) {
  const stored = new Map([[task.id, copy(task)]]), calls = [], commits = [];
  const engine = createWorkerEngine({ clock: () => at, random: () => assert.fail('frozen task must not resample'),
    getConfig: name => ({ messages: [{ role: 'system', content: 'Original user prompt remains byte-for-byte.' }, { role: 'user', content: '{{dream_sampled_messages}}' }], response_format: name === 'persona_dream' ? { type: 'json_schema', schema: { type: ['object', 'null'] } } : { type: name === 'memory_dream' ? 'json_object' : 'text' } }),
    getSnapshot: () => frozen(), recall: () => assert.fail('completed association must not repeat'),
    workerClient: { request: async input => { calls.push(input); if (request) return request(input); return { result: input.name === 'memory_dream' ? valid() : input.name === 'persona_dream' ? null : 'synthetic output' }; } },
    commit: async input => { commits.push(copy(input)); return commit?.(input); },
    saveTask: value => stored.set(value.id, copy(value)), listTasks: () => [...stored.values()],
  });
  return { engine, stored, calls, commits };
}
const memoryStep = task => task.steps.find(step => step.name === 'memory_dream');
const ready = result => ({ name: 'memory_dream', stage: 'dream:memory', status: 'ready', result: copy(result), persistedResult: copy(result), source: { sourceMessages: [], frozenAt: at, originalBoundary: true }, base: { memory: 3 } });

test('host reference authority includes only actual task recall IDs and its nested long-memory relations', async t => {
  const f = fixture({ request: async input => ({ result: input.name === 'memory_dream' ? { memories: [memory('new-a', { covered: 'long-known' }), memory('new-b', { covered: 'new-a' })], relations: [{ memory_id: 'new-b', related_id: 'long-neighbor', desc: 'synthetic valid link' }] } : input.name === 'persona_dream' ? null : 'text' }) });
  t.after(() => f.engine.close());
  const result = await f.engine.resume('original-dream'); assert.equal(result.status, 'completed', `${result.code}: ${result.error}`);
  const request = f.calls.find(call => call.name === 'memory_dream'), host = request.messages.at(-1).content;
  assert.equal(request.messages[0].content, 'Original user prompt remains byte-for-byte.');
  assert.match(host, /allowedLongMemoryIds=\["long-known","long-neighbor"\]/);
  assert.match(host, /work_memory\/in_time/); assert.doesNotMatch(host, /untrusted-snapshot-only|not-the-authority-field/);
  assert.deepEqual(f.commits[0].result.memories.map(item => item.covered), ['long-known', 'new-a']);
});

test('unknown/work/message IDs, self-links and coverage cycles remain failures with zero commits and one request', async t => {
  const outputs = [
    { memories: [memory('new-a', { covered: 'working-only' })], relations: [] },
    { memories: [memory()], relations: [{ memory_id: 'new-a', related_id: 'source-message-only', desc: 'invalid' }] },
    { memories: [memory('new-a', { covered: 'foreign-long' })], relations: [] },
    { memories: [memory('new-a', { covered: 'new-a' })], relations: [] },
    { memories: [memory('new-a', { covered: 'new-b' }), memory('new-b', { covered: 'new-a' })], relations: [] },
    { memories: [memory()], relations: [{ memory_id: 'new-a', related_id: 'new-a', desc: 'invalid' }] },
    { memories: [memory('long-known')], relations: [] },
  ];
  for (const result of outputs) await t.test(JSON.stringify(result), async () => {
    const f = fixture({ request: async () => ({ result }) });
    try {
      const task = await f.engine.resume('original-dream');
      assert.equal(task.status, 'failed'); assert.ok(['INVALID_MEMORY_REFERENCE', 'INVALID_MEMORY_RESULT'].includes(task.code));
      assert.equal(f.calls.length, 1); assert.equal(f.commits.length, 0);
      assert.equal(memoryStep(task).status, 'failed'); assert.deepEqual(memoryStep(task).rejectedAttempts[0].result, result);
    } finally { await f.engine.close(); }
  });
});

test('each deterministic transactional memory rejection clears ready only after failure, never auto-retries, and retains at most three rejected outputs', async t => {
  for (const code of ['INVALID_MEMORY_REFERENCE', 'INVALID_MEMORY_RESULT', 'INVALID_MEMORY_EVIDENCE']) await t.test(code, async () => {
    let reject = true;
    const f = fixture({ commit: input => { if (input.name === 'memory_dream' && reject) throw invalid(code); } });
    try {
      for (let attempt = 1; attempt <= 4; attempt++) {
        const result = await f.engine.resume('original-dream');
        assert.equal(result.status, 'failed'); assert.equal(result.code, code); assert.equal(f.calls.length, attempt);
        const step = memoryStep(result); assert.equal(step.status, 'failed'); assert.equal(Object.hasOwn(step, 'result'), false);
        assert.equal(step.rejectedAttempts.length, Math.min(attempt, 3)); assert.deepEqual(step.rejectedAttempts.at(-1).result, valid());
      }
      reject = false;
      const completed = await f.engine.resume('original-dream'); assert.equal(completed.status, 'completed', `${completed.code}: ${completed.error}`);
      assert.equal(f.calls.filter(call => call.name === 'memory_dream').length, 5);
      assert.ok(f.commits.filter(input => input.name === 'memory_dream').every(input => input.taskId === 'original-dream:dream:memory'));
    } finally { await f.engine.close(); }
  });
});

test('unknown commit failures and version conflicts preserve ready and retry only the original idempotent commit', async t => {
  for (const code of [undefined, 'VERSION_CONFLICT', 'COMMIT_TIMEOUT']) await t.test(String(code), async () => {
    let fail = true;
    const f = fixture({ commit: input => { if (input.name === 'memory_dream' && fail) throw invalid(code); } });
    try {
      const first = await f.engine.resume('original-dream'), original = copy(memoryStep(first));
      assert.equal(first.status, 'failed'); assert.equal(original.status, 'ready'); assert.equal(original.rejectedAttempts, undefined);
      fail = false;
      const second = await f.engine.resume('original-dream'); assert.equal(second.status, 'completed', `${second.code}: ${second.error}`);
      assert.equal(f.calls.filter(input => input.name === 'memory_dream').length, 1);
      assert.deepEqual(f.commits[1], f.commits[0]);
      assert.deepEqual(memoryStep(second).source, original.source); assert.deepEqual(memoryStep(second).base, original.base);
    } finally { await f.engine.close(); }
  });
});

test('a legacy confirmed rejected ready result changes only during explicit resume, preserving frozen boundaries and rejected output audit', async t => {
  const rejected = { memories: [memory('old-invalid', { covered: 'working-only' })], relations: [] };
  const task = originalTask({ code: 'INVALID_MEMORY_REFERENCE', steps: [ready(rejected)] }), initial = copy(task);
  const f = fixture({ task }); t.after(() => f.engine.close());
  await f.engine.start(); assert.deepEqual(f.engine.getTask(task.id), initial); assert.equal(f.calls.length, 0); assert.equal(f.commits.length, 0);
  const result = await f.engine.resume(task.id); assert.equal(result.status, 'completed', `${result.code}: ${result.error}`);
  assert.equal(f.calls.filter(input => input.name === 'memory_dream').length, 1);
  assert.equal(f.calls.some(input => input.name === 'associate_memory'), false);
  assert.deepEqual(result.frozenSnapshot, initial.frozenSnapshot); assert.deepEqual(result.dreamSampled, initial.dreamSampled); assert.deepEqual(result.related, initial.related);
  assert.deepEqual(memoryStep(result).rejectedAttempts[0].result, rejected);
  assert.ok(f.commits.every(input => !JSON.stringify(input.result).includes('working-only')));
});

test('real Book transaction rolls back partial memory inserts before classifying a ready reference rejection', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'suna-dream-memory-rollback-'));
  let book; const calls = [];
  const options = { dataDir, clock: () => at, runtime: { run: () => assert.fail('dream must not use DSH') }, channels: { send: () => assert.fail('dream must not send Channel') },
    workerClient: { request: async input => { calls.push(input); return { result: input.name === 'memory_dream' ? valid() : input.name === 'persona_dream' ? null : 'synthetic output' }; } },
  };
  t.after(async () => { await book?.close(); await rm(dataDir, { recursive: true, force: true }); });
  book = createBookService(options); const conv = book.createConversation({ channel: 'desktop', kind: 'direct', participantIds: ['aiko'] }); await book.close();
  const result = { memories: [memory('first-insert'), memory('second-insert')], relations: [{ memory_id: 'first-insert', related_id: 'working-only', desc: 'must roll back both inserts' }] };
  const task = originalTask({ id: 'real-rollback', args: { characterId: 'aiko', conversationId: conv.id }, code: 'COMMIT_TIMEOUT', steps: [ready(result)] });
  Object.assign(task.steps[0].source, { characterId: 'aiko', conversationId: conv.id });
  let db = new DatabaseSync(path.join(dataDir, 'book.sqlite'));
  db.prepare("INSERT INTO entities(kind,id,version,payload) VALUES('worker-task',?,1,?)").run(task.id, JSON.stringify(task)); db.close();
  book = createBookService(options);
  const rejected = await book.resumeBackground(task.id);
  assert.equal(rejected.status, 'failed'); assert.equal(rejected.code, 'INVALID_MEMORY_REFERENCE', rejected.error); assert.equal(calls.length, 0);
  assert.equal(memoryStep(rejected).status, 'failed'); assert.deepEqual(memoryStep(rejected).rejectedAttempts[0].result, result);
  db = new DatabaseSync(path.join(dataDir, 'book.sqlite'), { readOnly: true });
  assert.equal(db.prepare('SELECT count(*) AS n FROM long_memories').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_relations').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM worker_commits').get().n, 0); db.close();
  assert.equal(book.snapshot().background.tasks.find(item => item.id === task.id).rejectedAttempts, undefined);
});


test('reopening upgrades exact global dream seeds once and preserves role customizations and edited drafts', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'suna-dream-prompt-upgrade-'));
  let book = createBookService({dataDir});
  t.after(async () => { await book.close(); await rm(dataDir, {recursive:true,force:true}); });
  const descriptor = {scope:'worker',name:'memory_dream',characterId:'aiko'};
  const custom = book.publishPrompt({...descriptor,content:JSON.stringify({messages:[{role:'user',content:'Custom {{source_messages}}'}],response_format:{type:'json_object'}})});
  const global = name => book.exportPromptConfig().prompts.find(p => !p.characterId && p.name === name);
  const defaults = new Map(['memory_dream','persona_dream'].map(name => [name,global(name)]));
  const seed = JSON.parse(await readFile(new URL('../src/core/config/r601.json',import.meta.url),'utf8'));
  await book.close();
  const restore = (db,name,dirty=false) => {
    const key = '*:worker:'+name, row = JSON.parse(db.prepare("SELECT payload FROM entities WHERE kind='prompt' AND id=?").get(key).payload);
    const original = seed.entries.find(entry => entry.name === name);
    Object.assign(row,{content:original.content,draft:dirty ? '正在编辑的自定义内容' : original.content,version:1,revision:1,
      metadata:editablePromptMetadata(original),draftMetadata:editablePromptMetadata(original)});
    db.prepare("UPDATE entities SET version=1,payload=? WHERE kind='prompt' AND id=?").run(JSON.stringify(row),key);
    db.prepare("DELETE FROM prompt_revisions WHERE key=? AND revision>1").run(key);
    db.prepare("UPDATE prompt_revisions SET payload=? WHERE key=? AND revision=1").run(JSON.stringify({...row,draft:row.content}),key);
  };
  let db = new DatabaseSync(path.join(dataDir,'book.sqlite'));
  for (const name of defaults.keys()) restore(db,name);
  db.close();
  book = createBookService({dataDir});
  for (const [name,expected] of defaults) {
    assert.equal(global(name).content,expected.content);
    assert.equal(book.promptHistory({scope:'worker',name}).length,2);
  }
  assert.equal(book.promptHistory(descriptor)[0].content,custom.content);
  const memoryInstructions = JSON.parse(global('memory_dream').content).messages;
  assert.doesNotMatch(memoryInstructions[1].content,/{{source_messages}}/);
  assert.match(memoryInstructions[0].content,/连续原文子串/);
  assert.doesNotMatch(memoryInstructions[0].content,/quote 用自然语言写明发布者/);
  await book.close();
  db = new DatabaseSync(path.join(dataDir,'book.sqlite'));
  restore(db,'memory_dream',true); db.close();
  book = createBookService({dataDir});
  assert.equal(book.previewPrompt({scope:'worker',name:'memory_dream'}).content,'正在编辑的自定义内容');
  assert.equal(book.promptHistory({scope:'worker',name:'memory_dream'}).length,1);
  assert.equal(book.promptHistory({scope:'worker',name:'persona_dream'}).length,2);
});
