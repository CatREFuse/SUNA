import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';import os from 'node:os';import path from 'node:path';import {createHash} from 'node:crypto';
import {createBookService} from '../src/core/book-service.mjs';
const later=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const timers={now:()=>Date.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))};
async function until(fn){for(let i=0;i<500;i++){if(fn())return;await new Promise(r=>setTimeout(r,5));}assert.fail('not settled');}
async function setup(t){const dir=await mkdtemp(path.join(os.tmpdir(),'suna-pet-em-')),runs=[],calls=[];
 const runtime={run:async request=>{const hold=later();const run={request,hold};runs.push(run);request.signal.addEventListener('abort',hold.resolve,{once:true});request.onEvent({type:'input-admitted',contextId:request.contextId,messageId:'sdk-'+request.runId,sessionId:'fixture',inputDigest:createHash('sha256').update(request.inputPrompt).digest('hex')});await hold.promise;await request.tools.no_reply({});return {};},deliverUserInput:async request=>{calls.push(request);runs.find(r=>r.request.runId===request.coreRunId).request.onEvent({type:'user-input-admitted',contextId:request.contextId,deliveryId:request.deliveryId});return {accepted:true};}};
 const book=createBookService({dataDir:dir,runtime,directInputTimers:timers});book.setSettings({developerMode:true,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false}});
 t.after(async()=>{for(const run of runs)run.hold.resolve();await book.close();await rm(dir,{recursive:true,force:true});});return {book,runs,calls};
}
test('pet events use the existing main private chat, retain fixed EM identity and deduplicate touches',async t=>{
 const f=await setup(t),before=f.book.snapshot().conversations.length;
 const receipt=f.book.dispatchPetEvent('aiko',{action:'touch_head',requestId:'touch-once'});assert.equal(receipt.status,'accepted');assert.equal(receipt.conversationId,'welcome');
 assert.equal(f.book.dispatchPetEvent('aiko',{action:'touch_head',requestId:'touch-once'}).duplicate,true);
 assert.throws(()=>f.book.dispatchPetEvent('aiko',{action:'touch_body',requestId:'touch-once'}),{code:'IDEMPOTENCY_CONFLICT'});
 assert.throws(()=>f.book.dispatchPetEvent('aiko',{action:'touch_head',requestId:'spoof',content:'arbitrary'}),{code:'INVALID_ARGUMENT'});
 await until(()=>f.runs.length===1);const req=f.runs[0].request;assert.equal(req.conversation.id,'welcome');assert.match(req.inputPrompt,/<event-message[ >]/);assert.match(req.inputPrompt,/用户摸了你的头/);assert.equal(req.conversation.kind,'direct');
 assert.equal(f.book.snapshot().directInputs[0].status,'admitted');assert.equal(f.book.snapshot().conversations.length,before);
});
test('touch EM and human text in the same quiet window produce one run with ordered, separately labelled sources',async t=>{
 const f=await setup(t);f.book.dispatchPetEvent('aiko',{action:'touch_hand',requestId:'hand'});
 await f.book.sendMessage({conversationId:'welcome',requestId:'human-after',text:'真实后续问题',strategy:'steer'});
 await until(()=>f.runs.length===1);const req=f.runs[0].request;await req.prepareInput({limits:{text:{maxInputTokens:100000}},measure:()=>1});assert.match(req.inputPrompt,/用户牵了你的手/);assert.match(req.inputPrompt,/真实后续问题/);assert.match(req.inputPrompt,/desktop-pet/);assert.match(req.inputPrompt,/event-message/);assert.equal(f.calls.length,0);
 assert.ok(req.inputPrompt.indexOf('用户牵了你的手')<req.inputPrompt.indexOf('真实后续问题'));assert.equal(f.book.getSendReceipt({conversationId:'welcome',requestId:'human-after'}).directInput.status,'admitted');
 f.runs[0].hold.resolve();await until(()=>f.book.snapshot().activity.length===0);assert.equal(f.runs.length,1);
});
test('new input invalidates an old unsent send immediately, then admits one fresh response generation',async t=>{
 const f=await setup(t);await f.book.sendMessage({conversationId:'welcome',requestId:'first',text:'first',strategy:'steer'});await until(()=>f.runs.length===1);
 await f.book.sendMessage({conversationId:'welcome',requestId:'next',text:'next',strategy:'steer'});
 const old=await f.runs[0].request.tools.send_message({text:'stale draft'});assert.equal(old.status,'superseded');assert.equal(f.book.snapshot().messageTasks.length,0);
 await until(()=>f.calls.length===1);const fresh=await f.runs[0].request.tools.send_message({text:'fresh answer'});assert.notEqual(fresh.status,'superseded');await until(()=>f.book.snapshot().messages.some(m=>m.text==='fresh answer'));
 assert.equal(f.book.snapshot().messages.some(m=>m.text==='stale draft'),false);
});

