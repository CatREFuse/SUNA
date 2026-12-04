import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {resolveDevelopmentWorkspace} from '../plugins/suna-dsh/development-workspace.mjs';
import {createBookService} from '../src/core/book-service.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return {promise, resolve}; };
async function eventually(check, message = 'condition was not reached', timeout = 2500) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (check()) return; await wait(5); }
  assert.fail(message);
}
async function fixture(t, {run, runtime: runtimeOptions = {}, channels = {}, ...options} = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'suna-scheduler-core-')), calls = [];
  const runtime = {run: async request => { calls.push(request); return run ? run(request, calls.length) : request.tools.no_reply({}); }, ...runtimeOptions};
  // Explicit Client adapter: these existing tests exercise DSH dispatch, not
  // live model selection. The production group-decision path still runs.
  const workerClient={request:async request=>{assert.equal(request.name,'group_scheduler');const input=JSON.parse(request.messages[1].content);return {result:input.decisionWindow?{decisions:input.candidates.map(candidate=>({characterId:candidate.characterId,shouldReply:true,reason:'isolated decision',resolvedReferences:[]}))}:{characterIds:input.candidates.map(candidate=>candidate.characterId)}};}};
  let book = createBookService({dataDir, runtime, channels, workerClient, ...options});
  book.setSettings({developerMode: true, toneEnabled: false, background: {enabled: false, diaryEnabled: false}, groupScheduler: {enabled: true, idleMs: 20, maxWaitMs: 100}, channelGroupScheduler:{enabled:true,idleMs:20,directDebounceMs:0,followupBatches:0,characterMessages:true,messageThreshold:1000}});
  book.updateCharacter('aiko', {accounts: [{channel: 'onebot', platform: 'qq', accountId: 'test', userId: 'bot-a'}]});
  t.after(async () => { await book.close(); await rm(dataDir, {recursive: true, force: true}); });
  return {
    calls, dataDir,
    get book() { return book; },
    async reopen() { await book.close(); book = createBookService({dataDir, runtime, channels, workerClient, ...options}); return book; },
    rows(sql, ...args) { const db = new DatabaseSync(path.join(dataDir, 'book.sqlite')); try { return db.prepare(sql).all(...args); } finally { db.close(); } },
  };
}
let targetCounter = 0;
const group = (book, patch = {}) => book.createConversation({title: '调度集成测试', kind: 'group', channel: 'onebot', participantIds: ['aiko'], replyEnabled: true, scheduler: {enabled: true}, channelTarget: {platform: 'qq', accountId: 'test', kind: 'group', targetId: `group-${++targetCounter}`}, ...patch});
const incoming = (book, conv, id, patch = {}) => book.ingestChannelEvent({conversationId: conv.id, messageId: id, text: id, sender: {id: 'visitor', name: '访客'}, ...patch});
const runs = (book, conv) => book.snapshot().runs.filter(run => run.conversationId === conv.id);
const finished = (book, conv) => runs(book, conv).every(run => !['queued', 'running'].includes(run.status));
const digest = text => createHash('sha256').update(text).digest('hex');

test('an ambient batch consumes every source durably and replay of an early member never reruns', async t => {
  const f = await fixture(t), c = group(f.book);
  const early = await incoming(f.book, c, 'early');
  const late = await incoming(f.book, c, 'late');
  await eventually(() => f.calls.length === 1 && finished(f.book, c));
  assert.match(f.calls[0].inputPrompt, /early/);
  assert.match(f.calls[0].inputPrompt, /late/);
  assert.deepEqual(new Set(runs(f.book, c)[0].triggerIds), new Set([early.message.id, late.message.id]));
  await incoming(f.book, c, 'early');
  await wait(50);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.rows('SELECT state FROM group_dispatch WHERE conversation_id=?', c.id).map(row => row.state), ['silent', 'silent']);
  await f.reopen();
  await incoming(f.book, c, 'early');
  await wait(40);
  assert.equal(f.calls.length, 1);
});

