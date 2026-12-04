import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GROUP_SCHEDULER_DEFAULTS,
  validateGroupScheduler,
  resolveGroupScheduler,
  mergeGroupScheduler,
  createGroupScheduler,
} from '../src/core/group-scheduler.mjs';

function fakeClock() {
  let time = 0, nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    setTimer(callback, delay) {
      const id = nextId++;
      timers.set(id, {callback, at: time + delay});
      return id;
    },
    clearTimer: id => timers.delete(id),
    advance(ms) {
      const target = time + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        time = due[1].at;
        timers.delete(due[0]);
        due[1].callback();
      }
      time = target;
    },
    timerCount: () => timers.size,
  };
}

const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return {promise, resolve};
};

test('batch mode dispatches due roles in one call and releases all peers before arming their next batch',async()=>{
  const batches=[],gate=deferred();
  const h=harness({onBatchDue:jobs=>{batches.push(jobs);return batches.length===1?gate.promise:undefined;}});
  h.offer(1,{characterId:'a'});h.offer(1,{characterId:'b'});await h.advance(100);
  assert.equal(batches.length,1);assert.deepEqual(batches[0].map(job=>job.characterId),['a','b']);
  h.offer(2,{characterId:'a'});h.offer(2,{characterId:'b'});await h.advance(400);
  assert.equal(batches.length,1);
  gate.resolve();await settle();
  assert.equal(batches.length,2);assert.deepEqual(batches[1].map(job=>job.characterId),['a','b']);
  await h.scheduler.close();
});

test('batch mode groups only ready roles in the same conversation and respects busy contexts',async()=>{
  const batches=[];let busy=true;
  const h=harness({isBusy:(role,conv)=>busy&&role==='b'&&conv==='group-1',onBatchDue:jobs=>batches.push(jobs)});
  h.offer(1,{characterId:'a'});h.offer(1,{characterId:'b'});h.offer(1,{characterId:'a',conversationId:'group-2'});await h.advance(100);
  assert.equal(batches.length,2);assert(batches.every(jobs=>jobs.length===1));
  busy=false;h.scheduler.wake('b','group-1');await settle();assert.equal(batches.length,3);assert.equal(batches[2][0].characterId,'b');
  await h.scheduler.close();
});

test('restoring an interrupted batch preserves its oldest maxWait and allows a direct take before it restarts',async()=>{
  const gate=deferred(),batches=[];const h=harness({onBatchDue:jobs=>{batches.push(jobs);return gate.promise;}});
  h.offer(1);await h.advance(100);await h.advance(250);
  h.scheduler.offer({...batches[0][0],triggerIds:['m1']});
  assert.equal(h.scheduler.pending()[0].firstAt,0);assert.equal(h.scheduler.pending()[0].lastAt,0);
  assert.deepEqual(h.scheduler.take('a','group-1').triggerIds,['m1']);
  gate.resolve();await settle();assert.equal(batches.length,1);await h.scheduler.close();
});

function harness(options = {}) {
  const clock = fakeClock(), runs = [], errors = [];
  let policy = {...GROUP_SCHEDULER_DEFAULTS, idleMs: 100, maxWaitMs: 300};
  const scheduler = createGroupScheduler({
    ...clock,
    getPolicy: () => policy,
    onDue: job => { runs.push(job); },
    onError: error => errors.push(error),
    ...options,
  });
  return {
    clock, scheduler, runs, errors,
    setPolicy: value => { policy = value; },
    getPolicy: () => policy,
    offer(sequence, {characterId = 'a', conversationId = 'group-1', triggerIds, ...rest} = {}) {
      return scheduler.offer({characterId, conversationId, trigger: {id: `m${sequence}`, sequence, ...rest}, ...(triggerIds ? {triggerIds} : {})});
    },
    async advance(ms) { clock.advance(ms); await settle(); },
  };
}

