import test from 'node:test';
import assert from 'node:assert/strict';
import {CHANNEL_GROUP_TIMING_DEFAULTS,CHANNEL_GROUP_MEMORY_LIMITS,validateChannelGroupTiming,mergeChannelGroupTiming,resolveChannelGroupTiming,createChannelGroupScheduler} from '../src/core/channel-group-scheduler.mjs';

const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
function deferred(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no});return {promise,resolve,reject};}
function clock(){
  let at=0,serial=0;const timers=new Map();
  return {now:()=>at,setTimer:(callback,delay)=>{const id=++serial;timers.set(id,{callback,at:at+delay});return id;},clearTimer:id=>timers.delete(id),timerCount:()=>timers.size,
    async advance(delta){const end=at+delta;for(let steps=0;;steps++){if(steps>10000)throw new Error('timer loop');const next=[...timers].filter(([,timer])=>timer.at<=end).sort((a,b)=>a[1].at-b[1].at||a[0]-b[0])[0];if(!next)break;at=next[1].at;timers.delete(next[0]);next[1].callback();await flush();}at=end;await flush();},};
}
function harness({onDirect,onDecision,policy:initial={},getPolicy,onError,bindDirect=true}={}){
  const c=clock(),direct=[],decisions=[],changes=[],errors=[];let blocked=false,policy={...CHANNEL_GROUP_TIMING_DEFAULTS,directDebounceMs:50,idleMs:300,messageThreshold:3,...initial};
  const scheduler=createChannelGroupScheduler({getPolicy:(role,conversation)=>getPolicy?getPolicy(role,conversation):policy,isBusy:()=>blocked,onDirectDue:async(job,ports)=>{direct.push({job,...ports});if(bindDirect)assert.equal(scheduler.bindRun({...job,runId:'run-'+job.batchId}),true);return onDirect?.(job,ports);},onDecisionDue:async(jobs,ports)=>{decisions.push({jobs,...ports});return onDecision?.(jobs,ports);},onChange:state=>changes.push(state),onError:(error,job)=>{errors.push({error,job});onError?.(error,job);},...c});
  const offer=(sequence,{sender='one',senderType='human',role='role-a',conversation='group-a',direct=false,id=`m${sequence}`,at,...extra}={})=>scheduler.offer({characterId:role,conversationId:conversation,trigger:{id,conversationId:conversation,sequence,sender:{type:senderType,id:sender},text:'private message text must not enter state DTO',...extra},direct,...(at===undefined?{}:{offeredAt:at})});
  const delivered=(entry=direct.at(-1),runId='run-'+entry.job.batchId)=>{const {characterId,conversationId,batchId}=entry.job;assert.equal(scheduler.bindRun({characterId,conversationId,batchId,runId}),true);return scheduler.delivered({characterId,conversationId,batchId,runId});};
  return {clock:c,scheduler,direct,decisions,changes,errors,offer,delivered,advance:c.advance,setBusy:value=>{blocked=value},setPolicy:value=>{policy=value},state:(role='role-a',conversation='group-a')=>scheduler.state({characterId:role,conversationId:conversation})};
}

test('new timing defaults are independent, partial overrides inherit without mutation, null restores inheritance',()=>{
  assert.deepEqual(CHANNEL_GROUP_TIMING_DEFAULTS,{historyLimit:64,directDebounceMs:5000,followupBatches:3,idleMs:30000,messageThreshold:15});
  const current={historyLimit:32,idleMs:500},patch={historyLimit:null,directDebounceMs:7000};
  assert.deepEqual(mergeChannelGroupTiming(current,patch),{idleMs:500,directDebounceMs:7000});
  assert.deepEqual(current,{historyLimit:32,idleMs:500});assert.deepEqual(patch,{historyLimit:null,directDebounceMs:7000});
  assert.deepEqual(resolveChannelGroupTiming({idleMs:1000},{historyLimit:80,idleMs:null}),{...CHANNEL_GROUP_TIMING_DEFAULTS,idleMs:1000,historyLimit:80});
  assert.deepEqual(resolveChannelGroupTiming(null,{historyLimit:'64',messageThreshold:NaN,directDebounceMs:-1}),CHANNEL_GROUP_TIMING_DEFAULTS);
  for(const value of [null,[],true,{enabled:true},{unknown:1},{historyLimit:0},{historyLimit:1001},{directDebounceMs:60001},{followupBatches:21},{idleMs:9},{messageThreshold:0},{historyLimit:'64'},{historyLimit:1.1},{idleMs:Infinity},JSON.parse('{"__proto__":1}')])assert.throws(()=>validateChannelGroupTiming(value),{code:'INVALID_CHANNEL_GROUP_TIMING'});
  assert.deepEqual(validateChannelGroupTiming({directDebounceMs:0,followupBatches:0}),{directDebounceMs:0,followupBatches:0});
  assert.throws(()=>validateChannelGroupTiming({historyLimit:null},{global:true}),{code:'INVALID_CHANNEL_GROUP_TIMING'});
});

