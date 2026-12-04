import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {mergeChannelGroupScheduler,resolveChannelGroupScheduler,validateChannelGroupScheduler} from '../src/core/group-scheduler.mjs';

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check){const deadline=Date.now()+11500;while(Date.now()<deadline){if(check())return;await wait(5);}assert.fail('retry fixture did not settle');}
function decision(input){return {result:{decisions:input.candidates.map(candidate=>({characterId:candidate.characterId,shouldReply:true,reason:'isolated fixture',resolvedReferences:[]}))}};}
const transient=()=>Object.assign(new Error('isolated transient failure'),{code:'WORKER_CLIENT_FAILED',retryable:true,httpStatus:503});
async function fixture(t,{respond,retryCount}={}){
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-group-retry-core-')),calls=[],runs=[];
  const workerClient={request:async request=>{const input=JSON.parse(request.messages[1].content);calls.push({request,input});return respond?respond(request,input,calls.length):decision(input);}};
  const book=createBookService({dataDir,workerClient,runtime:{run:async request=>{runs.push(request);return request.tools.no_reply({});}}});
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},channelGroupScheduler:{enabled:true,idleMs:10,messageThreshold:1,directDebounceMs:0,followupBatches:0,...(retryCount===undefined?{}:{decisionRetryCount:retryCount})}});
  const conv=book.createConversation({kind:'group',title:'isolated retry group',channel:'onebot',participantIds:['aiko'],replyEnabled:true,scheduler:{enabled:true},channelTarget:{platform:'qq',accountId:'fixture',kind:'group',targetId:'fixture-group'}});
  return {book,conv,calls,runs,incoming:(id,patch={})=>book.ingestChannelEvent({conversationId:conv.id,messageId:id,text:id,sender:{id:'visitor'},...patch}),states:()=>book.snapshot().runs.filter(run=>run.conversationId===conv.id)};
}

test('Channel retry count defaults to three, accepts zero through three and null restores inheritance',()=>{
  assert.equal(resolveChannelGroupScheduler().decisionRetryCount,3);
  for(const count of [0,1,2,3])assert.equal(validateChannelGroupScheduler({decisionRetryCount:count}).decisionRetryCount,count);
  for(const count of [-1,4,1.5,'2',true])assert.throws(()=>validateChannelGroupScheduler({decisionRetryCount:count}),{code:'INVALID_GROUP_SCHEDULER'});
  assert.equal(resolveChannelGroupScheduler({},mergeChannelGroupScheduler({decisionRetryCount:0},{decisionRetryCount:null})).decisionRetryCount,3);
});

test('a transient Channel failure retries once with frozen input and records two attempts before one DSH run',async t=>{
  const f=await fixture(t,{respond:async(request,input,number)=>{
    await request.onTelemetry?.({id:`isolated-call-${number}`,category:'client-worker',kind:'model',status:number===1?'failed':'completed',...request.telemetryContext,modelId:'fixture',providerKind:'api-key',usage:{input:1,output:1,total:2,source:'adapter'},timing:{totalMs:5}});
    if(number===1)throw transient();return decision(input);
  }});
  assert.equal(f.book.snapshot().settings.channelGroupSchedulerEffective.decisionRetryCount,3);
  const source=await f.incoming('source');await until(()=>f.runs.length===1&&f.states().some(run=>run.status==='silent'));
  assert.equal(f.calls.length,2);assert.deepEqual(f.calls[0].input,f.calls[1].input);assert.equal(f.calls[0].request.retryContext,f.calls[1].request.retryContext);
  assert.notEqual(f.calls[0].request.telemetryContext.attemptId,f.calls[1].request.telemetryContext.attemptId);assert.equal(f.calls[0].request.telemetryContext.roundId,f.calls[1].request.telemetryContext.roundId);
  const usage=f.book.getConversationObservability({conversationId:f.conv.id}).items.filter(item=>item.category==='client-worker');assert.equal(usage.length,2);assert.equal(new Set(usage.map(item=>item.attemptId)).size,2);assert(usage.every(item=>item.estimate.status==='unconfigured'));
  const diagnostics=f.book.getLogs({limit:100}).filter(item=>item.event==='scheduler.decision.request');assert.deepEqual(diagnostics.map(item=>item.payload.attemptNumber).sort(),[1,2]);
  assert.equal(diagnostics.find(item=>item.payload.attemptNumber===1).payload.httpStatus,503);assert.equal(diagnostics.find(item=>item.payload.attemptNumber===1).payload.retryable,true);
  assert.equal(f.book.getLogs({limit:100}).find(item=>item.event==='scheduler.decision.retry').payload.httpStatus,503);
  assert.deepEqual(f.states()[0].triggerIds,[source.message.id]);await f.incoming('source');await wait(30);assert.equal(f.calls.length,2);assert.equal(f.runs.length,1);
});