test('idle is reset by activity while maximum wait bounds a continuously active batch', async () => {
  const h = harness();
  h.offer(1);
  await h.advance(90); h.offer(2);
  await h.advance(90); h.offer(3);
  await h.advance(90); h.offer(4);
  await h.advance(29);
  assert.equal(h.runs.length, 0);
  assert.equal(h.scheduler.pending()[0].dueAt, new Date(300).toISOString());
  await h.advance(1);
  assert.deepEqual(h.runs[0].triggerIds, ['m1', 'm2', 'm3', 'm4']);
  assert.equal(h.runs[0].trigger.id, 'm4');
  assert.equal(h.runs[0].firstAt, 0);
  assert.equal(h.runs[0].lastAt, 270);
  assert.deepEqual(h.scheduler.pending(), []);
  await h.scheduler.close();
});

test('busy contexts retain one batch with all source IDs and wake once available', async () => {
  let busy = true;
  const h = harness({isBusy: () => busy});
  h.offer(1);
  await h.advance(100);
  assert.equal(h.scheduler.pending()[0].waitingForRun, true);
  h.offer(2);
  await h.advance(100);
  h.offer(3, {triggerIds: ['m2', 'm3', 'm4']});
  await h.advance(100);
  assert.equal(h.runs.length, 0);
  assert.equal(h.scheduler.pending().length, 1);
  assert.deepEqual(h.scheduler.pending()[0].triggerIds, ['m1', 'm2', 'm3', 'm4']);
  busy = false;
  h.scheduler.wake('a', 'group-1');
  await settle();
  assert.equal(h.runs.length, 1);
  assert.deepEqual(h.runs[0].triggerIds, ['m1', 'm2', 'm3', 'm4']);
  h.scheduler.wake('a', 'group-1');
  await settle();
  assert.equal(h.runs.length, 1);
  await h.scheduler.close();
});

test('different characters and conversations can run concurrently while each context stays serial', async () => {
  const held = deferred(), starts = [];
  const h = harness({onDue: job => { starts.push(job); return held.promise; }});
  h.offer(1);
  h.offer(2, {characterId: 'b'});
  h.offer(3, {conversationId: 'group-2'});
  await h.advance(100);
  assert.equal(starts.length, 3);
  assert.deepEqual(new Set(starts.map(job => `${job.characterId}/${job.conversationId}`)), new Set(['a/group-1', 'b/group-1', 'a/group-2']));
  h.offer(4); h.offer(5);
  await h.advance(1000);
  assert.equal(starts.length, 3);
  assert.equal(h.scheduler.pending().length, 1);
  held.resolve();
  await settle();
  assert.equal(starts.length, 4);
  assert.deepEqual(starts[3].triggerIds, ['m4', 'm5']);
  await h.scheduler.close();
});

test('direct take consumes the entire pending batch and invalidates its timer', async () => {
  const h = harness();
  h.offer(1);
  await h.advance(40); h.offer(2);
  const taken = h.scheduler.take('a', 'group-1');
  assert.deepEqual(taken.triggerIds, ['m1', 'm2']);
  assert.equal(taken.trigger.id, 'm2');
  assert.equal(h.scheduler.take('a', 'group-1'), null);
  assert.equal(h.clock.timerCount(), 0);
  await h.advance(1000);
  assert.equal(h.runs.length, 0);
  await h.scheduler.close();
});

test('take consumes an undispatched run together with its newer waiting batch', async () => {
  const h = harness();
  h.offer(1); h.offer(2);
  h.clock.advance(100);
  h.offer(3, {triggerIds: ['m2', 'm3']});
  const taken = h.scheduler.take('a', 'group-1');
  assert.deepEqual(taken.triggerIds, ['m1', 'm2', 'm3']);
  assert.equal(taken.messageCount, 3);
  assert.equal(taken.firstAt, 0);
  assert.equal(taken.lastAt, 100);
  assert.equal(taken.trigger.id, 'm3');
  assert.equal(h.scheduler.take('a', 'group-1'), null);
  await h.advance(1000);
  assert.equal(h.runs.length, 0);
  await h.scheduler.close();
});