test('a tone result from a superseded round cannot publish a late old bubble',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'suna-steer-tone-')),tone=later(),entered=later(),holds=[],requests=[];
 const runtime={run:async request=>{requests.push(request);const hold=later();holds.push(hold);request.signal.addEventListener('abort',hold.resolve,{once:true});request.onEvent({type:'input-admitted',contextId:request.contextId,messageId:'sdk-'+request.runId,sessionId:'fixture',inputDigest:createHash('sha256').update(request.inputPrompt).digest('hex')});if(requests.length===1)await request.tools.send_message({text:'old tone draft'});await hold.promise;await request.tools.no_reply({});return {};},deliverUserInput:async request=>{requests[0].onEvent({type:'user-input-admitted',contextId:request.contextId,deliveryId:request.deliveryId});return {accepted:true};}};
 const book=createBookService({dataDir:dir,runtime,directInputTimers:timers,workerClient:{request:async args=>{if(args.name==='tone'){entered.resolve();await tone.promise;return {text:'<dialog>old tone draft</dialog>'};}return {result:{}};}}});book.setSettings({developerMode:true,background:{enabled:false,diaryEnabled:false}});
 t.after(async()=>{tone.resolve();for(const hold of holds)hold.resolve();await book.close();await rm(dir,{recursive:true,force:true});});
 await book.sendMessage({conversationId:'welcome',text:'first',requestId:'first',strategy:'steer'});await entered.promise;
 await book.sendMessage({conversationId:'welcome',text:'new input',requestId:'new',strategy:'steer'});tone.resolve();
 await until(()=>book.snapshot().messageTasks.some(task=>task.error_code==='REPLY_SUPERSEDED'));assert.equal(book.snapshot().messages.some(m=>m.text==='old tone draft'),false);
});

for(const uncertain of [false,true])test(`Channel steer preserves the ${uncertain?'unknown':'confirmed'} in-flight first bubble and never sends the unsent second bubble`,async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'suna-steer-receipt-')),wire=later(),started=later(),hold=later(),requests=[],sent=[];
 const runtime={run:async request=>{requests.push(request);request.signal.addEventListener('abort',hold.resolve,{once:true});request.onEvent({type:'input-admitted',contextId:request.contextId,messageId:'sdk',sessionId:'fixture',inputDigest:createHash('sha256').update(request.inputPrompt).digest('hex')});if(requests.length===1)await request.tools.send_message({content:'<dialog>first in flight</dialog><dialog>second unsent</dialog>'});else await request.tools.send_message({text:'fresh next answer'});await hold.promise;return {};},deliverUserInput:async request=>{requests[0].onEvent({type:'user-input-admitted',contextId:request.contextId,deliveryId:request.deliveryId});return {accepted:true};}};
 const book=createBookService({dataDir:dir,runtime,directInputTimers:timers,channels:{permissionStatus:()=>({ready:true}),isAdministrator:()=>true,send:async request=>{sent.push(request.message);started.resolve();await wire.promise;return uncertain?{status:'unknown',deliveryUncertain:true}:{ok:true,messageId:'platform-proof'};}}});book.setSettings({toneEnabled:false,developerMode:true,background:{enabled:false,diaryEnabled:false}});
 const conv=book.createConversation({kind:'direct',channel:'onebot',participantIds:['aiko'],channelTarget:{accountId:'fixture',platform:'qq',kind:'private',targetId:'private:peer'}});
 t.after(async()=>{wire.resolve();hold.resolve();await book.close();await rm(dir,{recursive:true,force:true});});
 const first=book.ingestChannelEvent({conversationId:conv.id,messageId:'first',text:'question',sender:{id:'peer'}});await started.promise;
 const second=book.ingestChannelEvent({conversationId:conv.id,messageId:'second',text:'new input',sender:{id:'peer'}});wire.resolve();
 await until(()=>book.snapshot().messageTasks.some(task=>task.status===(uncertain?'unknown':'cancelled')));assert.equal(sent.length,1,JSON.stringify({sent:sent.map(m=>m.text),errors:book.getLogs({level:"error"}).map(r=>r.payload)}));assert.equal(book.snapshot().messages.some(m=>m.text==='second unsent'),false);
 const persisted=book.snapshot().messages.find(m=>m.id===sent[0].id);assert.equal(persisted.status,uncertain?'unknown':'delivered');hold.resolve();await Promise.all([first,second]);assert.deepEqual(sent.map(m=>m.text),['first in flight','fresh next answer']);
});