test('exhausted retries consume a source only once and do not start DSH or replay on duplicate ingress',async t=>{
  const f=await fixture(t,{respond:async()=>{throw transient();}});await f.incoming('exhausted');await until(()=>f.states().some(run=>run.status==='failed'));
  assert.equal(f.calls.length,4);assert.equal(f.runs.length,0);assert.equal(f.states().length,1);assert.equal(f.states()[0].decisionRequest.attemptNumber,4);assert.match(f.states()[0].error,/共尝试 4 次/);
  await f.incoming('exhausted');await wait(30);assert.equal(f.calls.length,4);assert.equal(f.states().length,1);
});

test('zero retry configuration preserves one attempt even for a timeout',async t=>{
  const f=await fixture(t,{retryCount:0,respond:async()=>{throw Object.assign(new Error('fixture timeout'),{code:'WORKER_CLIENT_TIMEOUT',retryable:true});}});await f.incoming('no-retry');await until(()=>f.states().some(run=>run.status==='failed'));assert.equal(f.calls.length,1);assert.equal(f.runs.length,0);
});

test('direct mention during retry backoff cancels the old judgment and proceeds without waiting',async t=>{
  const f=await fixture(t,{respond:async()=>{throw transient();}});await f.incoming('ambient');await until(()=>f.book.getLogs({limit:100}).some(row=>row.event==='scheduler.decision.retry'));
  const directed=await f.incoming('direct',{mentionIds:['aiko']});assert.equal(f.runs.length,1);assert.equal(f.runs[0].route,'direct');assert.equal(directed.runs[0].route,'direct');
  await wait(1100);assert.equal(f.calls.length,1);assert.equal(f.runs.length,1);assert.equal(f.states().filter(run=>run.route==='direct').length,1);
});

test('default migration is read-only and preserves persisted global and per-group retry overrides',async t=>{
 const dataDir=await mkdtemp(path.join(tmpdir(),'suna-retry-inheritance-'));let book=createBookService({dataDir});
 t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
 const before=book.snapshot().settings;assert.equal(before.channelGroupSchedulerEffective.decisionRetryCount,3);assert.equal(before.channelGroupScheduler?.decisionRetryCount,undefined);
 assert.equal(book.snapshot().settings.version,before.version);assert.equal(book.snapshot().settings.channelGroupScheduler?.decisionRetryCount,undefined);
 book.setSettings({channelGroupScheduler:{decisionRetryCount:2}});
 const group=book.createConversation({kind:'group',channel:'onebot',title:'isolated override',participantIds:['aiko'],replyEnabled:true,scheduler:{enabled:true,decisionRetryCount:1},channelTarget:{platform:'qq',accountId:'fixture',kind:'group',targetId:'fixture-override'}});
 const savedVersion=book.snapshot().settings.version;await book.close();book=createBookService({dataDir});
 const loaded=book.snapshot();assert.equal(loaded.settings.version,savedVersion);assert.equal(loaded.settings.channelGroupScheduler.decisionRetryCount,2);assert.equal(loaded.settings.channelGroupSchedulerEffective.decisionRetryCount,2);
 const sameGroup=loaded.conversations.find(x=>x.id===group.id);assert.equal(sameGroup.scheduler.decisionRetryCount,1);assert.equal(sameGroup.schedulerEffective.decisionRetryCount,1);
 book.setSettings({channelGroupScheduler:{decisionRetryCount:null}});assert.equal(book.snapshot().settings.channelGroupSchedulerEffective.decisionRetryCount,3);assert.equal(book.snapshot().settings.channelGroupScheduler.decisionRetryCount,undefined);
});