test('direct mentions consume pending content but derive authority only from the direct sender', async t => {
  const f = await fixture(t, {
    channels: {permissionStatus: () => ({ready: true}), isAdministrator: ({sender}) => sender.id === 'owner'},
    run: async request => {
      await assert.rejects(request.tools.recall_memory({query: 'background owner must not grant visitor access'}), {code: 'permission.denied'});
      return request.tools.no_reply({});
    },
  }), c = group(f.book, {scheduler: {enabled: true, idleMs: 500, maxWaitMs: 1000}});
  f.book.setSettings({ownerBindings: [{channel: 'onebot', platform: 'qq', accountId: 'test', userId: 'owner'}]});
  const early = await incoming(f.book, c, 'owner-background', {text: 'owner secret source text', sender: {id: 'owner', name: '主人'}});
  const direct = await incoming(f.book, c, 'direct-visitor', {text: 'visitor direct text', mentionIds: ['aiko']});
  assert.equal(f.calls.length, 1);
  const request = f.calls[0];
  assert.equal(request.route, 'direct');
  assert.equal(request.authority.isOwner, false);
  assert.equal(request.authority.sender.id, 'visitor');
  assert.match(request.inputPrompt, /owner secret source text/);
  assert.match(request.inputPrompt, /visitor direct text/);
  assert.deepEqual(new Set(direct.runs[0].triggerIds), new Set([direct.message.id]));
  assert.equal(f.book.snapshot().pending.length, 0);
});

test('busy idle arrivals coalesce and a queued direct run consumes the complete pending batch', async t => {
  const gate = deferred(); t.after(() => gate.resolve());
  const f = await fixture(t, {run: async (request, number) => { if (number === 1) await gate.promise; return request.tools.no_reply({}); }}), c = group(f.book);
  const first = incoming(f.book, c, 'first-direct', {mentionIds: ['aiko']});
  await eventually(() => f.calls.length === 1);
  await incoming(f.book, c, 'ambient-1'); await wait(30);
  await incoming(f.book, c, 'ambient-2'); await wait(30);
  await incoming(f.book, c, 'ambient-3'); await wait(30);
  assert.equal(f.calls.length, 1);
  assert.equal(f.book.snapshot().pending.length, 1);
  assert.equal(f.book.snapshot().pending[0].messageCount, 3);
  const direct = incoming(f.book, c, 'second-direct', {mentionIds: ['aiko']});
  await wait(5);
  assert.deepEqual(f.book.snapshot().pending.map(job=>job.messageCount).sort((a,b)=>a-b),[],'wake resets the pending ambient window and queues directly on the role');
  gate.resolve();
  await Promise.all([first, direct]);
  assert.deepEqual(f.calls.map(request => request.route), ['direct', 'direct']);
  for (const text of ['ambient-1', 'ambient-2', 'ambient-3', 'second-direct']) assert(f.calls[1].inputPrompt.includes(text));
  await wait(40);
  assert.equal(f.calls.length, 2);
  assert.equal(f.book.snapshot().pending.length,0,'the direct dispatch absorbs the pending ambient source without a third run');
});

test('continuous Channel traffic reaches its message threshold before idle instead of relying on legacy maximum wait', async t => {
  const f = await fixture(t), c = group(f.book, {scheduler: {enabled: true, idleMs: 80, messageThreshold: 6}});
  const started = Date.now();
  for (let i = 0; i < 12 && f.calls.length === 0; i++) { await incoming(f.book, c, `hot-${i}`); await wait(20); }
  assert.equal(f.calls.length, 1);
  assert(Date.now() - started < 400);
  assert(f.calls[0].inputPrompt.includes('hot-0'));
});

test('desktop ambient traffic still reaches legacy maximum wait before the idle boundary',async t=>{
  const f=await fixture(t),c=f.book.createConversation({title:'desktop legacy wait',kind:'group',channel:'desktop',participantIds:['aiko'],scheduler:{enabled:true,idleMs:80,maxWaitMs:120}});
  const started=Date.now();
  for(let i=0;i<12&&f.calls.length===0;i++){await f.book.sendMessage({conversationId:c.id,text:`desktop-hot-${i}`});await wait(20);}
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].conversation.channel,'desktop');assert(Date.now()-started<400);assert.match(f.calls[0].inputPrompt,/desktop-hot-0/);
});