test('take keeps the latest sequence when a late receipt arrives after an undispatched run', async () => {
  const h = harness();
  h.offer(5);
  h.clock.advance(100);
  h.offer(3);
  const taken = h.scheduler.take('a', 'group-1');
  assert.deepEqual(taken.triggerIds, ['m5', 'm3']);
  assert.equal(taken.trigger.id, 'm5');
  await settle();
  assert.equal(h.runs.length, 0);
  await h.scheduler.close();
});

test('cancel only removes matching contexts and no removed batch starts later', async () => {
  const h = harness();
  h.offer(1);
  h.offer(2, {conversationId: 'group-2'});
  const removed = h.scheduler.cancel(job => job.conversationId === 'group-1');
  assert.deepEqual(removed.map(job => job.trigger.id), ['m1']);
  await h.advance(1000);
  assert.deepEqual(h.runs.map(job => job.trigger.id), ['m2']);
  await h.scheduler.close();
});

test('cancel removes matching undispatched runs without cancelling another context', async () => {
  const h = harness();
  h.offer(1); h.offer(2, {conversationId: 'group-2'});
  h.clock.advance(100);
  const removed = h.scheduler.cancel(job => job.conversationId === 'group-1');
  assert.deepEqual(removed.map(job => job.trigger.id), ['m1']);
  await settle();
  assert.deepEqual(h.runs.map(job => job.trigger.id), ['m2']);
  await h.scheduler.close();
});

test('cancelled callbacks cannot release a replacement run or dispatch its pending batch', async () => {
  const held = deferred(), starts = [];
  const h = harness({onDue: job => { starts.push(job); return held.promise; }});
  h.offer(1);
  h.clock.advance(100);
  assert.equal(h.scheduler.cancel().length, 1);
  h.offer(2);
  h.clock.advance(100);
  h.offer(3);
  h.clock.advance(100);
  await settle();
  assert.deepEqual(starts.map(job => job.trigger.id), ['m2']);
  assert.equal(h.scheduler.pending()[0].waitingForRun, true);
  assert.deepEqual(h.scheduler.pending()[0].triggerIds, ['m3']);
  held.resolve();
  await settle();
  assert.deepEqual(starts.map(job => job.trigger.id), ['m2', 'm3']);
  await h.scheduler.close();
});

test('taking or cancelling an undispatched run does not start its completion cooldown', async () => {
  for (const action of ['take', 'cancel']) {
    const h = harness();
    h.setPolicy({...h.getPolicy(), cooldownMs: 500});
    h.offer(1);
    h.clock.advance(100);
    if (action === 'take') h.scheduler.take('a', 'group-1');
    else h.scheduler.cancel();
    await settle();
    h.offer(2);
    await h.advance(100);
    assert.deepEqual(h.runs.map(job => job.trigger.id), ['m2'], action);
    await h.scheduler.close();
  }
});

test('close cancels pending timers, rejects new offers and waits for existing runs', async () => {
  const held = deferred();
  const h = harness({onDue: () => held.promise});
  h.offer(1);
  await h.advance(100);
  h.offer(2);
  let closed = false;
  const closing = h.scheduler.close().then(() => { closed = true; });
  await settle();
  assert.equal(closed, false);
  assert.equal(h.clock.timerCount(), 0);
  assert.deepEqual(h.scheduler.pending(), []);
  assert.equal(h.offer(3), false);
  held.resolve();
  await closing;
  assert.equal(closed, true);
});

test('close between timer expiry and callback dispatch prevents a late run', async () => {
  const h = harness();
  h.offer(1);
  h.clock.advance(100);
  await h.scheduler.close();
  assert.equal(h.runs.length, 0);
});

test('policy revocation between timer expiry and callback dispatch prevents a late run', async () => {
  const h = harness();
  h.offer(1);
  h.clock.advance(100);
  h.setPolicy(null);
  await settle();
  assert.equal(h.runs.length, 0);
  await h.scheduler.close();
});