test('direct debounce follows only the triggering sender, preserves original anchor and absorbs unclaimed ambient input',async()=>{
  const h=harness();h.offer(1,{direct:true});await h.advance(20);h.offer(2,{sender:'other'});await h.advance(20);h.offer(3);
  await h.advance(49);assert.equal(h.direct.length,0);await h.advance(1);
  assert.equal(h.direct.length,1);const job=h.direct[0].job;assert.equal(job.trigger.id,'m3');assert.equal(job.replyAnchorId,'m1');assert.deepEqual(new Set(job.triggerIds),new Set(['m1','m2','m3']));assert.equal(h.decisions.length,0);
  assert.equal(h.state().watchers.length,0,'callback completion alone is not successful delivery');await h.scheduler.close();
});

test('duplicate source IDs do not reset debounce or schedule another reply',async()=>{
  const h=harness();assert.equal(h.offer(1,{direct:true}),true);await h.advance(40);assert.equal(h.offer(1,{direct:true}),false);await h.advance(10);assert.equal(h.direct.length,1);
  assert.equal(h.offer(1,{direct:true}),false);await h.advance(100);assert.equal(h.direct.length,1);await h.scheduler.close();
});

test('different direct senders, roles and groups have independent windows and anchors',async()=>{
  const h=harness();h.offer(1,{direct:true});await h.advance(20);h.offer(2,{sender:'two',direct:true});h.offer(1,{role:'role-b',direct:true});h.offer(1,{conversation:'group-b',direct:true});
  await h.advance(30);assert.equal(h.direct.length,1);await h.advance(20);assert.equal(h.direct.length,4);assert.deepEqual(h.direct.map(x=>x.job.replyAnchorId),['m1','m2','m1','m1']);await h.scheduler.close();
});

test('enabled and humanMessages do not disable direct replies, but genuine unavailable policy does',async()=>{
  const h=harness({policy:{enabled:false,humanMessages:false}});h.offer(1,{direct:true});await h.advance(20);h.offer(2);assert.equal(h.offer(3,{sender:'other'}),false);await h.advance(50);assert.equal(h.direct.length,1);assert.equal(h.delivered(),true);assert.equal(h.state().watchers.length,0);
  h.setPolicy(null);assert.equal(h.offer(4,{direct:true}),false);await h.scheduler.close();
});

test('direct due jobs wait for a busy role without losing their sealed boundary or stealing another sender timer',async()=>{
  const h=harness();h.setBusy(true);h.offer(1,{direct:true});await h.advance(50);assert.equal(h.direct.length,0);assert.equal(h.state().phase,'waiting-for-run');assert.equal(h.state().readyCount,1);
  h.offer(2,{direct:true,sender:'two'});await h.advance(50);assert.equal(h.state().readyCount,2);h.setBusy(false);h.scheduler.wake('role-a','group-a');await flush();assert.equal(h.direct.length,2);assert.deepEqual(h.direct.map(x=>x.job.replyAnchorId),['m1','m2']);await h.scheduler.close();
});