test('ordinary desktop ambient runs bind a local owner project as read-only',async t=>{
  const project=await realpath(await mkdtemp(path.join(tmpdir(),'suna-desktop-ambient-project-')));
  t.after(()=>rm(project,{recursive:true,force:true}));
  let accepted,child;
  const f=await fixture(t,{runtime:{resolveDevelopmentWorkspace:request=>resolveDevelopmentWorkspace({...request,policy:{sandbox:'read-only'}})},async run(request){
    if(request.delegatedTask){
      child=request;
      return request.tools.submit_task_result({text:'checked'});
    }
    if(request.route==='ambient'){
      assert.equal(request.hostFilesystemAuthority?.mode,'administrator-read');
      accepted=await request.tools.start_task({prompt:'Read the project',callback_msg:'Report what was read',project_directory:project});
    }
    return request.tools.no_reply({});
  }});
  const conv=f.book.createConversation({kind:'group',channel:'desktop',participantIds:['aiko'],scheduler:{enabled:true,idleMs:10,maxWaitMs:100}});
  await f.book.start();
  await f.book.sendMessage({conversationId:conv.id,text:'Check the isolated project.'});
  await eventually(()=>Boolean(child),'local owner did not start read task',9000);
  assert(accepted.task_id??accepted.uid);
  assert.equal(child.workspace,project);
  assert.equal(child.hostFilesystemAuthority?.mode,'administrator-read');
  assert.equal(child.scopedDevelopment,false);
});

test('conversation overrides, null inheritance, strict schema and conflict saves remain isolated and atomic', async t => {
  const f = await fixture(t), fast = group(f.book, {scheduler: {enabled: true, idleMs: 10}}), slow = group(f.book, {scheduler: {enabled: true, idleMs: 500, maxWaitMs: 1000}});
  await incoming(f.book, fast, 'fast'); await incoming(f.book, slow, 'slow');
  await eventually(() => f.calls.length === 1);
  assert.equal(f.calls[0].conversation.id, fast.id);
  const before = f.book.snapshot().conversations.find(c => c.id === slow.id);
  for (const scheduler of [{idleMs: '10'}, {idleMs: 1}, {cooldownMs: -1}, {unknown: 10}, {constructor: 10}]) {
    assert.throws(() => f.book.updateConversation(slow.id, {title: 'must not save', scheduler}), {code: 'INVALID_REPLY_SETTINGS'});
    assert.deepEqual(f.book.snapshot().conversations.find(c => c.id === slow.id), before);
  }
  assert.throws(() => f.book.updateConversation(slow.id, {title: 'must not save', scheduler: {idleMs: 10}, expectedVersion: before.version - 1}), {code: 'VERSION_CONFLICT'});
  assert.deepEqual(f.book.snapshot().conversations.find(c => c.id === slow.id), before);
  const changed = f.book.updateConversation(slow.id, {scheduler: {idleMs: null, maxWaitMs: null}, expectedVersion: before.version});
  assert.equal(changed.scheduler.idleMs, undefined);
  assert.equal(changed.schedulerEffective.idleMs, 20);
  assert.equal(changed.schedulerEffective.maxWaitMs, 100);
  await eventually(() => f.calls.length === 2);
  const settings = f.book.snapshot().settings;
  assert.throws(() => f.book.setSettings({theme: 'bad-theme', groupScheduler: {idleMs: null}}), {code: 'INVALID_GROUP_SCHEDULER'});
  assert.deepEqual(f.book.snapshot().settings, settings);
  await f.reopen();
  const saved = f.book.snapshot().conversations.find(c => c.id === slow.id);
  assert.equal(saved.scheduler.idleMs, undefined);
  assert.equal(saved.schedulerEffective.idleMs, 20);
  assert.equal(f.book.snapshot().conversations.find(c => c.id === fast.id).schedulerEffective.idleMs, 10);
});

