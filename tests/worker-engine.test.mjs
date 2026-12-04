import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkerEngine, recoverEmotion, projectToneDialogs, sampleDialogs } from '../src/core/worker-engine.mjs';

const now = '2026-10-29T14:00:00.000Z';
const clone = value => structuredClone(value);
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const messages = Array.from({ length: 5 }, (_, index) => [
  { id: `u${index}`, role: 'user', text: `人类 ${index}`, time: `2026-10-29T0${index}:00:00Z`, conversationId: 'conversation' },
  { id: `a${index}`, role: 'assistant', text: `角色 ${index}`, time: `2026-10-29T0${index}:01:00Z`, conversationId: 'conversation', status: 'delivered', image_alt: ['真实图片说明'], url: 'private', run: 'internal' },
]).flat();
messages.push({ id: 'current', role: 'user', text: '当前问题', conversationId: 'conversation', time: now });
function setup(overrides = {}) {
  const saved = new Map(), commits = [], calls = [], notices = [], recalled = [];
  const snapshot = { variables: { persona_mutable: { trait: '沉静', habit: '阅读', dialogue: '原始样例' }, system_language: '简体中文', backgrounds: '背景', character_name: '助手', environment: '书房', language: '简体中文' },
    versions: { state: 1, memory: 1, persona: 1 }, sourceMessages: messages,
    persona: { profile: { name: '助手' }, persona: { immutable: { backgrounds: '背景', temper: '安静' }, mutable: { trait: '沉静', habit: '阅读', dialogue: '原始样例' } } },
    workMemory: { convolution: '旧摘要', in_time: [{ id: 'memory-1', time: now, desc: '一项约定', impression_score: 9 }, ...Array.from({length:5},(_,i)=>({id:'recent-'+i,desc:'近期记忆'}))] },
    state: { environment: '书房', emotion: { desc: '我很平静', pad: { p: 0.8, a: 0.4, d: -0.4 }, timestamp: '2026-10-29T13:00:00Z' } },
    emotionRecovery: { baseline: { p: 0, a: 0, d: 0 }, halfLifeMinutes: 60 } };
  const outputs = {
    emotion_update: { description: '我稍稍安心', pad: { p: 0.3, a: 0.1, d: 0.2 } },
    env_update: { description: '助手仍在书房，关上书页。', terminate: true },
    work_memory_convolution: '- [impression_score: 9/10] 10月29日｜仍有效的约定',
    memory_dream: { memories: [{ id: 'temp-1', time: null, covered: null, desc: '[impression_score: 9] 约定', evidence: [{ source_message: 'u0', quote: '人类 0' }] }], relations: [] },
    persona_dream: { trait: '沉静而专注', habit: '阅读', dialogue: '模型擅自改写' },
    dream: '# 沙之书\n我梦见书页变成沙。', diary: { emotion: 'calm', reasoning: '挑选已知片段', diary: '今天继续阅读。' },
    tone: '<dialog>你好</dialog>', speech: '你好', associate_memory: '约定 阅读',
  };
  const engine = createWorkerEngine({ clock: () => now, runtime: { runWorker: async () => assert.fail('Workers must not use DSH runtime') },
    workerClient: { request: async request => { calls.push(request); return { result: clone(outputs[request.name]) }; } },

    getConfig: name => ({ messages: [{ role: 'system', content: `worker=${name}` }, { role: 'user', content: '{{worker_input}}\n{{emotion}}\n{{tone_recent_dialogs}}\n{{associate_memory}}' }], response_format: { type: ['emotion_update', 'env_update', 'memory_dream', 'persona_dream', 'diary'].includes(name) ? 'json_object' : 'text' }, metadata: { provider: 'worker-provider', model: 'worker-model' } }),
    getSnapshot: () => clone(snapshot),
    recall: async input => { recalled.push(input); return { memories: [{ id: 'long-1', desc: '已有记忆' }], truncated: false }; },
    commit: async entry => { commits.push(clone(entry)); },
    saveTask: async task => { saved.set(task.id, clone(task)); }, listTasks: async () => [...saved.values()],
    dispatchTTM: async input => { notices.push(input); }, ...overrides,
  });
  return { engine, saved, commits, calls, notices, recalled, snapshot, outputs };
}

