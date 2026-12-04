import test from 'node:test';
import assert from 'node:assert/strict';
import {createSessionOwnershipGuard,guardSessionControllerWrites,guardAgentRegistryActivation,guardManagedSessionVisibility} from '../plugins/suna-dsh/session-ownership.mjs';

function harness(ids = ['suna-owned']) {
  const managed = new Set(ids);
  const listeners = new Set();
  const ctx = {on(name, listener, options) {
    assert.equal(name, 'agent/created');
    assert.equal(options.global, true);
    listeners.add(listener);
    return () => listeners.delete(listener);
  }};
  const guard = createSessionOwnershipGuard(ctx, {isManagedSession: id => managed.has(id)});
  const announce = async agent => {
    for (const listener of listeners) await listener({agent, source: 'resume'});
  };
  return {guard, announce, managed, listeners};
}

test('managed GUI writer is rejected while unrelated DSH sessions, including similar IDs, remain allowed', async () => {
  const {guard, announce} = harness();
  await assert.rejects(announce({id: 'suna-owned'}), {name: 'SunaSessionOwnershipError', code: 'SUNA_SESSION_MANAGED'});
  await announce({id: 'suna-unmanaged'});
  await announce({id: 'ordinary-dsh-session'});
  await guard.close();
});

test('only the exact bridge Agent marked during setup can publish a reserved session', async () => {
  const {guard, announce} = harness();
  const lease = guard.reserve('suna-owned');
  const bridgeAgent = {id: 'suna-owned'};
  lease.mark(bridgeAgent);
  await announce(bridgeAgent);
  await assert.rejects(announce({id: 'suna-owned'}), {code: 'SUNA_SESSION_MANAGED'});
  assert.throws(() => lease.mark({id: 'suna-owned'}), /already has an Agent/);
  lease.release();
  await guard.close();
});

test('reservation protects a new ID before its persistent context mapping is written', async () => {
  const {guard, announce, managed} = harness([]);
  const lease = guard.reserve('suna-new');
  await assert.rejects(announce({id: 'suna-new'}), {code: 'SUNA_SESSION_MANAGED'});
  const agent = {id: 'suna-new'};
  lease.mark(agent);
  await announce(agent);
  managed.add(agent.id);
  lease.release();
  await assert.rejects(announce(agent), {code: 'SUNA_SESSION_MANAGED'});
  await guard.close();
});

test('release after cancellation or setup failure revokes ownership and permits a fresh bridge attempt', async () => {
  const {guard, announce} = harness();
  const first = guard.reserve('suna-owned');
  const oldAgent = {id: 'suna-owned'};
  first.mark(oldAgent);
  assert.throws(() => guard.reserve('suna-owned'), {code: 'SUNA_SESSION_BUSY'});
  first.release();
  first.release();
  assert.throws(() => first.mark(oldAgent), /no longer active/);
  const next = guard.reserve('suna-owned');
  const newAgent = {id: 'suna-owned'};
  next.mark(newAgent);
  await assert.rejects(announce(oldAgent), {code: 'SUNA_SESSION_MANAGED'});
  await announce(newAgent);
  first.release(); // A stale release must not remove its successor's reservation.
  await assert.rejects(announce({id: 'suna-owned'}), {code: 'SUNA_SESSION_MANAGED'});
  next.release();
  const failedSetup = guard.reserve('suna-owned');
  failedSetup.release();
  const retry = guard.reserve('suna-owned');
  retry.release();
  await guard.close();
});

test('DSH-style failed publication closes its writer and does not execute queued GUI work', async () => {
  const {guard, announce} = harness();
  const writers = new Set();
  let guiCalls = 0;
  async function publish(agent, setup, queuedInput) {
    assert.equal(writers.has(agent.id), false);
    writers.add(agent.id);
    try {
      setup?.(agent);
      await announce(agent);
    } catch (error) {
      writers.delete(agent.id);
      throw error;
    }
    queuedInput?.();
    return {dispose: async () => writers.delete(agent.id)};
  }
  await assert.rejects(publish({id: 'suna-owned'}, undefined, () => guiCalls++), {code: 'SUNA_SESSION_MANAGED'});
  assert.equal(guiCalls, 0);
  assert.equal(writers.size, 0);
  const lease = guard.reserve('suna-owned');
  const handle = await publish({id: 'suna-owned'}, agent => lease.mark(agent));
  await handle.dispose();
  lease.release();
  assert.equal(writers.size, 0);
  await guard.close();
});