test('two always-speaking roles stop at the automatic-turn cap and a new human message restores participation', async t => {
  const f = await fixture(t, {run: request => request.tools.send_message({text: `reply by ${request.character.id}`}), channels: {send: async () => ({ok: true})}});
  const other = f.book.createCharacter({name: '第二角色'}), c = group(f.book, {participantIds: ['aiko', other.id], scheduler: {enabled: true, idleMs: 10, maxAutoTurns: 2}});
  const first = await incoming(f.book, c, 'first-human', {mentionIds: ['aiko']});
  await eventually(() => runs(f.book, c).some(run => run.code === 'GROUP_AUTO_LIMIT') && finished(f.book, c));
  assert.equal(f.calls.length, 3);
  assert.equal(f.rows('SELECT * FROM group_auto_turns WHERE conversation_id=?', c.id).length, 2);
  await wait(50);
  assert.equal(f.calls.length, 3);
  await incoming(f.book, c, 'next-human', {mentionIds: ['aiko']});
  await eventually(() => f.calls.length === 6 && finished(f.book, c));
  assert.equal(f.rows('SELECT * FROM group_auto_turns WHERE conversation_id=?', c.id).length, 4);
  assert(f.rows('SELECT root_id FROM group_auto_turns WHERE conversation_id=?', c.id).some(row => row.root_id === first.message.id));
});

test('zero automatic turns still permits ordinary human-triggered ambient runs', async t => {
  const f = await fixture(t, {run: request => request.tools.send_message({text: 'human reply'}), channels: {send: async () => ({ok: true})}});
  const other = f.book.createCharacter({name: '第二角色'}), c = group(f.book, {participantIds: ['aiko', other.id], scheduler: {enabled: true, idleMs: 10, maxAutoTurns: 0}});
  await incoming(f.book, c, 'human');
  await eventually(() => f.calls.length === 2 && finished(f.book, c) && f.book.snapshot().pending.length === 0);
  await wait(50);
  assert.equal(f.calls.length, 2);
  assert.equal(f.rows('SELECT * FROM group_auto_turns WHERE conversation_id=?', c.id).length, 0);
});

test('input admission requires the exact digest and commits every batch source even if delivery fails', async t => {
  const gate = deferred(); t.after(() => gate.resolve());
  let active;
  const f = await fixture(t, {run: async request => { active = request; await gate.promise; return request.tools.send_message({text: 'delivery will fail'}); }, channels: {send: async () => ({ok: false, error: 'controlled transport failure'})}}), c = group(f.book);
  const one = await incoming(f.book, c, 'one'), two = await incoming(f.book, c, 'two');
  await eventually(() => !!active);
  const event = {type: 'input-admitted', contextId: active.contextId, inputDigest: 'wrong', messageId: 'dsh-admitted', sessionId: 'session-1'};
  active.onEvent(event);
  assert(f.rows('SELECT admission_id FROM group_dispatch WHERE conversation_id=?', c.id).every(row => row.admission_id === null));
  active.onEvent({...event, inputDigest: digest(active.inputPrompt)});
  assert.deepEqual(new Set(f.rows('SELECT source_id FROM group_dispatch WHERE conversation_id=? AND admission_id=?', c.id, 'dsh-admitted').map(row => row.source_id)), new Set([one.message.id, two.message.id]));
  gate.resolve();
  await eventually(() => finished(f.book, c));
  assert.equal(runs(f.book, c)[0].status, 'failed');
  assert.equal(runs(f.book, c)[0].admissionId, 'dsh-admitted');
  await incoming(f.book, c, 'one'); await incoming(f.book, c, 'two'); await wait(50);
  assert.equal(f.calls.length, 1);
});

test('cancelled pending sources do not replay after reenabling or reopening the service', async t => {
  const f = await fixture(t), c = group(f.book, {scheduler: {enabled: true, idleMs: 500, maxWaitMs: 1000}});
  await incoming(f.book, c, 'cancelled-pending');
  f.book.updateConversation(c.id, {scheduler: {enabled: false}});
  assert.equal(f.book.snapshot().pending.length, 0);
  f.book.updateConversation(c.id, {scheduler: {enabled: true, idleMs: 10}});
  await incoming(f.book, c, 'cancelled-pending'); await wait(40);
  assert.equal(f.calls.length, 0);
  await incoming(f.book, c, 'pending-at-close');
  await f.reopen();
  await incoming(f.book, c, 'pending-at-close'); await wait(40);
  assert.equal(f.calls.length, 0);
  await incoming(f.book, c, 'fresh');
  await eventually(() => f.calls.length === 1);
});