test('emotion input recovers explicit PAD once, carries independent model route, and commits real Worker output', async () => {
  const { engine, calls, commits } = setup();
  const result = await engine.run('emotion_update', { characterId: 'aiko', conversationId: 'conversation', input: '刚刚的一件新事情' });
  assert.equal(result.status, 'completed');
  assert.match(calls[0].messages[1].content, /"p":0.4,"a":0.2,"d":-0.2/);
  assert.equal(calls[0].provider, 'worker-provider'); assert.equal(calls[0].model, 'worker-model');
  assert.deepEqual(commits[0].result.pad, { p: 0.3, a: 0.1, d: 0.2 });
  assert.equal(commits[0].source.characterId, 'aiko');
  const unchanged = recoverEmotion({ state: { emotion: { pad: { p: 0.8 }, timestamp: '2020-01-01' } } }, now);
  assert.equal(unchanged.emotion.pad.p, 0.8);
  await engine.close();
});

test('environment terminate belongs only to the tool result; persistence sees description only', async () => {
  const { engine, commits } = setup();
  const result = await engine.run('env_update', { characterId: 'aiko', input: '我关上书页' });
  assert.equal(result.result.terminate, true);
  assert.deepEqual(commits[0].result, { description: '助手仍在书房，关上书页。' });
  await engine.close();
});

test('rolling Tone projects three complete turns without IDs/time/URL and preserves original XML after one invalid Client result', async () => {
  const projected = projectToneDialogs(messages, { conversationId: 'conversation' });
  assert.equal(projected.length, 6); assert.equal(projected[0].text, '人类 2');
  assert.deepEqual(Object.keys(projected[1]), ['role', 'text', 'image_alt']);
  let count = 0;
  const { engine, commits } = setup({ workerClient: { request: async request => { count++; assert.match(request.messages[1].content, /人类 2/); assert.doesNotMatch(request.messages[1].content, /人类 1|private|internal/); return { result: '<dialog>合并成一个</dialog>' }; } } });
  const result = await engine.run('tone', { characterId: 'aiko', conversationId: 'conversation', input: '<dialog>一</dialog><dialog>二</dialog>' });
  assert.equal(count, 1); assert.equal(result.status, 'completed'); assert.equal(result.fallback, true);
  assert.equal(result.result, '<dialog>一</dialog><dialog>二</dialog>'); assert.equal(commits.length, 0);
  await engine.close();
});

test('Tone uses one Client call with rolling context and rejects late cancelled results without DSH', async () => {
  const pending = deferred(), entered = deferred(); let calls = 0;
  const { engine, commits } = setup({ runtime: { runWorker: async () => assert.fail('Tone must not enter DSH') }, workerClient: { request: async request => {
    calls++; assert.equal(request.name, 'tone'); assert.match(request.messages[1].content, /人类 2/); assert.doesNotMatch(request.messages[1].content, /人类 1|private|internal/); assert.ok(request.signal); entered.resolve(); return pending.promise;
  } } });
  const running = engine.run('tone', { characterId: 'aiko', conversationId: 'conversation', input: '<dialog>原文</dialog>', taskId: 'cancel-client-tone' }); await entered.promise;
  const cancelling = engine.cancel('cancel-client-tone'); pending.resolve({ result: '<dialog>晚到的改写</dialog>' });
  const result = await running; await cancelling; assert.equal(result.status, 'cancelled'); assert.equal(calls, 1); assert.equal(commits.length, 0); assert.equal(result.fallback, undefined); await engine.close();
});

test('dream freezes the batch, retrieves actual associated memories, preserves dialogue and commits in order', async () => {
  const { engine, calls, commits, recalled } = setup();
  const result = await engine.run('dream_cycle', { characterId: 'aiko', conversationId: 'conversation' });
  assert.equal(result.status, 'completed');
  assert.deepEqual(calls.map(call => call.name), ['associate_memory', 'memory_dream', 'persona_dream', 'dream', 'work_memory_convolution']);
  assert.equal(recalled[0].query, '约定 阅读');
  assert.match(calls[1].messages[1].content, /已有记忆/);
  assert.deepEqual(commits.map(entry => entry.name), ['memory_dream', 'persona_dream', 'dream', 'work_memory_convolution', 'dream_work_memory']);
  assert.equal(commits[1].result.dialogue, '原始样例');
  assert.deepEqual(commits[3].source.frozenEntryIds, ['memory-1']);
  assert.deepEqual(commits[4].result, { content: '# 沙之书\n我梦见书页变成沙。', fiction: true });
  assert.equal('impression_score' in commits[4].result, false);
  await engine.close();
});

test('a fabricated evidence ID or quote fails before any long-memory commit', async () => {
  const { engine, outputs, commits } = setup();
  outputs.memory_dream.memories[0].evidence[0].quote = '不曾存在的原话';
  const result = await engine.run('memory_dream', { characterId: 'aiko' });
  assert.equal(result.status, 'failed'); assert.equal(result.code, 'INVALID_MEMORY_EVIDENCE'); assert.equal(commits.length, 0);
  await engine.close();
});