test('delivery requires the exact dispatched direct batch and bound run, acknowledges once and rejects a wrong context',async()=>{
  const hold=deferred(),h=harness({bindDirect:false,onDirect:()=>hold.promise});h.offer(1,{direct:true});await h.advance(50);const job=h.direct[0].job,pair={characterId:job.characterId,conversationId:job.conversationId,batchId:job.batchId};
  assert.equal(h.scheduler.delivered({...pair,runId:'run-one'}),false);assert.equal(h.scheduler.bindRun({...pair,runId:'run-one'}),true);assert.equal(h.scheduler.bindRun({...pair,runId:'wrong-run'}),false);assert.equal(h.scheduler.delivered({...pair,runId:'wrong-run'}),false);assert.equal(h.scheduler.delivered({...pair,characterId:'role-b',runId:'run-one'}),false);
  assert.equal(h.scheduler.delivered({...pair,runId:'run-one'}),true);assert.equal(h.scheduler.delivered({...pair,runId:'run-one'}),false);assert.equal(h.state().watchers[0].remainingBatches,3);assert.equal(h.state().lastResult.status,'delivered');hold.resolve();await h.scheduler.close();
});

test('three followup debounce batches each request a decision; multiple messages in one period count once',async()=>{
  const h=harness();h.offer(1,{direct:true});await h.advance(50);h.delivered();
  h.offer(2);await h.advance(20);h.offer(3);await h.advance(49);assert.equal(h.decisions.length,0);await h.advance(1);assert.equal(h.decisions.length,1);assert.deepEqual(h.decisions[0].jobs[0].triggerIds,['m2','m3']);assert.equal(h.state().watchers[0].remainingBatches,2);
  h.offer(4);await h.advance(50);h.offer(5);await h.advance(50);assert.equal(h.decisions.length,3);assert.equal(h.state().watchers.length,0);
  h.offer(6);await h.advance(50);assert.equal(h.decisions.length,3,'fourth batch returns to ordinary idle policy');await h.advance(250);assert.equal(h.decisions.length,4);assert.equal(h.decisions[3].jobs[0].kind,'ambient');await h.scheduler.close();
});

test('watch windows seal and consume counts while busy, preserving separate ready batches',async()=>{
  const h=harness();h.offer(1,{direct:true});await h.advance(50);h.delivered();h.setBusy(true);
  for(const sequence of [2,3,4]){h.offer(sequence);await h.advance(50);}
  assert.equal(h.decisions.length,0);assert.equal(h.state().readyCount,3);assert.equal(h.state().watchers.length,0);
  h.setBusy(false);h.scheduler.wake('role-a','group-a');await flush();assert.equal(h.decisions.length,3);assert.deepEqual(h.decisions.map(x=>x.jobs[0].triggerIds),[['m2'],['m3'],['m4']]);await h.scheduler.close();
});

test('watching ignores humanMessages but is isolated by sender type, role, group and enabled',async()=>{
  const h=harness({policy:{humanMessages:false}});h.offer(1,{direct:true});await h.advance(50);h.delivered();
  h.offer(2,{senderType:'character'});h.offer(2,{role:'role-b'});h.offer(2,{conversation:'group-b'});h.offer(3);await h.advance(50);
  assert.equal(h.decisions.length,1);assert.equal(h.decisions[0].jobs[0].kind,'watch');assert.deepEqual(h.decisions[0].jobs[0].triggerIds,['m3']);
  h.setPolicy({...CHANNEL_GROUP_TIMING_DEFAULTS,enabled:false,directDebounceMs:50});h.scheduler.reconfigure();assert.equal(h.state().watchers.length,0);h.offer(4);await h.advance(100);assert.equal(h.decisions.length,1);await h.scheduler.close();
});

test('ordinary traffic resets idle deadline and threshold fires once without another idle replay',async()=>{
  const h=harness({policy:{messageThreshold:4}});h.offer(1);await h.advance(200);h.offer(2,{sender:'two'});await h.advance(299);assert.equal(h.decisions.length,0);await h.advance(1);assert.equal(h.decisions.length,1);assert.deepEqual(h.decisions[0].jobs[0].triggerIds,['m1','m2']);await h.advance(500);assert.equal(h.decisions.length,1);
  for(const sequence of [3,4,5,6])h.offer(sequence);await flush();assert.equal(h.decisions.length,2);assert.equal(h.decisions[1].jobs[0].messageCount,4);await h.scheduler.close();
});