test('queued Channel dispatch protects its direct trigger within 32 rows, drops expired ambient input and freezes out later arrivals', async t => {
  const gate = deferred(),secondGate=deferred(),secondEntered=deferred(); t.after(() => {gate.resolve();secondGate.resolve();});
  const f = await fixture(t, {run: async (request, number) => { if (number === 1) await gate.promise;else if(number===2){secondEntered.resolve(request);await secondGate.promise;}return request.tools.no_reply({}); }}), c = group(f.book, {scheduler: {enabled: true, idleMs: 60000, maxWaitMs: 60000}});
  const first = incoming(f.book, c, 'blocker', {mentionIds: ['aiko']}); await eventually(() => f.calls.length === 1);
  const early = await incoming(f.book, c, 'old-batch-source', {text: 'OLD_BATCH_MUST_SURVIVE'});
  for (let i = 0; i < 1005; i++) await incoming(f.book, c, `intermediate-${i}`, {dispatch: false});
  const direct = incoming(f.book, c, 'frozen-direct', {mentionIds: ['aiko']});
  const boundary=f.book.snapshot().messages.find(message=>message.conversationId===c.id&&message.externalId==='frozen-direct');
  assert(boundary);
  const expected=f.book.snapshot().messages.filter(message=>message.conversationId===c.id).slice(-32);
  for (let i = 0; i < 1005; i++) await incoming(f.book, c, `queued-${i}`, {text: `BEFORE_DISPATCH_${i}`, dispatch: false});
  gate.resolve();await first;await secondEntered.promise;
  const watermark=runs(f.book,c).find(run=>run.triggerId===boundary.id).inputUpperSequence;
  for(let i=0;i<10;i++)await incoming(f.book,c,`future-${i}`,{text:`AFTER_DISPATCH_MUST_NOT_LEAK_${i}`,dispatch:false});
  secondGate.resolve();await direct;
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].messages.length,32);
  assert.deepEqual(f.calls[1].messages.map(message=>message.id),expected.map(message=>message.id));
  assert.equal(f.calls[1].messages.at(-1).id,boundary.id);
  
  assert.equal(watermark,boundary.sequence);
  assert(f.calls[1].messages.every(message=>message.sequence<=watermark));
  assert.equal(f.calls[1].messages.some(message=>message.id===early.message.id),false);
  assert(!f.calls[1].inputPrompt.includes('OLD_BATCH_MUST_SURVIVE'));
  assert(!f.calls[1].inputPrompt.includes('BEFORE_DISPATCH_1004'));
  assert(!f.calls[1].inputPrompt.includes('AFTER_DISPATCH_MUST_NOT_LEAK'));
  assert(!f.calls[1].messages.some(message => message.text.includes('AFTER_DISPATCH_MUST_NOT_LEAK')));
});

test('an abort-ignoring runtime returns within grace, quarantines only its context and cannot write late', async t => {
  const gate = deferred(); t.after(() => gate.resolve());
  let retained;
  const f = await fixture(t, {cancellationGraceMs: 10, channels: {permissionStatus: () => ({ready: true}), isAdministrator: () => true}, run: async (request, number) => { if (number === 1) { retained = request; await gate.promise; return {}; } return request.tools.no_reply({}); }}), c = group(f.book), other = group(f.book);
  const first = incoming(f.book, c, 'stuck', {mentionIds: ['aiko']}); await eventually(() => !!retained);
  const cancelledAt = Date.now(); f.book.cancelConversation(c.id);
  const result = await Promise.race([first, wait(500).then(() => assert.fail('cancel exceeded bounded grace'))]);
  assert(Date.now() - cancelledAt < 500);
  assert.equal(result.runs[0].status, 'cancelled');
  let blockedSettled=false;
  const blocked=incoming(f.book,c,'quarantined',{mentionIds:['aiko']}).then(result=>{blockedSettled=true;return result;});
  await wait(20);assert.equal(blockedSettled,false,'a new direct window must wait for the quarantined runtime tail');
  assert.equal(f.calls.length, 1);
  const allowed = await incoming(f.book, other, 'other-context', {mentionIds: ['aiko']});
  assert.equal(allowed.runs[0].status, 'silent');
  const priorMessages = f.book.snapshot().messages.length;
  await assert.rejects(retained.tools.send_message({text: 'late send'}), {code: 'RUN_CANCELLED'});
  await assert.rejects(retained.tools.add_work_memory({content: 'late memory', impression_score: 1}), {code: 'RUN_CANCELLED'});
  retained.onEvent({type: 'input-admitted', contextId: retained.contextId, inputDigest: digest(retained.inputPrompt), messageId: 'late-admission', sessionId: 'late-session'});
  assert.equal(f.book.snapshot().messages.length, priorMessages);
  assert.equal(f.rows("SELECT * FROM entities WHERE kind='memory'").length, 0);
  assert.equal(f.rows('SELECT * FROM group_dispatch WHERE admission_id=?', 'late-admission').length, 0);
  gate.resolve();assert.equal((await blocked).runs[0].status,'silent');await wait(20);
  const restored = await incoming(f.book, c, 'restored', {mentionIds: ['aiko']});
  assert.equal(restored.runs[0].status, 'silent');
});