test('cooldown starts at completion and hot changes recalculate a waiting batch', async () => {
  const h = harness();
  h.setPolicy({...h.getPolicy(), cooldownMs: 500});
  h.offer(1);
  await h.advance(100);
  h.offer(2);
  await h.advance(100);
  assert.equal(h.runs.length, 1);
  assert.equal(h.scheduler.pending()[0].dueAt, new Date(600).toISOString());
  h.setPolicy({...h.getPolicy(), cooldownMs: 0});
  h.scheduler.reconfigure('group-1');
  await settle();
  assert.equal(h.runs.length, 2);
  h.offer(3);
  await h.advance(20);
  h.setPolicy({...h.getPolicy(), idleMs: 20});
  h.scheduler.reconfigure('group-1');
  await settle();
  assert.equal(h.runs.length, 3);
  await h.scheduler.close();
});

test('cooldown may exceed max wait but activity cannot postpone the batch beyond cooldown', async () => {
  const h = harness();
  h.setPolicy({...h.getPolicy(), cooldownMs: 500});
  h.offer(1);
  await h.advance(100);
  for (let sequence = 2; sequence <= 6; sequence++) {
    h.offer(sequence);
    await h.advance(90);
  }
  assert.equal(h.clock.now(), 550);
  assert.equal(h.runs.length, 1);
  assert.equal(h.scheduler.pending()[0].dueAt, new Date(600).toISOString());
  await h.advance(49);
  assert.equal(h.runs.length, 1);
  await h.advance(1);
  assert.deepEqual(h.runs[1].triggerIds, ['m2', 'm3', 'm4', 'm5', 'm6']);
  await h.scheduler.close();
});

test('external activity completion applies cooldown before a busy pending batch can start', async () => {
  let busy = true;
  const h = harness({isBusy: () => busy});
  h.setPolicy({...h.getPolicy(), cooldownMs: 200});
  h.offer(1);
  await h.advance(100);
  busy = false;
  h.scheduler.wake('a', 'group-1', {activityFinished: true});
  await h.advance(199);
  assert.equal(h.runs.length, 0);
  await h.advance(1);
  assert.equal(h.runs.length, 1);
  await h.scheduler.close();
});

test('conversation-specific reconfigure updates only that conversation and extends its deadline', async () => {
  const h = harness();
  h.offer(1);
  h.offer(2, {conversationId: 'group-2'});
  await h.advance(50);
  h.setPolicy({...h.getPolicy(), idleMs: 200});
  h.scheduler.reconfigure('group-1');
  const pending = h.scheduler.pending();
  assert.equal(pending.find(job => job.conversationId === 'group-1').dueAt, new Date(200).toISOString());
  assert.equal(pending.find(job => job.conversationId === 'group-2').dueAt, new Date(100).toISOString());
  await h.advance(149);
  assert.equal(h.runs.length, 0);
  await h.advance(1);
  assert.equal(h.runs.length, 2);
  await h.scheduler.close();
});

test('duplicate receipts do not reset idle and late messages do not replace the newest trigger', async () => {
  const h = harness();
  h.offer(5);
  await h.advance(50);
  assert.equal(h.offer(5), false);
  assert.equal(h.scheduler.pending()[0].lastAt, 0);
  await h.advance(20);
  assert.equal(h.offer(3), true);
  assert.equal(h.scheduler.pending()[0].trigger.id, 'm5');
  await h.advance(100);
  assert.deepEqual(h.runs[0].triggerIds, ['m5', 'm3']);
  assert.equal(h.runs[0].trigger.sequence, 5);
  await h.scheduler.close();
});

