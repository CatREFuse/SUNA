import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {runFailureState,runFailureNotice} from '../src/core/run-failure-notice.mjs';

const directInputTimers={now:()=>Date.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))};
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const failed=()=>Object.assign(Error('private provider error Bearer do-not-publish https://private.example/request'),{code:'MODEL_RETRY_EXHAUSTED',recovery:{retryCount:2,maxRetries:2,causeCode:'SERVER'}});
async function fixture(t,options={}){
 const dataDir=await mkdtemp(path.join(tmpdir(),'book-failure-notice-'));
 const book=createBookService({directInputTimers,dataDir,runtime:{run:async()=>{throw failed();}},...options});
 book.setSettings({developerMode:true,background:{diaryEnabled:false}});
 t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});return book;
}
const notices=book=>book.snapshot().messages.filter(m=>m.source?.type==='system-error');

test('fixed notice uses actual recovery metadata and never provider text',()=>{
 const notice=runFailureNotice(failed(),'MODEL_RETRY_EXHAUSTED');assert.match(notice,/系统错误/);assert.match(notice,/重试 2 次/);assert.doesNotMatch(notice,/private|Bearer|https/);
 for(const [code,word]of [['AUTH_REQUIRED','凭据'],['INSUFFICIENT_BALANCE','余额']])assert.match(runFailureNotice({recovery:{causeCode:code}},code),new RegExp(word));
 assert.doesNotMatch(runFailureNotice({recovery:{retryCount:Infinity}},'MODEL_RETRY_EXHAUSTED'),/Infinity/);
 assert.deepEqual(runFailureState(new DOMException('aborted','AbortError')), {status:'failed',code:'MODEL_ABORTED'});
  for(const [cancelSource,code]of [['shutdown','RUN_SHUTDOWN'],['policy','RUN_POLICY_CHANGED'],['revocation','RUN_PERMISSION_REVOKED'],['runtime','RUN_INTERRUPTED']]){
    const error=Object.assign(Error('interrupted'),{code:'RUN_CANCELLED',cancelSource});assert.equal(runFailureState(error).status,'failed');assert.equal(runFailureState(error).code,code);
  }
});

test('failed model sends exactly one durable system notice without Tone and remains failed',async t=>{
 let workerCalls=0;const book=await fixture(t,{workerClient:async()=>{workerCalls++;throw Error('must not use model for notice');}});
 const request={conversationId:'welcome',text:'question',requestId:'same-request'};
 const result=await book.sendMessage(request);assert.equal(result.runs[0].status,'failed');assert.equal(result.runs[0].code,'MODEL_RETRY_EXHAUSTED');assert.equal(result.runs[0].failureNotice.status,'completed');
 assert.equal(notices(book).length,1);assert.match(notices(book)[0].text,/重试 2 次/);assert.equal(workerCalls,0);
 const again=await book.sendMessage(request);assert.equal(again.duplicate,true);assert.equal(notices(book).length,1);assert.equal(book.snapshot().messageTasks.length,1);
});

test('direct inbound Channel failure uses the original conversation and reply lease',async t=>{
 const sent=[];const lease={accountId:'account',revision:7};
 const book=await fixture(t,{channels:{canReply:({replyLease})=>replyLease?.revision===7,send:async request=>{sent.push(request);return {ok:true,messageId:'external-notice'};}}});
 const conv=book.createConversation({channel:'onebot',kind:'direct',participantIds:['aiko'],channelTarget:{platform:'qq',kind:'private',accountId:'account',targetId:'qq:peer'}});
 const result=await book.ingestChannelEvent({conversationId:conv.id,messageId:'incoming',sender:{id:'peer',name:'Peer'},text:'question',roleEligibility:{aiko:true},replyLeases:{aiko:lease}});
 assert.equal(result.runs[0].status,'failed');assert.equal(sent.length,1);assert.equal(sent[0].conversation.id,conv.id);assert.deepEqual(sent[0].replyLease,lease);assert.equal(sent[0].message.source.type,'system-error');assert.equal(sent[0].message.status,'sending');assert.equal(result.runs[0].failureNotice.status,'completed');
});

