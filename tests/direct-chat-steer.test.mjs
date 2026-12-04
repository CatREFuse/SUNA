import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createBookService} from '../src/core/book-service.mjs';
// Speed up simulated admission; wall-clock debounce boundaries have a separate fake-clock test.
const fastTimers={now:()=>Date.now()*100,setTimeout:(fn,delay)=>setTimeout(fn,Math.ceil(delay/100))};
const later=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve}};
async function until(check){for(let i=0;i<150;i++){if(check())return;await new Promise(r=>setTimeout(r,5))}assert.fail('condition did not settle')}
async function fixture(t,{ready=true,delivery,folder,maxConcurrentRuns=16}={}){
 const directory=folder??await fs.mkdtemp(path.join(os.tmpdir(),'suna-direct-steer-')),runs=[],calls=[];
 const runtime={run:async request=>{const hold=later(),run={request,hold,admit(){request.onEvent({type:'input-admitted',contextId:request.contextId,messageId:'sdk-'+request.runId,sessionId:'session',inputDigest:createHash('sha256').update(request.inputPrompt).digest('hex')})}};runs.push(run);request.signal.addEventListener('abort',hold.resolve,{once:true});if(ready)run.admit();await hold.promise;await request.tools.no_reply({});return {sessionId:'session'}},deliverUserInput:async input=>{calls.push(input);if(delivery)return delivery(input,runs);const run=runs.find(r=>r.request.runId===input.coreRunId);run.request.onEvent({type:'user-input-admitted',deliveryId:input.deliveryId,contextId:input.contextId});return {accepted:true,runId:'native-'+input.coreRunId}}};
 const book=createBookService({dataDir:directory,runtime,directInputTimers:fastTimers,maxConcurrentRuns,failureNoticeTimeoutMs:100});book.setSettings({background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false}});
 t.after(async()=>{for(const run of runs)run.hold.resolve();await book.close();if(!folder)await fs.rm(directory,{recursive:true,force:true})});
 return {book,runs,calls,directory,send:(requestId,text,patch={})=>book.sendMessage({conversationId:'welcome',requestId,text,strategy:'steer',...patch})};
}
test('idle main private send returns a durable queue receipt before the role ends; supplements steer the same owner run once',async t=>{
 const f=await fixture(t),first=await f.send('initial','first');assert.equal(first.acceptance,'persisted');assert.ok(first.directInput);await until(()=>f.runs.length===1&&f.book.snapshot().directInputs[0].status==='admitted');
 assert.equal(f.runs[0].request.authority.isOwner,true);
 const second=await f.send('supplement','and this');await until(()=>f.calls.length===1);assert.equal(f.runs.length,1);assert.equal(f.calls[0].coreRunId,f.runs[0].request.runId);assert.match(f.calls[0].content,/\[主用户\]/);assert.match(f.calls[0].content,/and this/);assert.equal(f.calls[0].source,undefined);
 const receipt=f.book.getSendReceipt({conversationId:'welcome',requestId:'supplement'});assert.equal(receipt.directInput.status,'admitted');assert.equal(receipt.directInput.appliedMode,'steer');assert.equal((await f.send('supplement','and this')).duplicate,true);assert.equal(f.calls.length,1);
 await assert.rejects(f.send('supplement','different'),{code:'IDEMPOTENCY_CONFLICT'});assert.equal(f.calls.length,1);assert.equal(second.messageIds.length,1);
});
test('preparing run holds ordered additions until real input admission, and empty queue does not create extra runs',async t=>{
 const f=await fixture(t,{ready:false});await f.send('a','first');await until(()=>f.runs.length===1);await f.send('b','second');await f.send('c','third');await new Promise(r=>setTimeout(r,10));assert.equal(f.calls.length,0);assert.equal(f.runs.length,1);
 assert.ok(f.book.snapshot().messages.filter(m=>['a','b','c'].includes(m.requestId)).every(m=>!m.recipientReadAt));
 f.runs[0].admit();await until(()=>f.calls.length===1);
 for(const key of ['a','b','c'])assert.ok(f.book.getSendReceipt({conversationId:'welcome',requestId:key}).message.recipientReadAt);assert.match(f.calls[0].content,/second/);assert.match(f.calls[0].content,/third/);f.runs[0].hold.resolve();await until(()=>f.book.snapshot().activity.length===0);assert.equal(f.runs.length,1);
});
test('lost acknowledgement is unknown and a repeated request never replays steer, even after run completion',async t=>{
 const f=await fixture(t,{delivery:async()=>{throw Error('lost acknowledgement')}});await f.send('a','first');await until(()=>f.runs.length===1);await f.send('b','supplement');await until(()=>f.book.getSendReceipt({conversationId:'welcome',requestId:'b'}).directInput.status==='unknown');
 await f.send('b','supplement');f.runs[0].hold.resolve();await until(()=>f.book.snapshot().activity.length===0);await f.send('b','supplement');assert.equal(f.calls.length,1);assert.equal(f.runs.length,1);
});
test('accepted but unconsumed addition is explicit, not automatically replayed',async t=>{
 const f=await fixture(t,{delivery:async()=>({accepted:true})});await f.send('a','first');await until(()=>f.runs.length===1);await f.send('b','supplement');await until(()=>f.book.getSendReceipt({conversationId:'welcome',requestId:'b'}).directInput.status==='accepted');f.runs[0].hold.resolve();await until(()=>f.book.snapshot().activity.length===0);assert.equal(f.book.getSendReceipt({conversationId:'welcome',requestId:'b'}).directInput.status,'unconsumed');assert.equal(f.runs.length,1);
});
test('a definite settling rejection starts a single next run after the old one finishes',async t=>{
 const f=await fixture(t,{delivery:async()=>({accepted:false,reason:'settling'})});await f.send('a','first');await until(()=>f.runs.length===1);await f.send('b','next');await until(()=>f.calls.length===1);assert.equal(f.runs.length,1);f.runs[0].hold.resolve();await until(()=>f.runs.length===2);assert.match(f.runs[1].request.inputPrompt,/next/);assert.equal(f.calls.length,1);
});
test('invalid attachments and group steer reject before persistence; a queued addition is cancelled without injection',async t=>{
 const f=await fixture(t,{ready:false});await f.send('a','first');await until(()=>f.runs.length===1);const before=f.book.snapshot().messages.length;
 await assert.rejects(f.send('file','with attachment',{attachmentIds:['pending-image']}));assert.equal(f.book.snapshot().messages.length,before);
 const group=f.book.createConversation({title:'fixture',kind:'group',participantIds:['aiko']});await assert.rejects(f.book.sendMessage({conversationId:group.id,requestId:'group',text:'no',strategy:'steer'}),{code:'DIRECT_STEER_SCOPE'});
 await f.send('b','cancel');f.book.cancelConversation('welcome');assert.equal(f.book.getSendReceipt({conversationId:'welcome',requestId:'b'}).directInput.status,'cancelled');assert.equal(f.calls.length,0);
});
test('real Book concurrency-slot cancellation immediately settles the unstarted direct input',async t=>{
 const f=await fixture(t,{maxConcurrentRuns:1});const group=f.book.createConversation({kind:'group',participantIds:['aiko']});const held=f.book.sendMessage({conversationId:group.id,text:'occupy',mentionIds:['aiko']});await until(()=>f.runs.length===1);
 await f.send('blocked','waiting for slot');await until(()=>f.book.getSendReceipt({conversationId:'welcome',requestId:'blocked'}).directInput.status==='sending');assert.equal(f.runs.length,1);f.book.cancelConversation('welcome');assert.equal(f.book.getSendReceipt({conversationId:'welcome',requestId:'blocked'}).directInput.status,'cancelled');assert.equal(f.book.snapshot().activity.length,1,'other conversation still owns its real slot');f.runs[0].hold.resolve();await held;await until(()=>f.book.snapshot().activity.length===0);assert.equal(f.runs.length,1,'cancelled input never enters runtime after the slot opens');
});
test('detached native cleanup wakes a quarantined direct queue and never asserts unconsumed from a Core grace timeout',async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'suna-direct-quarantine-')),native=later(),requests=[];
 const runtime={run:async request=>{requests.push(request);request.onEvent({type:'input-admitted',contextId:request.contextId,messageId:'sdk-'+request.runId,sessionId:'session',inputDigest:createHash('sha256').update(request.inputPrompt).digest('hex')});if(requests.length===1){await native.promise;return {}}await request.tools.no_reply({});return {}},deliverUserInput:async()=>({accepted:true})};
 const book=createBookService({dataDir:directory,runtime,directInputTimers:fastTimers,cancellationGraceMs:5,failureNoticeTimeoutMs:5});book.setSettings({background:{enabled:false,diaryEnabled:false}});t.after(async()=>{native.resolve();await book.close();await fs.rm(directory,{recursive:true,force:true})});const send=(requestId,text)=>book.sendMessage({conversationId:'welcome',requestId,text,strategy:'steer'});
 await send('a','first');await until(()=>requests.length===1);await send('b','uncertain native');await until(()=>book.getSendReceipt({conversationId:'welcome',requestId:'b'}).directInput.status==='accepted');book.cancelConversation('welcome');await until(()=>book.snapshot().activity.length===0);
 assert.equal(book.getSendReceipt({conversationId:'welcome',requestId:'b'}).directInput.status,'unknown');await send('c','after quarantine');await until(()=>book.getSendReceipt({conversationId:'welcome',requestId:'c'}).directInput.status==='queued');assert.equal(requests.length,1);
 native.resolve();await until(()=>requests.length===2);await until(()=>book.getSendReceipt({conversationId:'welcome',requestId:'c'}).directInput.status==='admitted');assert.equal(book.getSendReceipt({conversationId:'welcome',requestId:'b'}).directInput.status,'unknown');
});
test('supplements retain same-conversation quote context and reject another conversation reference',async t=>{
 const f=await fixture(t);const first=await f.send('first','quoted original');await until(()=>f.runs.length===1);await f.send('quote','supplement',{replyToMessageId:first.message.id});await until(()=>f.calls.length===1);const input=JSON.parse(f.calls[0].content.split('\n').slice(1).join('\n'));assert.equal(input.reply_to.message_id,first.message.id);assert.equal(input.reply_to.text,'quoted original');
 const other=f.book.createConversation({kind:'group',participantIds:['aiko']});const foreign=await f.book.sendMessage({conversationId:other.id,text:'foreign'});await assert.rejects(f.send('bad-quote','no',{replyToMessageId:foreign.message.id}));assert.equal(f.calls.length,1);
});
test('large active supplements persist and start together after the current run rather than failing steer',async t=>{
 const f=await fixture(t);await f.send('a','first');await until(()=>f.runs.length===1);
 const long=await f.send('large','界'.repeat(22000));await f.send('after','second input');
 assert.equal(long.acceptance,'persisted');await new Promise(r=>setTimeout(r,60));assert.equal(f.calls.length,0);
 f.runs[0].hold.resolve();await until(()=>f.runs.length===2);
 assert.match(f.runs[1].request.inputPrompt,/界{100}/);assert.match(f.runs[1].request.inputPrompt,/second input/);
});
test('ordinary local send records read only on a matched DSH admission and preserves it on reopen',async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'suna-read-admission-'));
 t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 const f=await fixture(t,{ready:false,folder:directory});
 const pending=f.book.sendMessage({conversationId:'welcome',requestId:'plain',text:'ordinary input'});
 await until(()=>f.runs.length===1);
 const {request}=f.runs[0],get=()=>f.book.getSendReceipt({conversationId:'welcome',requestId:'plain'}).message;
 request.onEvent({type:'input-admitted',contextId:request.contextId,inputDigest:'wrong',messageId:'bad',sessionId:'session'});
 assert.equal(get().recipientReadAt,undefined);
 f.runs[0].admit();const time=get().recipientReadAt;assert.ok(time);f.runs[0].hold.resolve();await pending;await f.book.close();
 const reopened=createBookService({dataDir:directory});try{assert.equal(reopened.getSendReceipt({conversationId:'welcome',requestId:'plain'}).message.recipientReadAt,time);}finally{await reopened.close();}
});