test('watch and filtered traffic also postpone group silence without resetting another direct clock or adding source IDs',async()=>{
  const h=harness({policy:{messageThreshold:20}});h.offer(1,{direct:true});await h.advance(50);h.delivered();h.offer(2,{sender:'other'});await h.advance(250);h.offer(3);await h.advance(50);
  assert.equal(h.decisions.length,1);assert.equal(h.decisions[0].jobs[0].kind,'watch');
  assert.equal(h.scheduler.observe({characterId:'role-a',conversationId:'group-a'}),true);await h.advance(299);assert.equal(h.decisions.length,1);await h.advance(1);assert.equal(h.decisions.length,2);assert.deepEqual(h.decisions[1].jobs[0].triggerIds,['m2']);await h.scheduler.close();
});

test('busy ambient threshold coalesces into one pending decision instead of a model-call storm',async()=>{
  const h=harness();h.setBusy(true);for(let sequence=1;sequence<=20;sequence++)h.offer(sequence);await flush();assert.equal(h.state().readyCount,1);assert.equal(h.scheduler.pending()[0].messageCount,20);assert.equal(h.decisions.length,0);
  h.setBusy(false);h.scheduler.wake();await flush();assert.equal(h.decisions.length,1);assert.equal(h.decisions[0].jobs[0].messageCount,20);await h.advance(500);assert.equal(h.decisions.length,1);await h.scheduler.close();
});

test('same-group ready decisions combine roles in one callback, with at most one job per role',async()=>{
  const h=harness({policy:{messageThreshold:1}});h.offer(1);h.offer(1,{role:'role-b'});await flush();assert.equal(h.decisions.length,1);assert.deepEqual(h.decisions[0].jobs.map(job=>job.characterId),['role-a','role-b']);await h.scheduler.close();
});

test('an active callback serializes its role while another group can run',async()=>{
  const held=deferred(),h=harness({policy:{messageThreshold:1},onDecision:jobs=>jobs[0].conversationId==='group-a'?held.promise:undefined});
  h.offer(1);await flush();assert.equal(h.state().phase,'deciding');h.offer(2);h.offer(3,{conversation:'group-b'});await flush();assert.equal(h.decisions.length,2);assert.equal(h.state().readyCount,1);assert.equal(h.state().phase,'deciding');
  held.resolve();await flush();assert.equal(h.decisions.length,3);await h.scheduler.close();
});

test('pending direct windows take priority over an already-due ambient decision',async()=>{
  const h=harness({policy:{messageThreshold:1}});h.offer(1);h.offer(2,{direct:true});await flush();assert.equal(h.decisions.length,0);await h.advance(50);assert.equal(h.direct.length,1);assert.deepEqual(new Set(h.direct[0].job.triggerIds),new Set(['m1','m2']));assert.equal(h.decisions.length,0);await h.scheduler.close();
});

test('new direct trigger supersedes unstarted own followups and later successful delivery resets three batches',async()=>{
  const h=harness();h.offer(1,{direct:true});await h.advance(50);h.delivered();h.setBusy(true);h.offer(2);await h.advance(50);h.offer(3,{direct:true});await h.advance(50);
  assert.equal(h.state().readyCount,1);h.setBusy(false);h.scheduler.wake();await flush();assert.equal(h.direct.length,2);assert.deepEqual(new Set(h.direct[1].job.triggerIds),new Set(['m2','m3']));assert.equal(h.direct[1].job.replyAnchorId,'m3');h.delivered();assert.equal(h.state().watchers[0].remainingBatches,3);await h.scheduler.close();
});

test('cancel aborts active callbacks and retires late delivery even after callback completion',async()=>{
  const held=deferred(),h=harness({onDirect:()=>held.promise});h.offer(1,{direct:true});await h.advance(50);const job=h.direct[0].job,pair={characterId:job.characterId,conversationId:job.conversationId,batchId:job.batchId,runId:'run-'+job.batchId};h.scheduler.bindRun(pair);
  h.scheduler.cancel(item=>item.conversationId==='group-a');assert.equal(h.direct[0].signal.aborted,true);assert.equal(h.scheduler.delivered(pair),false);held.resolve();await flush();assert.equal(h.state().watchers.length,0);
  h.offer(2,{direct:true});await h.advance(50);const finished=h.direct[1].job,pair2={characterId:finished.characterId,conversationId:finished.conversationId,batchId:finished.batchId,runId:'run-'+finished.batchId};h.scheduler.bindRun(pair2);h.scheduler.cancel();assert.equal(h.scheduler.delivered(pair2),false);await h.scheduler.close();
});