test('notice delivery failure preserves model failure and a failed durable outbox record',async t=>{
 const book=await fixture(t,{channels:{send:async()=>{throw Object.assign(Error('disconnected'),{code:'CHANNEL_OFFLINE'});}}});
 const conv=book.createConversation({channel:'onebot',kind:'direct',participantIds:['aiko'],channelTarget:{platform:'qq',kind:'private',accountId:'account',targetId:'peer'}});
 const result=await book.ingestChannelEvent({conversationId:conv.id,messageId:'incoming',sender:{id:'peer',name:'Peer'},text:'question'});
 const run=result.runs[0];assert.equal(run.status,'failed');assert.equal(run.code,'MODEL_RETRY_EXHAUSTED');assert.equal(run.failureNotice.status,'failed');assert.equal(run.failureNotice.code,'CHANNEL_OFFLINE');
 assert.equal(book.getSendTask(run.failureNotice.taskId).status,'failed');assert.equal(notices(book)[0].status,'failed');
});

test('explicit user stop is audited and sends no failure notice',async t=>{
 const started=deferred();const book=await fixture(t,{runtime:{run:request=>new Promise((resolve,reject)=>{request.signal.addEventListener('abort',()=>reject(request.signal.reason),{once:true});started.resolve();})}});
 const pending=book.sendMessage({conversationId:'welcome',text:'question'});await started.promise;book.cancelConversation('welcome');const result=await pending;
 assert.equal(result.runs[0].status,'cancelled');assert.equal(result.runs[0].cancelReason,'USER_STOP');assert.equal(notices(book).length,0);assert.ok(book.getLogs().some(log=>log.event==='conversation.cancelled'&&log.payload.reason==='USER_STOP'));
});

test('unattributed model AbortError is failed and visible, not a fabricated user cancellation',async t=>{
 const book=await fixture(t,{runtime:{run:async()=>{throw new DOMException('aborted','AbortError');}}});const result=await book.sendMessage({conversationId:'welcome',text:'question'});
 assert.equal(result.runs[0].status,'failed');assert.equal(result.runs[0].code,'MODEL_ABORTED');assert.equal(notices(book).length,1);assert.ok(book.snapshot().conversations[0].lastError);
});

for(const terminate of [false,true,undefined])test(`failure after terminate=${terminate} only follows a confirmed progress message`,async t=>{
 const book=await fixture(t,{runtime:{run:async request=>{await request.tools.send_message({content:'<dialog>message</dialog>',...(terminate!==undefined?{terminate}:{})});throw failed();}}});book.setSettings({toneEnabled:false});
 const result=await book.sendMessage({conversationId:'welcome',text:'question'});assert.equal(result.runs[0].status,'failed');assert.equal(notices(book).length,terminate===false?1:0);
});

test('unknown Channel acceptance after progress prevents a duplicate notice',async t=>{
 let sent=0;const book=await fixture(t,{channels:{send:async()=>{sent++;return {ok:true,status:'accepted'};}},runtime:{run:async request=>{await request.tools.send_message({content:'<dialog>progress</dialog>',terminate:false});throw failed();}}});book.setSettings({toneEnabled:false});
 const conv=book.createConversation({channel:'onebot',kind:'direct',channelTarget:{platform:'qq',kind:'private',targetId:'peer'}});const result=await book.ingestChannelEvent({conversationId:conv.id,messageId:'in',sender:{id:'peer',name:'Peer'},text:'question'});
 assert.equal(sent,1);assert.equal(result.runs[0].failureNotice.reason,'existing_delivery');assert.equal(notices(book).length,0);
});

test('runtime delivery uncertainty does not generate another send',async t=>{
 const book=await fixture(t,{runtime:{run:async()=>{throw Object.assign(Error('unknown'),{code:'DELIVERY_UNCERTAIN'});}}});const result=await book.sendMessage({conversationId:'welcome',text:'question'});assert.equal(result.runs[0].code,'DELIVERY_UNCERTAIN');assert.equal(notices(book).length,0);
});