test('explicit cancellation bounds an abort-ignoring model and releases the global slot for another context', async t => {
  const gate = deferred(); t.after(() => gate.resolve());
  const f = await fixture(t, {maxConcurrentRuns: 1, cancellationGraceMs: 10, run: async (request, number) => { if (number === 1) { await gate.promise; return {}; } return request.tools.no_reply({}); }}), c = group(f.book, {scheduler: {enabled: true, runTimeoutMs: 1000}}), other = group(f.book);
  const first = incoming(f.book, c, 'timeout', {mentionIds: ['aiko']}); await eventually(() => f.calls.length === 1);
  const second = incoming(f.book, other, 'queued-other-context', {mentionIds: ['aiko']});
  f.book.cancelConversation(c.id);
  const result = await first;
  assert.equal(result.runs[0].status, 'cancelled');
  assert.equal((await second).runs[0].status, 'silent');
  gate.resolve();
});

test('natural role output freezes each recipient lease at first admission and never revives it after generation changes', async t => {
  let generation = 'before';
  const f = await fixture(t, {
    run: request => request.character.id === 'aiko' ? request.tools.send_message({text: 'natural role output'}) : request.tools.no_reply({}),
    channels: {
      canReply: ({replyLease}) => replyLease === undefined || replyLease.generation === generation,
      replyLease: () => ({generation}),
      send: async () => ({ok: true, messageId: 'natural-output-receipt'}),
    },
  });
  const other = f.book.createCharacter({name: '接收角色'}), c = group(f.book, {participantIds: ['aiko', other.id], scheduler: {enabled: true, idleMs: 80}});
  await incoming(f.book, c, 'human-source', {mentionIds: ['aiko'], roleEligibility: {aiko: true, [other.id]: false}, replyLeases: {aiko: {generation}}});
  const output = f.book.snapshot().messages.find(message => message.conversationId === c.id && message.text === 'natural role output');
  assert(output);
  assert.equal(f.book.snapshot().pending.filter(job => job.characterId === other.id).length, 1);
  const admitted = f.rows('SELECT * FROM group_dispatch WHERE conversation_id=? AND character_id=? AND source_id=?', c.id, other.id, output.id)[0];
  assert.equal(admitted.state, 'pending');
  assert.deepEqual(JSON.parse(admitted.reply_lease), {generation: 'before'});
  generation = 'after';
  await wait(130);
  assert.deepEqual(f.calls.map(request => request.character.id), ['aiko']);
  const cancelled = f.rows('SELECT * FROM group_dispatch WHERE conversation_id=? AND character_id=? AND source_id=?', c.id, other.id, output.id)[0];
  assert.equal(cancelled.state, 'cancelled');
  assert.deepEqual(JSON.parse(cancelled.reply_lease), {generation: 'before'});
  await incoming(f.book, c, 'fresh-generation', {mentionIds: [other.id], roleEligibility: {aiko: false, [other.id]: true}, replyLeases: {[other.id]: {generation}}});
  assert.deepEqual(f.calls.map(request => request.character.id), ['aiko', other.id]);
});