test('validation and unload do not leave active hooks or reusable reservation capabilities', async () => {
  const {guard, listeners} = harness();
  const lease = guard.reserve('suna-owned');
  assert.throws(() => lease.mark({id: 'other'}), /does not match/);
  await guard.close();
  await guard.close();
  assert.equal(listeners.size, 0);
  assert.throws(() => lease.mark({id: 'suna-owned'}), /no longer active/);
  assert.throws(() => guard.reserve('suna-owned'), /is closed/);
  lease.release();
});


test('public SessionController guard rejects every write before original method, while reads and unmanaged calls preserve receiver',()=>{
  const calls=[];const ctx={invocation:{id:'real-owner-invocation'}};
  class Controller {}
  for(const name of ['create','fork','prompt','updateQueue','cancel','rename','selectModel','resolveAgent','follow','inspect','page'])Object.defineProperty(Controller.prototype,name,{configurable:true,writable:true,value:function(request){calls.push({name,request,receiver:this,invocation:this.ctx.invocation});return 'accepted';}});
  const controller=new Controller();controller.ctx=ctx;
  const original=controller.prompt;const cleanup=guardSessionControllerWrites(controller,id=>{if(id==='managed'||id==='reserved')throw Object.assign(new Error('blocked'),{code:'SUNA_SESSION_MANAGED'});});
  for(const name of ['create','fork','prompt','updateQueue','cancel','rename','selectModel','resolveAgent']){
    for(const request of [{sessionId:'managed'},{agentId:'managed'},{address:{kind:'agent',agentId:'managed'}},{address:{kind:'session',sessionId:'reserved'}},{source:{kind:'agent',id:'managed'}},{sourceSessionId:'managed'},{targetSessionId:'reserved'},{resumeSessionId:'managed'},'managed'])assert.throws(()=>controller[name](request),{code:'SUNA_SESSION_MANAGED'});
  }
  assert.equal(calls.length,0);
  for(const name of ['follow','inspect','page'])assert.equal(controller[name]({sessionId:'managed'}),'accepted');
  assert.equal(controller.prompt({sessionId:'unmanaged',source:{kind:'suna-ttuf'}}),'accepted');
  assert(calls.every(call=>call.receiver===controller&&call.invocation===ctx.invocation));
  cleanup();cleanup();assert.equal(controller.prompt,original);assert.equal(Object.hasOwn(controller,'prompt'),false);
});

test('unload does not overwrite a later plugin wrapper and disables a guard retained in its call chain',()=>{
  let count=0;const original=function(){count++;return this;};const controller={prompt:original};
  const cleanup=guardSessionControllerWrites(controller,()=>{throw new Error('managed');});
  const ours=controller.prompt;const later=function(...args){return Reflect.apply(ours,this,args);};controller.prompt=later;
  cleanup();assert.equal(controller.prompt,later);assert.equal(controller.prompt({sessionId:'managed'}),controller);assert.equal(count,1);
});


test('activation guard rejects GUI resume before registry side effects and accepts only the current reservation setup capability',async()=>{
  const calls=[];class Registry {create(request){calls.push(request);return this;}resume(request){calls.push(request);return this;}}
  const agents=new Registry(),original=agents.resume,managed=new Set(['managed']);const ctx={agents,on:()=>()=>{}};
  const guard=createSessionOwnershipGuard(ctx,{isManagedSession:id=>managed.has(id)});
  for(const request of [{resumeSessionId:'managed'},{resumeSessionId:'managed',source:'suna',setup:()=>{}},{sessionId:'managed'}])assert.throws(()=>request.sessionId?agents.create(request):agents.resume(request),{code:'SUNA_SESSION_MANAGED'});
  assert.equal(calls.length,0);
  assert.equal(agents.resume({resumeSessionId:'ordinary'}),agents);
  const lease=guard.reserve('managed'),setup=lease.authorizeSetup(()=>{});assert.equal(agents.resume({resumeSessionId:'managed',setup}),agents);
  const fresh=guard.reserve('new-before-context');assert.throws(()=>agents.create({sessionId:'new-before-context'}),{code:'SUNA_SESSION_MANAGED'});const newSetup=fresh.authorizeSetup(()=>{});agents.create({sessionId:'new-before-context',setup:newSetup});
  lease.release();assert.throws(()=>agents.resume({resumeSessionId:'managed',setup}),{code:'SUNA_SESSION_MANAGED'});assert.throws(()=>lease.authorizeSetup(()=>{}),/no longer active/);
  const next=guard.reserve('managed');assert.throws(()=>agents.resume({resumeSessionId:'managed',setup}),{code:'SUNA_SESSION_MANAGED'});next.release();fresh.release();
  await guard.close();assert.equal(agents.resume,original);assert.equal(Object.hasOwn(agents,'resume'),false);
});