test('stop during error notification aborts the same outbox delivery',async t=>{
 const started=deferred();const book=await fixture(t,{channels:{send:({signal})=>new Promise((resolve,reject)=>{signal.addEventListener('abort',()=>reject(signal.reason),{once:true});started.resolve();})}});
 const conv=book.createConversation({channel:'onebot',kind:'direct',channelTarget:{platform:'qq',kind:'private',targetId:'peer'}});const pending=book.ingestChannelEvent({conversationId:conv.id,messageId:'in',sender:{id:'peer',name:'Peer'},text:'question'});await started.promise;book.cancelConversation(conv.id);const result=await pending;assert.equal(result.runs[0].status,'cancelled');assert.equal(book.snapshot().messageTasks[0].status,'cancelled');
});

test('notice deadline bounds an unresponsive Channel and retains uncertain delivery failure',async t=>{
 const book=await fixture(t,{failureNoticeTimeoutMs:20,cancellationGraceMs:5,channels:{send:()=>new Promise(()=>{})}});
 const conv=book.createConversation({channel:'onebot',kind:'direct',channelTarget:{platform:'qq',kind:'private',targetId:'peer'}});const result=await book.ingestChannelEvent({conversationId:conv.id,messageId:'in',sender:{id:'peer',name:'Peer'},text:'question'});
 assert.equal(result.runs[0].status,'failed');assert.equal(result.runs[0].failureNotice.code,'DELIVERY_UNCERTAIN');assert.equal(book.snapshot().messageTasks[0].status,'unknown');assert.equal(book.snapshot().messageTasks[0].error_code,'DELIVERY_UNCERTAIN');assert.equal(notices(book).length,1);
});

test('an upstream failure still sends exactly one failure notice',async t=>{
 const book=await fixture(t,{runtime:{run:async()=>{throw failed();}}});
 const result=await book.sendMessage({conversationId:'welcome',text:'question'});assert.equal(result.runs[0].status,'failed');assert.equal(result.runs[0].code,'MODEL_RETRY_EXHAUSTED');assert.equal(result.runs[0].failureNotice.status,'completed');assert.equal(notices(book).length,1);
});

test('permission revocation stops the run without leaking an error notification',async t=>{
 const started=deferred();const book=await fixture(t,{runtime:{run:request=>new Promise((resolve,reject)=>{request.signal.addEventListener('abort',()=>reject(request.signal.reason),{once:true});started.resolve();})}});
 const pending=book.sendMessage({conversationId:'welcome',text:'question'});await started.promise;book.revokeScreen({characterId:'aiko',conversationId:'welcome'});const result=await pending;assert.equal(result.runs[0].status,'failed');assert.equal(result.runs[0].code,'RUN_PERMISSION_REVOKED');assert.equal(result.runs[0].cancelSource,'revocation');assert.equal(notices(book).length,0);
});

test('a revoked Channel reply lease cannot be used to send the failure notification',async t=>{
 let allowed=true,sent=0;const book=await fixture(t,{channels:{canReply:()=>allowed,send:async()=>{sent++;return {ok:true,messageId:'unexpected'};}},runtime:{run:async()=>{allowed=false;throw failed();}}});
 const conv=book.createConversation({channel:'onebot',kind:'direct',channelTarget:{platform:'qq',kind:'private',targetId:'peer'}});await book.ingestChannelEvent({conversationId:conv.id,messageId:'in',sender:{id:'peer',name:'Peer'},text:'question'});assert.equal(sent,0);assert.equal(notices(book).length,0);
});

test('a late successful adapter cannot publish or resend after notification delivery became uncertain',async t=>{
 const released=deferred();let sends=0;const book=await fixture(t,{failureNoticeTimeoutMs:20,cancellationGraceMs:5,channels:{send:()=>{sends++;return released.promise;}}});
 const conv=book.createConversation({channel:'onebot',kind:'direct',channelTarget:{platform:'qq',kind:'private',targetId:'peer'}});const result=await book.ingestChannelEvent({conversationId:conv.id,messageId:'in',sender:{id:'peer',name:'Peer'},text:'question'});
 assert.equal(result.runs[0].failureNotice.code,'DELIVERY_UNCERTAIN');released.resolve({ok:true,messageId:'late-external'});await new Promise(resolve=>setImmediate(resolve));
 assert.equal(sends,1);assert.equal(notices(book).length,1);assert.equal(notices(book)[0].status,'unknown');assert.equal(book.snapshot().messageTasks[0].status,'unknown');assert.equal(book.snapshot().messageTasks[0].error_code,'DELIVERY_UNCERTAIN');
});