test('later-role mention of an old source absorbs newer pending input and admits only source IDs actually presented', async t => {
  const f = await fixture(t, {run: async request => {
    request.onEvent({type: 'input-admitted', contextId: request.contextId, inputDigest: digest(request.inputPrompt), messageId: 'later-role-admission', sessionId: 'later-role-session'});
    return request.tools.no_reply({});
  }}), c = group(f.book, {scheduler: {enabled: true, idleMs: 1000}});
  const old = await incoming(f.book, c, 'old-source', {text: 'OLD_SOURCE_BODY', roleEligibility: {aiko: false}});
  const later = f.book.createCharacter({name: '后加入角色'});
  f.book.addParticipants(c.id, [later.id]);
  const newer = await incoming(f.book, c, 'newer-source', {text: 'NEWER_PENDING_BODY', roleEligibility: {aiko: false, [later.id]: true}});
  assert.equal(f.book.snapshot().pending.length, 1);
  const replay = await incoming(f.book, c, 'old-source', {text: 'OLD_SOURCE_BODY', mentionIds: [later.id], roleEligibility: {[later.id]: true}});
  assert.equal(replay.duplicate, true);
  assert.equal(f.calls.length, 1);
  const request = f.calls[0], run = runs(f.book, c).find(run => run.characterId === later.id);
  assert.equal(request.route, 'direct');
  assert.equal(run.triggerId, old.message.id);
  assert.equal(run.inputUpperSequence, old.message.sequence);
  assert(request.inputPrompt.includes('OLD_SOURCE_BODY'));
  assert(!request.inputPrompt.includes('NEWER_PENDING_BODY'));
  const presented = new Set(request.messages.map(message => message.id));
  assert(presented.has(old.message.id));
  assert(!presented.has(newer.message.id));
  assert.deepEqual(new Set(run.triggerIds), new Set([old.message.id]));
  assert.deepEqual(new Set(run.admittedSourceIds), new Set(run.triggerIds));
  assert(run.admittedSourceIds.every(id => presented.has(id)));
  const admitted = f.rows('SELECT source_id,admission_id FROM group_dispatch WHERE conversation_id=? AND character_id=?', c.id, later.id);
  assert.deepEqual(new Set(admitted.map(row => row.source_id)), new Set([old.message.id, newer.message.id]));
  assert.equal(admitted.find(row=>row.source_id===old.message.id).admission_id,'later-role-admission');assert.equal(admitted.find(row=>row.source_id===newer.message.id).admission_id,null);
  assert.equal(f.book.snapshot().pending.length, 0);
});

test('close finishes within 100ms when capability discovery ignores abort and late resolution cannot write', async t => {
  const entered = deferred(), gate = deferred(); t.after(() => gate.resolve());
  const f = await fixture(t, {
    cancellationGraceMs: 0,
    directInputTimers: {now: () => Date.now() * 100, setTimeout: (fn, ms) => setTimeout(fn, Math.ceil(ms / 100))},
    runtime: {getModelCapabilities: async () => { entered.resolve(); await gate.promise; return {imageInput: true, ephemeralTransport: true}; }},
    toolServices: {screenAccess: {capture: async () => assert.fail('late capability discovery must not capture screens')}},
  });
  const sending = f.book.sendMessage({conversationId: 'welcome', text: 'pending capabilities'});
  await entered.promise;
  const closing = f.book.close();
  let timer;
  try {
    await Promise.race([closing, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('close exceeded 100ms')), 100); })]);
  } finally { clearTimeout(timer); }
  const accepted=(await sending).runs[0];
  const interrupted=JSON.parse(f.rows('SELECT payload FROM runs WHERE id=?',accepted.id)[0].payload);
  assert.equal(interrupted.status, 'failed');assert.equal(interrupted.code, 'RUN_SHUTDOWN');
  assert.equal(f.calls.length, 0);
  const before = {
    messages: f.rows('SELECT * FROM messages ORDER BY sequence'),
    contexts: f.rows("SELECT * FROM entities WHERE kind='context' ORDER BY id"),
    logs: f.rows('SELECT * FROM logs ORDER BY sequence'),
    runs: f.rows('SELECT * FROM runs ORDER BY id'),
  };
  gate.resolve(); await wait(20);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.rows('SELECT * FROM messages ORDER BY sequence'), before.messages);
  assert.deepEqual(f.rows("SELECT * FROM entities WHERE kind='context' ORDER BY id"), before.contexts);
  assert.deepEqual(f.rows('SELECT * FROM logs ORDER BY sequence'), before.logs);
  assert.deepEqual(f.rows('SELECT * FROM runs ORDER BY id'), before.runs);
});

