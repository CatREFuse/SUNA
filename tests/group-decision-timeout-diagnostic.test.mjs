import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {decideGroupParticipation} from '../src/core/group-decision.mjs';
import {createBookService} from '../src/core/book-service.mjs';

const input=()=>({conversationId:'group',batchId:'batch',sourceMessages:[{id:'source',sequence:1,conversationId:'group',sender:{type:'human',id:'visitor'},text:'public source'}],candidates:[{characterId:'a',sourceIds:['source']}],timeoutMs:15});

test('a preparation timeout names the actual stage, preserves one-call budget and emits one safe diagnostic',async()=>{
  const records=[];let calls=0,request;
  await assert.rejects(decideGroupParticipation({...input(),onDiagnostic:value=>records.push(value),workerClient:{request:async value=>{
    calls++;request=value;value.onDiagnostic({stage:'auth-lock',status:'start',elapsedMs:3,durationMs:0,modelCallAttempted:false,apiKey:'SECRET_KEY',prompt:'PRIVATE_PROMPT',content:'PRIVATE_TEXT'});
    return new Promise(()=>{});
  }}}),error=>error.code==='GROUP_DECISION_TIMEOUT'&&error.message.includes('读取客户端授权')&&error.decisionRequest.stage==='auth-lock');
  assert.equal(calls,1);assert.equal(request.timeoutMs,15);assert(request.signal.aborted);assert.equal(records.length,1);assert.equal(records[0].status,'timeout');assert.equal(records[0].modelCallAttempted,false);
  const serialized=JSON.stringify(records);for(const secret of ['SECRET_KEY','PRIVATE_PROMPT','PRIVATE_TEXT','apiKey','content'])assert(!serialized.includes(secret));
});

test('a dispatched request timeout is distinguishable from preparation and late diagnostics cannot mutate it',async()=>{
  const records=[];let request;
  await assert.rejects(decideGroupParticipation({...input(),onDiagnostic:value=>records.push(value),workerClient:{request:async value=>{
    request=value;value.onDiagnostic({stage:'dependencies',status:'completed',elapsedMs:2,durationMs:2,modelCallAttempted:false});
    value.onDiagnostic({stage:'stream',status:'start',elapsedMs:4,durationMs:0,modelCallAttempted:true,providerKind:'openai-auth',modelId:'fixture-model',reasoningEffort:''});return new Promise(()=>{});
  }}}),error=>error.code==='GROUP_DECISION_TIMEOUT'&&error.message.includes('等待模型响应'));
  assert.equal(records.length,1);assert.equal(records[0].stage,'stream');assert.equal(records[0].modelCallAttempted,true);assert.deepEqual(records[0].phaseTimings,[{stage:'dependencies',durationMs:2}]);
  const frozen=structuredClone(records[0]);request.onDiagnostic({stage:'complete',status:'completed',elapsedMs:9000,modelCallAttempted:true});assert.deepEqual(records,[frozen]);
});

test('caller cancellation retains cancellation identity instead of being reported as a timeout',async()=>{
  const controller=new AbortController(),records=[];
  const task=decideGroupParticipation({...input(),timeoutMs:1000,signal:controller.signal,onDiagnostic:value=>records.push(value),workerClient:{request:async request=>{request.onDiagnostic({stage:'stream',status:'start',modelCallAttempted:true});return new Promise(()=>{});}}});
  await Promise.resolve();controller.abort(Object.assign(new Error('superseded'),{code:'GROUP_DECISION_STALE'}));await assert.rejects(task,{code:'GROUP_DECISION_STALE'});
  assert.equal(records[0].status,'cancelled');assert.equal(records[0].code,'GROUP_DECISION_STALE');assert.equal(records[0].deadlineOverrunMs,0);
});

test('diagnostic failures and malformed events cannot alter successful selection or frozen adapter errors',async()=>{
  const records=[];
  assert.deepEqual(await decideGroupParticipation({...input(),onDiagnostic:value=>{records.push(value);throw Error('sink failure');},workerClient:{request:async request=>{request.onDiagnostic({stage:'__proto__',status:'start',apiKey:'SECRET'});request.onDiagnostic({stage:Object.create(null),status:'start'});request.onDiagnostic(Object.defineProperty({},'stage',{get(){throw Error('malformed diagnostic');}}));request.onDiagnostic({stage:'complete',status:'completed',elapsedMs:4,modelCallAttempted:true});return {result:{characterIds:[]}};}}}),{characterIds:[]});
  assert.equal(records.length,1);assert.equal(records[0].status,'completed');assert.equal(records[0].stage,'complete');assert(!JSON.stringify(records).includes('SECRET'));
  const original=Object.freeze(Object.assign(new Error('fixture failure'),{code:'WORKER_CLIENT_FAILED'}));
  await assert.rejects(decideGroupParticipation({...input(),workerClient:{request:async()=>{throw original;}}}),error=>error===original);
});

test('book persists safe preparation failure diagnostics without inventing model usage or starting DSH',async t=>{
  const directory=await mkdtemp(path.join(tmpdir(),'suna-group-request-stage-'));let requests=0,runtimeCalls=0;
  const book=createBookService({dataDir:directory,runtime:{run:async()=>{runtimeCalls++;}},workerClient:{request:async request=>{
    requests++;request.onDiagnostic({stage:'auth-lock',status:'failed',elapsedMs:6,durationMs:6,modelCallAttempted:false,causeCode:'CLIENT_AUTH_LOCK_TIMEOUT',credential:'SECRET'});
    throw Object.assign(new Error('Worker 客户端请求超时'),{code:'WORKER_CLIENT_TIMEOUT'});
  }}});
  t.after(async()=>{await book.close();await rm(directory,{recursive:true,force:true});});
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},channelGroupScheduler:{enabled:true,decisionRetryCount:0,idleMs:10,messageThreshold:1,directDebounceMs:0,followupBatches:0}});
  const conv=book.createConversation({kind:'group',channel:'onebot',title:'isolated group',participantIds:['aiko'],scheduler:{enabled:true},replyEnabled:true,channelTarget:{platform:'qq',accountId:'fixture',kind:'group',targetId:'fixture-group'}});
  await book.ingestChannelEvent({conversationId:conv.id,messageId:'source',text:'public source',sender:{id:'visitor'}});
  const deadline=Date.now()+1500;while(Date.now()<deadline&&!book.snapshot().runs.some(run=>run.conversationId===conv.id&&run.status==='failed'))await new Promise(resolve=>setTimeout(resolve,5));
  const run=book.snapshot().runs.find(run=>run.conversationId===conv.id&&run.status==='failed');assert(run);assert.equal(run.decisionRequest.stage,'auth-lock');assert.equal(run.decisionRequest.causeCode,'CLIENT_AUTH_LOCK_TIMEOUT');assert.equal(run.decisionRequest.modelCallAttempted,false);
  assert.equal(runtimeCalls,0);assert.equal(requests,1);assert.equal(book.getConversationObservability({conversationId:conv.id}).items.filter(item=>item.category==='client-worker').length,0);
  const logs=book.getLogs({limit:100}).filter(row=>row.event==='scheduler.decision.request');assert.equal(logs.length,1);assert.equal(logs[0].payload.status,'timeout');assert(!JSON.stringify(logs).includes('SECRET'));
  await book.ingestChannelEvent({conversationId:conv.id,messageId:'source',text:'public source',sender:{id:'visitor'}});await new Promise(resolve=>setTimeout(resolve,20));assert.equal(requests,1);
});
