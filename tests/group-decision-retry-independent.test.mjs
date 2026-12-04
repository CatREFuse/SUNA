import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {decideGroupParticipation} from '../src/core/group-decision.mjs';
import {createBookService} from '../src/core/book-service.mjs';

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
async function until(check,ms=2000){const end=Date.now()+ms;while(Date.now()<end){if(check())return;await wait(2);}assert.fail('condition not reached');}
const transient=()=>Object.assign(new Error('isolated transient network failure'),{code:'WORKER_CLIENT_FAILED',retryable:true});
const input=workerClient=>({workerClient,conversationId:'isolated-group',batchId:'isolated-batch',sourceMessages:[{id:'source',conversationId:'isolated-group',sequence:1,sender:{type:'human',id:'visitor'},text:'frozen public text'}],candidates:[{characterId:'a',name:'candidate',sourceIds:['source']}],timeoutMs:1000});

test('legacy omitted retry option and explicit zero each retain exactly one request',async()=>{
  for(const patch of [{},{maxRetries:0,retryDelayMs:1}]){
    let calls=0;await assert.rejects(decideGroupParticipation({...input({request:async()=>{calls++;throw transient();}}),...patch}),{code:'WORKER_CLIENT_FAILED'});assert.equal(calls,1);
  }
});

test('retry counts zero through three are additional attempts, never unbounded retries',async()=>{
  for(let maxRetries=0;maxRetries<=3;maxRetries++){
    let calls=0;const retries=[];
    await assert.rejects(decideGroupParticipation({...input({request:async()=>{calls++;throw transient();}}),maxRetries,retryDelayMs:1,onRetry:value=>retries.push(value)}));
    assert.equal(calls,1+maxRetries);assert.equal(retries.length,maxRetries);
    assert.deepEqual(retries.map(value=>value.delayMs),[1,2,4].slice(0,maxRetries));
  }
});

test('each deadline gets a fresh internal signal without aborting its still-current caller',async()=>{
  const signals=[],outer=new AbortController();
  await assert.rejects(decideGroupParticipation({...input({request:async request=>{signals.push(request.signal);return new Promise(()=>{});}}),maxRetries:2,retryDelayMs:1,timeoutMs:8,signal:outer.signal}),error=>error.code==='GROUP_DECISION_TIMEOUT'&&error.attemptCount===3);
  assert.equal(signals.length,3);assert.equal(new Set(signals).size,3);assert(signals.every(signal=>signal.aborted));assert.equal(outer.signal.aborted,false);
});

test('transient failures share frozen input and pin context but carry distinct attempt accounting identities',async()=>{
  const requests=[],telemetry=[],diagnostics=[];
  const result=await decideGroupParticipation({...input({request:async request=>{
    requests.push(request);request.onTelemetry({id:`fixture-call-${requests.length}`,category:'client-worker',...request.telemetryContext,usage:{source:'unavailable',coverage:'unknown'}});
    if(requests.length<3)throw transient();return {result:{characterIds:['a']}};
  }}),maxRetries:2,retryDelayMs:1,onTelemetry:record=>telemetry.push(record),onDiagnostic:record=>diagnostics.push(record)});
  assert.deepEqual(result,{characterIds:['a']});assert.equal(requests.length,3);assert.equal(telemetry.length,3);assert.equal(diagnostics.length,3);
  assert.equal(new Set(requests.map(request=>request.retryContext)).size,1);assert.equal(typeof requests[0].retryContext,'object');
  assert.equal(new Set(telemetry.map(record=>record.attemptId)).size,3);assert(telemetry.every(record=>record.roundId==='isolated-batch'));
  assert.deepEqual(diagnostics.map(record=>record.attemptNumber),[1,2,3]);assert(diagnostics.every(record=>record.maxAttempts===3));
  assert(telemetry.every(record=>record.usage.coverage==='unknown'));assert(requests.every(request=>request.timeoutMs===1000));
});

test('mutating caller messages, candidates, history and prompt after admission cannot alter a later attempt',async()=>{
  const gate=deferred(),requests=[];
  const requestInput=input({request:async request=>{requests.push(request);if(requests.length===1)return gate.promise;return {result:{characterIds:['a']}};}});
  requestInput.history=[{id:'history',conversationId:'isolated-group',sequence:0,sender:{type:'human',id:'visitor'},text:'old history'}];requestInput.prompt='frozen policy';
  const task=decideGroupParticipation({...requestInput,maxRetries:1,retryDelayMs:1});await until(()=>requests.length===1);
  requestInput.sourceMessages[0].text='LATE_PRIVATE_MARKER';requestInput.candidates.push({characterId:'outsider',sourceIds:['source']});requestInput.history[0].text='LATE_HISTORY_MARKER';requestInput.prompt='changed policy';
  gate.reject(transient());await task;assert.equal(requests.length,2);assert.deepEqual(requests[0].messages,requests[1].messages);assert(!JSON.stringify(requests[1].messages).includes('LATE_'));assert(requests[1].messages[0].content.startsWith('frozen policy'));
});

test('all attempt failures retry regardless of adapter classification, except invalidated model selection',async()=>{
  for(const code of ['WORKER_CLIENT_AUTH','WORKER_CLIENT_CONFIG','WORKER_CLIENT_PROVIDER','WORKER_CLIENT_FORMAT','WORKER_CLIENT_RESULT','WORKER_CLIENT_SELECTION_CHANGED','GROUP_DECISION_RESULT','GROUP_DECISION_STALE','WORKER_CLIENT_CANCELLED']){
    let calls=0;await assert.rejects(decideGroupParticipation({...input({request:async()=>{calls++;throw Object.assign(new Error('isolated permanent failure'),{code,retryable:true});}}),maxRetries:3,retryDelayMs:1}),{code});assert.equal(calls,code==='WORKER_CLIENT_SELECTION_CHANGED'?1:4);
  }
});