test('a newer human source determines the batch root even when an older human run publishes a late role reply', async t => {
  const entered = deferred(), gate = deferred(); t.after(() => gate.resolve());
  const f = await fixture(t, {run: async (request, number) => {
    if (number === 1) { entered.resolve(); await gate.promise; return request.tools.send_message({text: 'LATE_OLD_ROOT_OUTPUT'}); }
    return request.tools.no_reply({});
  }});
  const c = f.book.createConversation({kind: 'group', participantIds: ['aiko'], scheduler: {enabled: true, idleMs: 80, maxWaitMs: 200, maxAutoTurns: 1}});
  const old = f.book.sendMessage({conversationId: c.id, text: 'old human', mentionIds: ['aiko']});
  await entered.promise;
  const other = f.book.createCharacter({name: '接收新消息的角色'});
  f.book.addParticipants(c.id, [other.id]);
  const newer = await f.book.sendMessage({conversationId: c.id, text: 'new human'});
  gate.resolve(); await old;
  await eventually(() => runs(f.book, c).some(run => run.characterId === other.id) && finished(f.book, c));
  const output = f.book.snapshot().messages.find(message => message.conversationId === c.id && message.text === 'LATE_OLD_ROOT_OUTPUT');
  const run = runs(f.book, c).find(run => run.characterId === other.id);
  assert(output);
  assert.notEqual(output.groupRootId, newer.message.id);
  assert.deepEqual(new Set(run.triggerIds), new Set([newer.message.id, output.id]));
  assert.equal(run.groupRootId, newer.message.id);
  assert.equal(run.status, 'silent');
});

test('claim cancels stale source leases individually and admits only the current-generation source from a mixed batch', async t => {
  let generation = 'before';
  const f = await fixture(t, {
    channels: {canReply: ({replyLease}) => replyLease === undefined || replyLease.generation === generation, replyLease: () => ({generation})},
    run: async request => {
      request.onEvent({type: 'input-admitted', contextId: request.contextId, inputDigest: digest(request.inputPrompt), messageId: 'current-generation-admission', sessionId: 'generation-session'});
      return request.tools.no_reply({});
    },
  }), c = group(f.book, {scheduler: {enabled: true, idleMs: 80, maxWaitMs: 200}});
  const old = await incoming(f.book, c, 'old-lease-source', {text: 'STALE_LEASE_BODY', roleEligibility: {aiko: true}, replyLeases: {aiko: {generation}}});
  generation = 'after';
  const current = await incoming(f.book, c, 'current-lease-source', {text: 'CURRENT_LEASE_BODY', roleEligibility: {aiko: true}, replyLeases: {aiko: {generation}}});
  await eventually(() => f.calls.length === 1 && finished(f.book, c));
  const run = runs(f.book, c)[0];
  assert.deepEqual(run.triggerIds, [current.message.id]);
  assert.deepEqual(run.admittedSourceIds, [current.message.id]);
  assert(f.calls[0].inputPrompt.includes('CURRENT_LEASE_BODY'));
  const rows = f.rows('SELECT source_id,state,admission_id,reply_lease FROM group_dispatch WHERE conversation_id=?', c.id);
  const oldRow = rows.find(row => row.source_id === old.message.id), currentRow = rows.find(row => row.source_id === current.message.id);
  assert.equal(oldRow.state, 'cancelled');
  assert.equal(oldRow.admission_id, null);
  assert.deepEqual(JSON.parse(oldRow.reply_lease), {generation: 'before'});
  assert.equal(currentRow.state, 'silent');
  assert.equal(currentRow.admission_id, 'current-generation-admission');
  assert.deepEqual(JSON.parse(currentRow.reply_lease), {generation: 'after'});
});