test('diary catch-up is bounded and ordered, updates state after all dates, and notifies once in original context', async () => {
  const { engine, calls, commits, notices } = setup();
  const result = await engine.run('diary_cycle', { characterId: 'aiko', conversationId: 'conversation', dates: ['2026-10-28', '2026-10-27'] });
  assert.equal(result.status, 'completed');
  assert.deepEqual(commits.filter(entry => entry.name === 'diary').map(entry => entry.source.date), ['2026-10-27', '2026-10-28']);
  assert.deepEqual(calls.slice(-2).map(call => call.name), ['env_update', 'emotion_update']);
  assert.equal(notices.length, 1); assert.equal(notices[0].conversationId, 'conversation'); assert.equal(notices[0].source.internal, true);
  const invalid = await engine.run('diary_cycle', { characterId: 'aiko', dates: ['2026-02-31'] }); assert.equal(invalid.code, 'INVALID_DIARY_DATES');
  const many = await engine.run('diary_cycle', { characterId: 'aiko', dates: Array.from({ length: 6 }, (_, index) => `2026-10-${20 + index}`) }); assert.equal(many.code, 'INVALID_DIARY_DATES');
  await engine.close();
});

test('cancel waits for late Client settlement and rejects its state write; speech without TTS is disabled', async () => {
  const pending = deferred(), entered = deferred();
  const { engine, commits } = setup({ workerClient: { request: async () => { entered.resolve(); return pending.promise; } } });
  const running = engine.run('emotion_update', { characterId: 'aiko', taskId: 'cancel-me' }); await entered.promise;
  const cancelling = engine.cancel('cancel-me'); pending.resolve({ result: { description: '晚到', pad: { p: 1, a: 1, d: 1 } } });
  assert.equal((await running).status, 'cancelled'); await cancelling; assert.equal(commits.length, 0);
  assert.equal((await engine.run('speech', { characterId: 'aiko', input: '朗读' })).code, 'TOOL_DISABLED');
  await engine.close();
});

test('durable ready result resumes without re-running or changing its idempotent commit; running recovery stays interrupted', async () => {
  const store = new Map(); let failOnce = true, firstCalls = 0;
  const first = setup({ saveTask: async task => store.set(task.id, clone(task)), listTasks: () => [...store.values()],
    workerClient: { request: async () => { firstCalls++; return { result: { description: '已生成的状态', terminate: false } }; } },
    commit: async () => { if (failOnce) { failOnce = false; throw new Error('commit unavailable'); } } });
  const failed = await first.engine.run('env_update', { characterId: 'aiko', taskId: 'retry-commit' });
  assert.equal(failed.status, 'failed'); assert.equal(firstCalls, 1); assert.equal(store.get('retry-commit').steps[0].status, 'ready'); await first.engine.close();
  store.set('unknown-run', { id: 'unknown-run', engine: 'suna-worker-v1', type: 'env_update', args: { characterId: 'aiko' }, status: 'running', steps: [] });
  let calls = 0; const commits = [];
  const second = setup({ listTasks: () => [...store.values()], saveTask: async task => store.set(task.id, clone(task)), workerClient: { request: async () => { calls++; throw new Error('must not repeat'); } }, commit: async entry => commits.push(entry) });
  await second.engine.start(); assert.equal(second.engine.getTask('unknown-run').status, 'interrupted');
  const resumed = await second.engine.resume('retry-commit'); assert.equal(resumed.status, 'completed'); assert.equal(calls, 0);
  assert.equal(commits[0].taskId, 'retry-commit:env_update'); assert.equal(commits[0].result.description, '已生成的状态');
  await second.engine.close();
});

test('enqueue is durably accepted and idempotent; close rejects new tasks and drains queued cancellations', async () => {
  const entered = deferred(), pending = deferred();
  const { engine, saved } = setup({ maxConcurrent: 1, workerClient: { request: async () => { entered.resolve(); return pending.promise; } } });
  const accepted = await engine.enqueue('env_update', { characterId: 'aiko', taskId: 'queued-task' }); assert.equal(accepted.duplicate, false);
  await entered.promise;
  assert.equal((await engine.enqueue('env_update', { characterId: 'aiko', taskId: 'queued-task' })).duplicate, true);
  await engine.enqueue('env_update', { characterId: 'aiko', taskId: 'waiting-task' });
  const closing = engine.close(); pending.resolve({ result: { description: 'late', terminate: false } }); await closing;
  assert.equal(saved.get('queued-task').status, 'cancelled'); assert.equal(saved.get('waiting-task').status, 'cancelled');
  await assert.rejects(engine.run('env_update', { characterId: 'aiko' }), { code: 'CLOSED' });
});