test('invalid candidate and duplicate model output consume the configured retries',async()=>{
  for(const result of [{characterIds:['outsider']},{characterIds:['a','a']},{characterIds:['a'],tools:[{name:'send_message'}]}]){
    let calls=0;await assert.rejects(decideGroupParticipation({...input({request:async()=>{calls++;return {result};}}),maxRetries:3,retryDelayMs:1}));assert.equal(calls,4);
  }
});

test('caller cancellation interrupts backoff promptly and no late retry or diagnostic can resurrect the batch',async()=>{
  const controller=new AbortController(),retryReady=deferred(),requests=[],records=[];
  const task=decideGroupParticipation({...input({request:async request=>{requests.push(request);throw transient();}}),maxRetries:2,retryDelayMs:1000,signal:controller.signal,onRetry:()=>retryReady.resolve(),onDiagnostic:record=>records.push(record)});
  await retryReady.promise;controller.abort(Object.assign(new Error('isolated superseded batch'),{code:'GROUP_DECISION_STALE'}));
  await Promise.race([assert.rejects(task,{code:'GROUP_DECISION_STALE'}),wait(100).then(()=>assert.fail('cancellation waited for the entire backoff'))]);
  const frozen=structuredClone(records);requests[0].onDiagnostic({stage:'complete',status:'completed',modelCallAttempted:true});await wait(5);assert.deepEqual(records,frozen);assert.equal(requests.length,1);
});

test('an eligibility change after a failed attempt blocks retry before any new model operation',async()=>{
  let current=true,calls=0;
  await assert.rejects(decideGroupParticipation({...input({request:async()=>{calls++;current=false;throw transient();}}),maxRetries:2,retryDelayMs:1,isCurrent:()=>current}),{code:'GROUP_DECISION_STALE'});assert.equal(calls,1);
});

test('controlled Retry-After extends backoff only up to thirty seconds',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let calls=0;const retried=deferred(),retryRecords=[];
  const task=decideGroupParticipation({...input({request:async()=>{calls++;if(calls===1)throw Object.assign(transient(),{retryAfterMs:120000});return {result:{characterIds:[]}};}}),timeoutMs:120000,maxRetries:1,retryDelayMs:1,onRetry:record=>{retryRecords.push(record);retried.resolve();}});
  await retried.promise;assert.equal(retryRecords[0].delayMs,30000);assert.equal(calls,1);
  t.mock.timers.tick(29999);for(let i=0;i<8;i++)await Promise.resolve();assert.equal(calls,1);
  t.mock.timers.tick(1);await task;assert.equal(calls,2);
});

test('Channel default retries can recover once without starting multiple role runs; desktop keeps the single-call contract',async t=>{
  const directory=await mkdtemp(path.join(tmpdir(),'suna-independent-group-retry-')),requests=[],runs=[],counts=new Map();
  const book=createBookService({dataDir:directory,runtime:{run:async request=>{runs.push(request);return request.tools.no_reply({});}},workerClient:{request:async request=>{
    requests.push(request);const content=JSON.parse(request.messages[1].content),n=(counts.get(content.conversationId)??0)+1;counts.set(content.conversationId,n);
    if(n<3)throw transient();return {result:content.decisionWindow?{decisions:content.candidates.map(candidate=>({characterId:candidate.characterId,shouldReply:true,reason:'isolated decision',resolvedReferences:[]}))}:{characterIds:content.candidates.map(candidate=>candidate.characterId)}};
  }}});
  t.after(async()=>{await book.close();await rm(directory,{recursive:true,force:true});});
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:true,idleMs:10,maxWaitMs:30},channelGroupScheduler:{enabled:true,idleMs:10,messageThreshold:1,directDebounceMs:0,followupBatches:0}});
  assert.equal(book.snapshot().settings.channelGroupSchedulerEffective.decisionRetryCount,3);
  const channel=book.createConversation({kind:'group',channel:'onebot',title:'isolated channel',participantIds:['aiko'],replyEnabled:true,scheduler:{enabled:true},channelTarget:{platform:'qq',accountId:'fixture',kind:'group',targetId:'isolated-retry-group'}}),desktop=book.createConversation({kind:'group',title:'isolated desktop',participantIds:['aiko']});
  await book.ingestChannelEvent({conversationId:channel.id,messageId:'source',text:'public source',sender:{id:'visitor'}});await book.sendMessage({conversationId:desktop.id,text:'desktop source'});
  await until(()=>runs.length===1&&book.snapshot().runs.some(run=>run.conversationId===channel.id&&run.status==='silent'),6500);
  assert.equal(counts.get(channel.id),3);assert.equal(counts.get(desktop.id),1);assert.equal(runs.length,1);assert.equal(runs[0].conversation.id,channel.id);
  assert.equal(book.snapshot().runs.filter(run=>run.conversationId===channel.id).length,1);assert(book.snapshot().runs.some(run=>run.conversationId===desktop.id&&run.status==='failed'));
  await book.ingestChannelEvent({conversationId:channel.id,messageId:'source',text:'public source',sender:{id:'visitor'}});await wait(30);assert.equal(counts.get(channel.id),3);
});
