import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';

const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const failure=()=>Object.assign(Error('fixture model failure'),{code:'MODEL_RETRY_EXHAUSTED',recovery:{retryCount:2,maxRetries:2,causeCode:'SERVER'}});
async function setup(t,options={}){
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-independent-recovery-'));
  const book=createBookService({dataDir,cancellationGraceMs:5,failureNoticeTimeoutMs:1000,runtime:{run:async()=>{throw failure();}},...options});
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false}});
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  const conv=book.createConversation({channel:'onebot',kind:'direct',participantIds:['aiko'],channelTarget:{platform:'qq',kind:'private',accountId:'fixture-account',targetId:'fixture-peer'}});
  return {book,conv,input:{conversationId:conv.id,messageId:'fixture-in',sender:{id:'fixture-peer',name:'Fixture'},text:'fixture request'}};
}
function abortableSend(started,seen){
  return request=>new Promise((resolve,reject)=>{
    seen.push(request);started.resolve(request);
    request.signal.addEventListener('abort',()=>reject(request.signal.reason),{once:true});
    if(request.signal.aborted)reject(request.signal.reason);
  });
}

test('independent: revoking role tools during notice aborts its existing outbox and never retries send',async t=>{
  const started=deferred(),seen=[];
  const {book,conv,input}=await setup(t,{channels:{send:abortableSend(started,seen)}});
  const pending=book.ingestChannelEvent(input);await started.promise;
  book.revokeToolPermissions({characterId:'aiko'});
  const result=await pending;
  assert.equal(seen.length,1);
  assert.equal(seen[0].signal.aborted,true);
  assert.equal(result.runs[0].status,'failed');
  assert.equal(result.runs[0].code,'RUN_PERMISSION_REVOKED');
  assert.equal(book.snapshot().messageTasks[0].status,'failed');
  assert.ok(!book.snapshot().messages.some(m=>m.conversationId===conv.id&&m.source?.type==='system-error'&&m.status==='delivered'));
});

test('independent: disabling automatic replies during notice prevents completed delivery',async t=>{
  const started=deferred(),seen=[];
  const {book,conv,input}=await setup(t,{channels:{send:abortableSend(started,seen)}});
  const pending=book.ingestChannelEvent(input);await started.promise;
  book.updateConversation(conv.id,{replyEnabled:false});
  const result=await pending;
  assert.equal(seen.length,1);
  assert.equal(seen[0].signal.aborted,true);
  assert.equal(result.runs[0].status,'failed');
  assert.equal(result.runs[0].code,'RUN_POLICY_CHANGED');
  assert.notEqual(book.snapshot().messageTasks[0].status,'completed');
});

test('independent: explicit stop while upstream failure notice is pending aborts delivery without extra send',async t=>{
  const started=deferred(),seen=[];
  const runtime={run:async()=>{throw Object.assign(new Error('upstream failure'),{code:'MODEL_RETRY_EXHAUSTED'});}};
  const {book,conv,input}=await setup(t,{runtime,channels:{send:abortableSend(started,seen)}});
  const pending=book.ingestChannelEvent(input);await started.promise;
  book.cancelConversation(conv.id);
  const result=await pending;
  assert.equal(seen.length,1);
  assert.equal(seen[0].signal.aborted,true);
  assert.notEqual(book.snapshot().messageTasks[0].status,'completed');
  assert.ok(book.getLogs().some(log=>log.event==='conversation.cancelled'&&log.payload.reason==='USER_STOP'));
  assert.equal(result.runs[0].status,'cancelled');
  assert.equal(result.runs[0].code,'RUN_CANCELLED');
});

test('independent: revoking one role cannot abort another role notification or mix its conversation',async t=>{
  const firstStarted=deferred(),secondStarted=deferred(),releaseSecond=deferred(),seen=[];
  const {book,conv,input}=await setup(t,{channels:{send:request=>{
    seen.push(request);
    if(request.character.id==='aiko')return new Promise((resolve,reject)=>{
      firstStarted.resolve(request);request.signal.addEventListener('abort',()=>reject(request.signal.reason),{once:true});
    });
    secondStarted.resolve(request);return releaseSecond.promise;
  }}});
  const second=book.createCharacter({name:'Independent fixture role'});
  const secondConv=book.createConversation({channel:'onebot',kind:'direct',participantIds:[second.id],channelTarget:{platform:'qq',kind:'private',accountId:'fixture-account-2',targetId:'fixture-peer-2'}});
  const firstPending=book.ingestChannelEvent(input);
  const secondPending=book.ingestChannelEvent({...input,conversationId:secondConv.id,messageId:'fixture-in-2'});
  const [firstRequest,secondRequest]=await Promise.all([firstStarted.promise,secondStarted.promise]);
  book.revokeToolPermissions({characterId:'aiko'});
  assert.equal(firstRequest.signal.aborted,true);
  assert.equal(secondRequest.signal.aborted,false);
  releaseSecond.resolve({ok:true,messageId:'fixture-confirmed-second'});
  const [firstResult,secondResult]=await Promise.all([firstPending,secondPending]);
  assert.equal(seen.length,2);
  assert.equal(firstResult.runs[0].code,'RUN_PERMISSION_REVOKED');
  assert.equal(secondResult.runs[0].code,'MODEL_RETRY_EXHAUSTED');
  assert.equal(secondResult.runs[0].failureNotice.status,'completed');
  assert.equal(firstRequest.conversation.id,conv.id);
  assert.equal(secondRequest.conversation.id,secondConv.id);
  assert.notEqual(firstResult.runs[0].id,secondResult.runs[0].id);
});