test('dialog sampling is bounded, ordered and excludes unfinished turns', () => {
  const uniform = sampleDialogs(messages, { limit: 3 }); assert.equal(uniform.length, 3); assert.equal(uniform[0][0].text, '人类 0'); assert.equal(uniform[2][0].text, '人类 4');
  assert.deepEqual(uniform.flat().map(message => message.id), ['u0', 'a0', 'u2', 'a2', 'u4', 'a4']);
  assert.ok(uniform.flat().every(message => message.conversationId === 'conversation'));
  assert.ok(uniform.flat().every(message => message.id !== 'current'));
});

test('one character keeps app/channel direct/group task routing and Tone history separate', async () => {
  const contexts = ['app-direct', 'app-group', 'channel-direct', 'channel-group'];
  const snapshots = [], commits = [];
  const { engine, snapshot } = setup({
    getSnapshot: async request => { snapshots.push(request); return { ...clone(snapshot), sourceMessages: contexts.flatMap(conversationId => [
      { id: `${conversationId}:u`, role: 'user', text: `${conversationId}的问题`, conversation_id: conversationId },
      { id: `${conversationId}:a`, role: 'assistant', text: `${conversationId}的回复`, conversation_id: conversationId },
      { id: `${conversationId}:next`, role: 'user', text: '下一轮', conversation_id: conversationId },
    ]) }; }, commit: async entry => commits.push(entry),
  });
  const results = await Promise.all(contexts.map(conversationId => engine.run('env_update', { characterId: 'aiko', conversationId, input: conversationId })));
  assert.ok(results.every(result => result.status === 'completed'));
  assert.deepEqual(new Set(commits.map(entry => entry.source.conversationId)), new Set(contexts));
  assert.equal(new Set(results.map(result => result.id)).size, 4);
  const mixed = (await snapshots).length; assert.equal(mixed, 4);
  const all = contexts.flatMap(conversation_id => [{ role: 'user', text: conversation_id, conversation_id }, { role: 'assistant', text: 'reply', conversation_id }, { role: 'user', text: 'current', conversation_id }]);
  assert.equal(projectToneDialogs(all, { conversationId: 'channel-group' })[0].text, 'channel-group');
  assert.equal(projectToneDialogs(all, { conversationId: 'channel-group' }).length, 2);
  await engine.close();
});

test('persisted terminal tasks are loaded by ID for reads, deduplication and resume, including newly settled tasks',async t=>{
 const persisted=new Map(),reads=[];
 const {engine,calls}=setup({
   listTasks:()=>[],readTask:id=>{reads.push(id);return clone(persisted.get(id));},
   saveTask:task=>persisted.set(task.id,clone(task)),
 });
 t.after(()=>engine.close());
 persisted.set('history',{id:'history',engine:'suna-worker-v1',type:'tone',status:'completed',args:{characterId:'aiko'},result:'saved'});
 assert.equal((await engine.start()).recovered,0);assert.equal(reads.length,0);
 assert.equal((await engine.enqueue('tone',{characterId:'aiko',taskId:'history'})).duplicate,true);
 assert.equal((await engine.resume('history')).result,'saved');assert.equal(calls.length,0);
 await engine.run('tone',{taskId:'new',characterId:'aiko',input:'<dialog>你好</dialog>'});await engine.drain();
 reads.length=0;
 assert.equal(engine.getTask('new').status,'completed');assert.deepEqual(reads,['new']);
 assert.equal(engine.getTask('unknown'),null);
});

test('Tone runs during saturated cross-role dreams and a cancelled queued dream never dispatches', async () => {
  const held = deferred(), entered = deferred(), seen = [];
  const { engine, outputs } = setup({workerClient: {request: async request => {
    seen.push(request.name);
    if (seen.filter(name => name === 'associate_memory').length === 3) entered.resolve();
    if (request.name !== 'tone') await held.promise;
    return {result: clone(outputs[request.name])};
  }}});
  const dreams = Array.from({length:4}, (_,i) => engine.run('dream_cycle',{
    characterId:'role'+i, conversationId:'conversation', taskId:'dream-'+i
  }));
  try {
    await entered.promise;
    const running = await engine.run('tone',{characterId:'other',conversationId:'conversation',input:'<dialog>你好</dialog>'});
    assert.equal(running.status,'completed');
    assert.equal(seen.filter(name => name === 'tone').length,1);
    assert.equal(seen.filter(name => name === 'associate_memory').length,3);
    assert.equal((await engine.cancel('dream-3')).status,'cancelled');
  } finally {
    held.resolve();
    await Promise.all(dreams);
    await engine.close();
  }
});