test('unsettled progress delivery is bounded and cannot trigger a second notification',async t=>{
 let sends=0;const book=await fixture(t,{failureNoticeTimeoutMs:20,cancellationGraceMs:5,channels:{send:()=>{sends++;return new Promise(()=>{});}},runtime:{run:async request=>{await request.tools.send_message({content:'<dialog>progress</dialog>',terminate:false});throw failed();}}});book.setSettings({toneEnabled:false});
 const conv=book.createConversation({channel:'onebot',kind:'direct',channelTarget:{platform:'qq',kind:'private',targetId:'peer'}});const result=await book.ingestChannelEvent({conversationId:conv.id,messageId:'in',sender:{id:'peer',name:'Peer'},text:'question'});
 assert.equal(sends,1);assert.equal(notices(book).length,0);assert.equal(result.runs[0].status,'failed');assert.equal(result.runs[0].failureNotice.code,'DELIVERY_UNCERTAIN');assert.equal(book.snapshot().messageTasks[0].error_code,'DELIVERY_UNCERTAIN');
});

test('shutdown is recorded separately from user stop and never sends a failure notification',async t=>{
 const started=deferred();const book=await fixture(t,{runtime:{run:request=>new Promise((resolve,reject)=>{request.signal.addEventListener('abort',()=>reject(request.signal.reason),{once:true});started.resolve();})}});
 const pending=book.sendMessage({conversationId:'welcome',text:'question'});await started.promise;book.cancelConversation('welcome',{source:'shutdown'});const result=await pending;assert.equal(result.runs[0].status,'failed');assert.equal(result.runs[0].code,'RUN_SHUTDOWN');assert.equal(result.runs[0].cancelSource,'shutdown');assert.equal(notices(book).length,0);
});

test('disabling Channel replies preserves the policy reason on a pending notice outbox',async t=>{
 const started=deferred();const book=await fixture(t,{channels:{send:({signal})=>new Promise((resolve,reject)=>{signal.addEventListener('abort',()=>reject(signal.reason),{once:true});started.resolve();})}});
 const conv=book.createConversation({channel:'onebot',kind:'direct',channelTarget:{platform:'qq',kind:'private',targetId:'peer'}});const pending=book.ingestChannelEvent({conversationId:conv.id,messageId:'in',sender:{id:'peer',name:'Peer'},text:'question'});await started.promise;book.updateConversation(conv.id,{replyEnabled:false});const result=await pending;
 assert.equal(result.runs[0].status,'failed');assert.equal(result.runs[0].code,'RUN_POLICY_CHANGED');assert.equal(book.snapshot().messageTasks[0].status,'failed');assert.equal(book.snapshot().messageTasks[0].error_code,'RUN_POLICY_CHANGED');
});

for(const source of ['user','policy'])test(`queued and active runs preserve the ${source} interruption without starting queued tools`,async t=>{
 const started=deferred();let calls=0;const book=await fixture(t,{runtime:{run:request=>{calls++;started.resolve();return new Promise((resolve,reject)=>request.signal.addEventListener('abort',()=>reject(request.signal.reason),{once:true}));}}});
 const conv=source==='user'?{id:'welcome'}:book.createConversation({channel:'onebot',kind:'direct',channelTarget:{platform:'qq',kind:'private',targetId:'peer'}});
 const send=(n)=>source==='user'?book.sendMessage({conversationId:conv.id,text:'question '+n}):book.ingestChannelEvent({conversationId:conv.id,messageId:'in-'+n,sender:{id:'peer',name:'Peer'},text:'question '+n});
 const first=send(1);await started.promise;const second=send(2);
 let queued;
 for(let i=0;i<200&&!queued;i++){
  queued=book.snapshot().directInputs.find(input=>input.conversationId===conv.id&&input.status==='queued');
  if(!queued)await new Promise(resolve=>setTimeout(resolve,5));
 }
 assert.ok(queued);
 assert.equal(book.snapshot().runs.filter(run=>run.conversationId===conv.id).length,1);
 if(source==='user')book.cancelConversation(conv.id);else book.updateConversation(conv.id,{replyEnabled:false});
 await Promise.all([first,second]);assert.equal(calls,1);assert.equal(notices(book).length,0);
 const [interrupted]=book.snapshot().runs.filter(run=>run.conversationId===conv.id);
 assert.equal(interrupted.status,source==='user'?'cancelled':'failed');
 assert.equal(interrupted.code,source==='user'?'RUN_CANCELLED':'RUN_POLICY_CHANGED');
 assert.equal(interrupted.cancelSource,source);
 assert.equal(book.snapshot().directInputs.find(input=>input.id===queued.id).status,'cancelled');
});