test('cancelling a queued pet event before the silence deadline never starts its role run',async t=>{
 const f=await setup(t);f.book.dispatchPetEvent('aiko',{action:'touch_body',requestId:'cancel-pet'});f.book.cancelConversation('welcome');await new Promise(r=>setTimeout(r,65));assert.equal(f.runs.length,0);assert.equal(f.book.snapshot().directInputs[0].status,'cancelled');
});


test('a queued internal event extends silence without superseding a multi-bubble human reply',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'suna-queue-not-steer-')),wire=later(),started=later(),hold=later(),calls=[],sent=[];
 const book=createBookService({dataDir:dir,directInputTimers:timers,channels:{permissionStatus:()=>({ready:true}),isAdministrator:()=>true,send:async request=>{sent.push(request.message.text);if(sent.length===1){started.resolve();await wire.promise;}return {ok:true,messageId:'receipt-'+sent.length};}},runtime:{run:async request=>{
  calls.push(request);request.signal.addEventListener('abort',hold.resolve,{once:true});request.onEvent({type:'input-admitted',contextId:request.contextId,messageId:'sdk-'+request.runId,sessionId:'fixture',inputDigest:createHash('sha256').update(request.inputPrompt).digest('hex')});
  if(calls.length===1){await request.tools.send_message({content:'<dialog>first human reply</dialog><dialog>second human reply</dialog>'});await hold.promise;}else await request.tools.no_reply({});return {};
 }}});book.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false}});const conv=book.createConversation({kind:'direct',channel:'onebot',participantIds:['aiko'],channelTarget:{accountId:'fixture',platform:'qq',kind:'private',targetId:'peer'}});
 t.after(async()=>{wire.resolve();hold.resolve();await book.close();await rm(dir,{recursive:true,force:true});});
 const input=book.ingestChannelEvent({conversationId:conv.id,messageId:'input',text:'human question',sender:{id:'peer'}});await started.promise;
 book.dispatchEventMessage({characterId:'aiko',conversationId:conv.id,taskId:'background-queue',content:'queued maintenance notice',source:{type:'maintenance',mode:'queue'}});wire.resolve();
 await until(()=>sent.length===2);assert.deepEqual(sent,['first human reply','second human reply']);assert.equal(calls.length,1);hold.resolve();await input;await until(()=>calls.length===2);assert.match(calls[1].inputPrompt,/queued maintenance notice/);assert.deepEqual(sent,['first human reply','second human reply']);
});

test('human text followed by two touch events also stays one prepared input in source order',async t=>{
 const f=await setup(t);await f.book.sendMessage({conversationId:'welcome',text:'human before touch',requestId:'before-touch',strategy:'steer'});f.book.dispatchPetEvent('aiko',{action:'touch_head',requestId:'head-after'});f.book.dispatchPetEvent('aiko',{action:'touch_body',requestId:'body-after'});
 await until(()=>f.runs.length===1);const prepared=await f.runs[0].request.prepareInput({limits:{text:{maxInputTokens:100000}},measure:()=>1});
 const input=prepared.inputPrompt;assert.ok(input.indexOf('human before touch')<input.indexOf('用户摸了你的头'));assert.ok(input.indexOf('用户摸了你的头')<input.indexOf('用户触碰了你的身体'));assert.equal((input.match(/用户摸了你的头/g)??[]).length,1);assert.equal((input.match(/用户触碰了你的身体/g)??[]).length,1);assert.equal(f.book.snapshot().directInputs.filter(item=>item.status==='admitted').length,3);
 f.runs[0].hold.resolve();await until(()=>f.book.snapshot().activity.length===0);assert.equal(f.runs.length,1);
});