test('activation wrapper preserves receiver and newer wrappers on cleanup',()=>{
  const registry={resume(){return this;}};const cleanup=guardAgentRegistryActivation(registry,()=>{throw new Error('blocked');});const ours=registry.resume;const later=function(...args){return Reflect.apply(ours,this,args);};registry.resume=later;cleanup();assert.equal(registry.resume,later);assert.equal(registry.resume({resumeSessionId:'managed'}),registry);
});

test('durable bridge writer detach becomes idle status, preserving other removals and scoped event receiver',()=>{
  const calls=[],retained=new Set(['managed']);
  class Events {emit(...args){calls.push({receiver:this,args});}}
  const events=new Events(),original=events.emit,scope={id:'carrier'};
  const restore=guardManagedSessionVisibility(events,id=>retained.has(id));
  events.emit('api-session/removed','managed');events.emit(scope,'api-session/removed','managed');
  events.emit('session/disposed',{id:'managed'});events.emit('api-session/removed','ordinary');
  retained.clear();events.emit('api-session/removed','managed');
  assert.deepEqual(calls.map(x=>x.args),[
    ['api-session/status','managed',false],[scope,'api-session/status','managed',false],
    ['session/disposed',{id:'managed'}],['api-session/removed','ordinary'],['api-session/removed','managed'],
  ]);assert(calls.every(x=>x.receiver===events));restore();restore();assert.equal(events.emit,original);
});

test('visibility guard protects only mapped active reservations, releases on close and preserves later wrappers',async()=>{
  const calls=[],events={emit(...args){calls.push(args);}},managed=new Set(['managed']);
  const guard=createSessionOwnershipGuard({events,on:()=>()=>{}},{isManagedSession:id=>managed.has(id)});
  const lease=guard.reserve('managed'),unpublished=guard.reserve('new');
  events.emit('api-session/removed','managed');events.emit('api-session/removed','new');
  lease.release();events.emit('api-session/removed','managed');
  const next=guard.reserve('managed'),ours=events.emit,later=function(...args){return Reflect.apply(ours,this,args);};events.emit=later;
  await guard.close();assert.equal(events.emit,later);events.emit('api-session/removed','managed');
  assert.deepEqual(calls,[['api-session/status','managed',false],['api-session/removed','new'],['api-session/removed','managed'],['api-session/removed','managed']]);
  next.release();unpublished.release();
});

test('failed mapping persistence stays unconfirmed across retries until explicitly committed',async()=>{
  const calls=[],events={emit(...args){calls.push(args);}},managed=new Set();
  const guard=createSessionOwnershipGuard({events,on:()=>()=>{}},{isManagedSession:id=>managed.has(id)});
  const failed=guard.reserve('new');managed.add('new'); // memory changed; disk write failed
  events.emit('api-session/removed','new');failed.release();
  const retry=guard.reserve('new');events.emit('api-session/removed','new');
  retry.confirmPersisted();events.emit('api-session/removed','new');retry.release();
  assert.throws(()=>retry.confirmPersisted(),/no longer active/);
  const resumed=guard.reserve('new');events.emit('api-session/removed','new');
  assert.deepEqual(calls,[['api-session/removed','new'],['api-session/removed','new'],['api-session/status','new',false],['api-session/status','new',false]]);
  resumed.release();const absent=guard.reserve('absent');assert.throws(()=>absent.confirmPersisted(),/mapping is missing/);absent.release();await guard.close();
});