for(const scenario of ['delivered','unknown','unreleased','progress'])test('ephemeral cleanup after '+scenario+' send',async t=>{
 const sends=[];
 const book=await fixture(t,{
   channels:{send:async({message})=>{sends.push(message);return scenario==='unknown'?{ok:true,status:'unknown'}:{ok:true,messageId:String(sends.length)};}},
   runtime:{run:async request=>{
     const receipt=await request.tools.send_message({content:'<dialog>one</dialog><dialog>two</dialog>',terminate:scenario!=='progress'});
     throw Object.assign(new Error('Ephemeral run cleanup failed'),{code:'EPHEMERAL_CLEANUP_FAILED',leaseReleased:scenario!=='unreleased',finalSendTaskId:scenario==='progress'?undefined:receipt.task_id,sessionId:'fixture-session'});
   }}
 });
 book.setSettings({toneEnabled:false});
 const conversation=book.createConversation({channel:'onebot',kind:'direct',channelTarget:{platform:'qq',kind:'private',targetId:'peer'}});
 const result=await book.ingestChannelEvent({conversationId:conversation.id,messageId:'in',sender:{id:'peer',name:'Peer'},text:'question'});
 const run=result.runs[0];
 if(scenario==='delivered'){
   assert.equal(run.status,'completed');
   assert.equal(run.sessionId,'fixture-session');
   assert.deepEqual(run.cleanupWarning,{code:'EPHEMERAL_CLEANUP_FAILED',leaseReleased:true});
   assert.equal(sends.length,2);
   assert.ok(book.getLogs().some(log=>log.event==='run.cleanup_warning'&&log.payload.runId===run.id));
 }else{
   assert.equal(run.status,'failed');
   assert.equal(run.code,'EPHEMERAL_CLEANUP_FAILED');
   assert.equal(run.cleanupWarning,undefined);
   assert.equal(notices(book).length,scenario==='progress'?1:0);
   if(scenario==='progress')assert.match(notices(book)[0].text,/临时资源清理异常/);
 }
});

for(const spoken of ['', '稍后把结果发来'])test('recovered progress receipt needs a delivered final result '+JSON.stringify(spoken),async t=>{
 const book=await fixture(t,{runtime:{run:async request=>{
   const receipt=await request.tools.send_message({content:'正在处理',terminate:false},{bridgeCallId:'p1'});
   assert.equal(request.reconcileProgressSend('p1',receipt).task_id,receipt.task_id);
   return {text:spoken};
 }}});
 book.setSettings({toneEnabled:false});
 const {runs}=await book.sendMessage({conversationId:'welcome',text:'整理结果'});
 assert.equal(runs[0].code,'NO_VISIBLE_OUTPUT');
 assert.equal(notices(book).length,1);
 assert.equal(book.snapshot().messages.filter(row=>row.sender.type==='character').length,2);
});

test('an ordinary explicit attachment obligation rejects a text-only final before sending',async t=>{
 const book=await fixture(t,{runtime:{run:async request=>{
   await request.tools.send_message({content:'正在取图',terminate:false,required_outputs:{images:1}});
   return request.tools.send_message({content:'我会给你',terminate:true});
 }}});
 book.setSettings({toneEnabled:false});
 const {runs}=await book.sendMessage({conversationId:'welcome',text:'给我图'});
 assert.equal(runs[0].code,'TASK_OUTPUT_MISSING');
 assert.equal(notices(book).length,1);
 assert.equal(book.snapshot().messages.some(row=>row.text==='我会给你'),false);
});