test('ambient-only cancellation preserves direct windows and valid direct delivery proof',async()=>{
  const h=harness();h.offer(1,{direct:true});h.offer(2,{sender:'other'});h.scheduler.cancel(job=>job.route==='ambient');await h.advance(50);assert.equal(h.direct.length,1);assert.equal(h.delivered(),true);assert.equal(h.state().watchers.length,1);await h.scheduler.close();
});

test('a same-group cancellation aborts shared decision signal; Host can requeue only a healthy pending peer',async()=>{
  const held=deferred(),h=harness({policy:{messageThreshold:1},onDecision:(_jobs,{signal})=>signal.aborted?undefined:held.promise});h.offer(1);h.offer(1,{role:'role-b'});await flush();const jobs=h.decisions[0].jobs;
  h.scheduler.cancel(job=>job.characterId==='role-a');assert.equal(h.decisions[0].signal.aborted,true);assert.equal(h.scheduler.requeue(jobs[0]),false,'cancelled member cannot revive');assert.equal(h.scheduler.requeue(jobs[1]),true);assert.equal(h.scheduler.requeue(jobs[1]),false);held.resolve();await flush();assert.equal(h.decisions.length,2);assert.equal(h.decisions[1].jobs.length,1);assert.equal(h.decisions[1].jobs[0].characterId,'role-b');assert.notEqual(h.decisions[1].jobs[0].batchId,jobs[1].batchId);assert.equal(h.decisions[1].jobs[0].parentBatchId,jobs[1].batchId);await h.scheduler.close();
});

test('requeue does not consume watch count twice or accept foreign/direct sources',async()=>{
  const hold=deferred(),h=harness({onDecision:()=>hold.promise});h.offer(1,{direct:true});await h.advance(50);h.delivered();h.offer(2);await h.advance(50);const job=h.decisions[0].jobs[0];assert.equal(h.state().watchers[0].remainingBatches,2);
  assert.equal(h.scheduler.requeue({...job,triggerIds:['foreign']}),false);assert.equal(h.scheduler.requeue(h.direct[0].job),false);assert.equal(h.scheduler.requeue(job),true);hold.resolve();await flush();assert.equal(h.decisions.length,2);assert.equal(h.state().watchers[0].remainingBatches,2);await h.scheduler.close();
});

test('callback errors report safe result codes and release the role for new messages without automatic retry',async()=>{
  const failure=new Error('provider diagnostic must not enter state DTO'),h=harness({policy:{messageThreshold:1},onDecision:()=>{throw failure;}});h.offer(1);await flush();assert.equal(h.errors.length,1);assert.equal(h.state().lastResult.code,'CALLBACK_FAILED');assert.equal(h.state().lastResult.status,'failed');assert.doesNotMatch(JSON.stringify(h.state()),/provider diagnostic|private message text/);
  h.offer(2);await flush();assert.equal(h.errors.length,2);assert.equal(h.decisions.length,2);await h.scheduler.close();
});

test('reconfiguration removes unavailable jobs, preserves explicit direct when ambient disabled and updates pending deadlines',async()=>{
  const h=harness();h.offer(1,{direct:true});h.offer(2,{sender:'other'});await h.advance(20);h.setPolicy({...CHANNEL_GROUP_TIMING_DEFAULTS,enabled:false,directDebounceMs:100});h.scheduler.reconfigure();await h.advance(79);assert.equal(h.direct.length,0);await h.advance(1);assert.equal(h.direct.length,1);assert.equal(h.decisions.length,0);
  h.offer(3,{direct:true});h.setPolicy(null);h.scheduler.reconfigure();assert.equal(h.scheduler.pending().length,0);assert.equal(h.clock.timerCount(),0);await h.advance(200);assert.equal(h.direct.length,1);await h.scheduler.close();
});