test('policy revocation at expiry drops a batch and reconfigure revokes timers immediately', async () => {
  const h = harness();
  h.offer(1);
  h.setPolicy(null);
  await h.advance(100);
  assert.equal(h.runs.length, 0);
  assert.deepEqual(h.scheduler.pending(), []);
  assert.equal(h.offer(2), false);
  h.setPolicy({...GROUP_SCHEDULER_DEFAULTS, idleMs: 100, maxWaitMs: 300});
  h.offer(3);
  h.setPolicy(null);
  h.scheduler.reconfigure();
  assert.equal(h.clock.timerCount(), 0);
  assert.deepEqual(h.scheduler.pending(), []);
  await h.scheduler.close();
});

test('onDue errors are reported and release the context for its next pending batch', async () => {
  const error = new Error('worker unavailable'), errors = [];
  let attempts = 0;
  const h = harness({onDue: () => { attempts++; throw error; }, onError: (failure, job) => errors.push({failure, job})});
  h.offer(1);
  await h.advance(100);
  assert.equal(errors[0].failure, error);
  assert.deepEqual(errors[0].job.triggerIds, ['m1']);
  h.offer(2);
  await h.advance(100);
  assert.equal(attempts, 2);
  await h.scheduler.close();
});

test('local null overrides restore inheritance without mutating saved records', () => {
  const global = {idleMs: 250, maxWaitMs: 800, cooldownMs: 90};
  const current = {enabled: false, idleMs: 600, maxWaitMs: 1000};
  const merged = mergeGroupScheduler(current, {idleMs: null, maxWaitMs: null});
  assert.deepEqual(merged, {enabled: false});
  assert.deepEqual(current, {enabled: false, idleMs: 600, maxWaitMs: 1000});
  assert.deepEqual(resolveGroupScheduler(global, merged), {...GROUP_SCHEDULER_DEFAULTS, ...global});
  assert.deepEqual(validateGroupScheduler({enabled: false, idleMs: null}), {enabled: false, idleMs: null});
});

test('policy validation rejects coercion, invalid bounds, unknown fields and invalid objects', () => {
  const invalid = [null, [], 'policy', {enabled: 1}, {enabled: null}, {idleMs: '100'}, {idleMs: 10.5},
    {idleMs: 9}, {idleMs: 60001}, {maxWaitMs: 300001}, {cooldownMs: -1}, {maxAutoTurns: 21},
    {idleMs: NaN}, {idleMs: Infinity}, {surprise: 10},
    {constructor: 10}, {toString: 10}, JSON.parse('{"__proto__":10}')];
  for (const patch of invalid) assert.throws(() => validateGroupScheduler(patch), {code: 'INVALID_GROUP_SCHEDULER'});
  assert.throws(() => validateGroupScheduler({idleMs: null}, {global: true}), {code: 'INVALID_GROUP_SCHEDULER'});
  assert.throws(() => mergeGroupScheduler({idleMs: 100, maxWaitMs: 200}, {maxWaitMs: 50}), {code: 'INVALID_GROUP_SCHEDULER'});
  assert.deepEqual(validateGroupScheduler({idleMs: 10, maxWaitMs: 300000, cooldownMs: 0, maxAutoTurns: 0, runTimeoutMs: 900000}),
    {idleMs: 10, maxWaitMs: 300000, cooldownMs: 0, maxAutoTurns: 0});
});

test('legacy settings use valid local then global values with safe defaults and a usable max wait', () => {
  const global = {idleMs: 500, maxWaitMs: 300, cooldownMs: 'bad', maxAutoTurns: 8, runTimeoutMs: 5000};
  const local = {idleMs: 700, maxWaitMs: null, cooldownMs: -1, maxAutoTurns: '6', runTimeoutMs: Infinity};
  assert.deepEqual(resolveGroupScheduler(global, local), {idleMs: 700, maxWaitMs: 700, cooldownMs: 0, maxAutoTurns: 8});
  assert.deepEqual(resolveGroupScheduler(null, null), GROUP_SCHEDULER_DEFAULTS);
  assert.equal(global.maxWaitMs, 300);
  assert.equal(local.maxWaitMs, null);
});