test('close cancels timers and proof, exposes no message bodies, and ignores all later offers',async()=>{
  const h=harness();h.offer(1,{direct:true});h.offer(2,{sender:'other'});assert.doesNotMatch(JSON.stringify(h.scheduler.state()),/private message text|triggerIds|sender\.name/);await h.scheduler.close();assert.equal(h.clock.timerCount(),0);assert.equal(h.offer(3,{direct:true}),false);assert.equal(h.state().phase,'closed');await h.advance(500);assert.equal(h.direct.length,0);assert.equal(h.decisions.length,0);
});

test('recent source replay cache is bounded; active source IDs remain protected and old settled replay belongs to Host',async()=>{
  const h=harness({policy:{enabled:false}}),limit=CHANNEL_GROUP_MEMORY_LIMITS.recentEntries;
  for(let sequence=1;sequence<=limit+20;sequence++)h.offer(sequence);
  assert.equal(h.scheduler.retention().maxSeenEntries,limit);assert.equal(h.scheduler.retention().contexts,1);
  h.setPolicy({...CHANNEL_GROUP_TIMING_DEFAULTS,directDebounceMs:50,idleMs:300,messageThreshold:1000});
  assert.equal(h.offer(limit+20),false,'a recent duplicate is still rejected');assert.equal(h.offer(1),true,'old settled duplicates must be rejected by durable Host admission before offer');
  h.scheduler.cancel();h.offer(100000,{direct:true});for(let sequence=100001;sequence<=100000+limit+1;sequence++)h.offer(sequence);
  assert.equal(h.scheduler.retention().maxSeenEntries,limit);assert.equal(h.offer(100000,{direct:true}),false,'LRU eviction cannot revive a source still in an active batch');await h.scheduler.close();
});

test('completed decisions release known full triggers and cannot be requeued after Host callback settlement',async()=>{
  const h=harness({policy:{messageThreshold:1}});
  for(let sequence=1;sequence<=40;sequence++){h.offer(sequence,{blocks:[{type:'text',text:'x'.repeat(10000)}]});await flush();}
  assert.equal(h.decisions.length,40);const retained=h.scheduler.retention();assert.equal(retained.knownJobs,0);assert.equal(retained.fullKnownTriggers,0);assert.equal(retained.proofs,0);assert.equal(h.scheduler.requeue(h.decisions[0].jobs[0]),false);await h.scheduler.close();
});

test('direct proofs and watcher anchors retain only compact metadata and exact failed-delivery settlement clears a proof',async()=>{
  const h=harness();h.offer(1,{direct:true,blocks:[{type:'text',text:'private body'.repeat(10000)}]});await h.advance(50);
  let retained=h.scheduler.retention();assert.equal(retained.proofs,1);assert.equal(retained.fullProofTriggers,0);assert.equal(retained.fullKnownTriggers,0);
  const job=h.direct[0].job,pair={characterId:job.characterId,conversationId:job.conversationId,batchId:job.batchId,runId:'run-'+job.batchId};
  assert.equal(h.scheduler.retireDelivery({...pair,runId:'unrelated-run'}),false,'another run cannot retire the real run');assert.equal(h.scheduler.bindRun(pair),true);assert.equal(h.scheduler.retireDelivery({...pair,runId:'foreign-run'}),false);assert.equal(h.scheduler.retireDelivery(pair),true);assert.equal(h.scheduler.retireDelivery(pair),false);assert.equal(h.scheduler.delivered(pair),false);
  retained=h.scheduler.retention();assert.equal(retained.proofs,0);assert.equal(retained.knownJobs,0);assert.equal(retained.latestDirect,0);assert.equal(retained.watchers,0);
  h.offer(2,{direct:true,blocks:[{type:'text',text:'second private body'}]});await h.advance(50);h.delivered();retained=h.scheduler.retention();assert.equal(retained.watchers,1);assert.equal(retained.knownJobs,1);assert.equal(retained.fullKnownTriggers,0);h.scheduler.cancel(item=>item.kind==='watch');retained=h.scheduler.retention();assert.equal(retained.watchers,0);assert.equal(retained.knownJobs,0);assert.equal(retained.latestDirect,0);await h.scheduler.close();
});

test('a failed newer direct reply does not erase the previous successful watch anchor or reset its count',async()=>{
  const h=harness();h.offer(1,{direct:true});await h.advance(50);h.delivered();h.offer(2);await h.advance(50);assert.equal(h.state().watchers[0].remainingBatches,2);
  h.offer(3,{direct:true});await h.advance(50);const job=h.direct[1].job,pair={characterId:job.characterId,conversationId:job.conversationId,batchId:job.batchId,runId:'run-'+job.batchId};h.scheduler.bindRun(pair);h.scheduler.retireDelivery(pair);
  assert.equal(h.state().watchers[0].remainingBatches,2);assert.equal(h.state().watchers[0].startedByTriggerId,'m1');assert.equal(h.scheduler.retention().knownJobs,1);h.scheduler.cancel(item=>item.kind==='watch');assert.equal(h.state().watchers.length,0);assert.equal(h.scheduler.retention().knownJobs,0);await h.scheduler.close();
});

test('cancelled and requeued batch caches stay bounded while permanent active-job flags block revival',{timeout:5000},async()=>{
  const h=harness(),limit=CHANNEL_GROUP_MEMORY_LIMITS.recentEntries;
  for(let sequence=1;sequence<=limit+20;sequence++){h.offer(sequence,{direct:true});h.scheduler.cancel();}
  assert.equal(h.scheduler.retention().maxRetiredEntries,limit);assert.equal(h.scheduler.retention().knownJobs,0);
  await h.scheduler.close();
  let callbacks=0;const done=deferred(),requeue=harness({policy:{messageThreshold:1},onDecision:jobs=>{if(++callbacks<limit+20)assert.equal(requeue.scheduler.requeue(jobs[0]),true);else done.resolve();}});
  requeue.offer(1);await done.promise;await flush();assert.equal(callbacks,limit+20);assert.equal(requeue.scheduler.retention().maxRequeuedEntries,limit);assert.equal(requeue.scheduler.retention().knownJobs,0);
  await requeue.scheduler.close();
  const held=deferred(),active=harness({policy:{messageThreshold:1},onDecision:()=>held.promise});active.offer(1);await flush();const original=active.decisions[0].jobs[0];active.scheduler.cancel(job=>job.batchId===original.batchId);
  for(let sequence=2;sequence<=limit+30;sequence++){active.offer(sequence,{direct:true});active.scheduler.cancel(job=>job.kind==='direct');}
  assert.equal(active.scheduler.retention().maxRetiredEntries,limit);assert.equal(active.scheduler.requeue(original),false,'a cancelled active member cannot revive even after its retired-cache entry was evicted');held.resolve();await active.scheduler.close();
});

test('idle contexts are capped at 512 while active watches and timers are not evicted',async()=>{
  const h=harness({policy:{enabled:false}}),limit=CHANNEL_GROUP_MEMORY_LIMITS.idleContexts;
  for(let index=0;index<limit+30;index++)h.offer(1,{conversation:'idle-'+index});
  assert.equal(h.scheduler.retention().contexts,limit);assert.equal(h.state('role-a','idle-0'),null);assert.ok(h.state('role-a','idle-'+(limit+29)));
  h.setPolicy({...CHANNEL_GROUP_TIMING_DEFAULTS,directDebounceMs:50,idleMs:300,messageThreshold:3});h.offer(2,{conversation:'active-watch',direct:true});await h.advance(50);h.delivered();h.setPolicy({...CHANNEL_GROUP_TIMING_DEFAULTS,enabled:false});
  for(let index=0;index<limit+30;index++)h.offer(1,{conversation:'new-idle-'+index});
  assert.equal(h.scheduler.retention().idleContexts,limit);assert.equal(h.state('role-a','active-watch').watchers[0].remainingBatches,3);assert.equal(h.scheduler.retention().contexts,limit+1);await h.scheduler.close();
});

test('a completed callback that never created or bound a run cannot retain a future delivery proof',async()=>{
  const h=harness({bindDirect:false});h.offer(1,{direct:true});await h.advance(50);const job=h.direct[0].job,pair={...job,runId:'late-invented-run'};assert.equal(h.scheduler.retention().proofs,0);assert.equal(h.scheduler.retention().knownJobs,0);assert.equal(h.scheduler.retention().latestDirect,0);assert.equal(h.scheduler.bindRun(pair),false);assert.equal(h.scheduler.delivered(pair),false);assert.equal(h.state().watchers.length,0);await h.scheduler.close();
});
