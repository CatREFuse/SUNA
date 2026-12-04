import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
const directInputTimers={now:()=>Date.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))};
async function fixture(t,overrides={}){const directory=await fs.mkdtemp(path.join(os.tmpdir(),'suna-ttuf-core-')),runs=[],sends=[];const runtime={run:async request=>{runs.push(request);await request.tools.no_reply({});return {}},...overrides};const book=createBookService({directInputTimers,dataDir:directory,runtime,channels:{send:async request=>{sends.push(request);return {ok:true,messageId:'verified-fixture-receipt'}}}});book.setSettings({background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false}});t.after(async()=>{await book.close();await fs.rm(directory,{recursive:true,force:true})});return {book,runs,sends,directory};}
const input={pluginId:'suna-ttuf-test',characterId:'aiko',conversationId:'welcome',content:'TTUF test',deliveryId:'one',mode:'queue'};
async function eventually(check){for(let i=0;i<100;i++){if(check())return;await new Promise(resolve=>setTimeout(resolve,10));}assert.fail('did not settle');}
test('queue uses independent system trigger, real pair context, no owner authority and deduplicates',async t=>{
 const {book,runs}=await fixture(t);assert.equal((await book.sendPluginTTM(input)).appliedMode,'queue');await eventually(()=>runs.length===1);
 assert.equal(runs[0].authority.isOwner,false);assert.equal(runs[0].authority.sender.type,'system');assert.equal(runs[0].inputSource.kind,'suna-ttuf');assert.equal(runs[0].inputSource.pluginId,input.pluginId);
 assert.equal((await book.sendPluginTTM(input)).duplicate,true);assert.equal(runs.length,1);
 await assert.rejects(book.sendPluginTTM({...input,content:'different'}),error=>error.code==='IDEMPOTENCY_CONFLICT');
 const second=book.createCharacter({name:'other'});await assert.rejects(book.sendPluginTTM({...input,characterId:second.id,deliveryId:'two'}),error=>error.code==='TARGET_DENIED');
});
function heldRuntime(t){let request,release;const held=new Promise(resolve=>release=resolve);t.after(()=>release());return {get request(){return request;},release,run:async input=>{request=input;input.onEvent({type:'input-admitted',contextId:input.contextId,messageId:'sdk',sessionId:'session',inputDigest:createHash('sha256').update(input.inputPrompt).digest('hex')});await held;await input.tools.no_reply({});return {};}};}
test('private plugin steer observes the common debounce and preserves native TTUF provenance',async t=>{
 const held=heldRuntime(t),calls=[];const {book}=await fixture(t,{run:held.run,deliverTTM:async value=>{calls.push(value);held.request.onEvent({type:'ttm-admitted',deliveryId:value.deliveryId,source:value.source});return {accepted:true,runId:'native-run'};}});
 await book.sendMessage({conversationId:'welcome',text:'active',strategy:'steer'});await eventually(()=>!!held.request);
 const queued=await book.sendPluginTTM({...input,mode:'steer'});assert.equal(queued.appliedMode,'queue');assert.equal(calls.length,0);await eventually(()=>calls.length===1);
 assert.equal(calls[0].source.pluginId,input.pluginId);assert.equal((await book.sendPluginTTM({...input,mode:'steer'})).appliedMode,'steer');assert.equal((await book.sendPluginTTM({...input,mode:'steer'})).outcome,'admitted');
});
test('uncertain private plugin steer remains unknown and cannot replay',async t=>{
 const held=heldRuntime(t);let count=0;const {book}=await fixture(t,{run:held.run,deliverTTM:async()=>{count++;throw Error('lost acknowledgement');}});
 await book.sendMessage({conversationId:'welcome',text:'active',strategy:'steer'});await eventually(()=>!!held.request);await book.sendPluginTTM({...input,mode:'steer'});
 await eventually(()=>count===1);await new Promise(r=>setTimeout(r,10));assert.equal((await book.sendPluginTTM({...input,mode:'steer'})).status,'unknown');assert.equal(count,1);
});
test('direct channel sends skip model/tone, use exact account, retain plugin provenance and platform receipt',async t=>{
 const {book,runs,sends}=await fixture(t);const conversation=book.createConversation({title:'test',channel:'onebot',participantIds:['aiko'],channelTarget:{platform:'qq',accountId:'bound',kind:'private',externalTargetId:'fixture-user'}});
 const request={...input,conversationId:conversation.id};delete request.mode;
 const result=await book.sendPluginChannel(request);assert.equal(result.status,'completed');assert.equal(result.messages[0].externalId,'verified-fixture-receipt');assert.equal(sends[0].strictAccount,true);assert.equal(sends[0].message.text,input.content);assert.equal(sends[0].message.source.pluginId,input.pluginId);assert.equal(runs.length,0);
 assert.equal((await book.sendPluginChannel(request)).duplicate,true);assert.equal(sends.length,1);
 await assert.rejects(book.sendPluginChannel({...request,conversationId:'welcome',deliveryId:'desktop'}),error=>error.code==='CHANNEL_ROUTE_UNAVAILABLE');
});
test('cancelled plugin cannot enqueue messages',async t=>{const {book,sends}=await fixture(t);const controller=new AbortController();controller.abort();await assert.rejects(book.sendPluginTTM({...input,signal:controller.signal}),error=>error.code==='PLUGIN_STOPPED');assert.equal(sends.length,0);});
test('outbox and plugin deduplication reservation roll back together if persistence fails',async t=>{
 const {book,sends,directory}=await fixture(t),db=new DatabaseSync(path.join(directory,'book.sqlite'));t.after(()=>db.close());
 const conv=book.createConversation({title:'atomic',channel:'onebot',participantIds:['aiko'],channelTarget:{platform:'qq',accountId:'bound',kind:'private',externalTargetId:'fixture-user'}});
 db.exec("CREATE TRIGGER fail_plugin_reservation BEFORE INSERT ON entities WHEN NEW.kind='plugin-delivery' BEGIN SELECT RAISE(ABORT,'injected storage failure'); END");
 await assert.rejects(book.sendPluginChannel({...input,conversationId:conv.id}),/injected storage failure/);assert.equal(book.snapshot().messageTasks.length,0);assert.equal(sends.length,0);
 db.exec('DROP TRIGGER fail_plugin_reservation');assert.equal((await book.sendPluginChannel({...input,conversationId:conv.id})).status,'completed');assert.equal(sends.length,1);
});
test('runtime admission and cancellation update persisted steer receipt without replay',async t=>{
 let activeRequest,release,accepts=0;const gate=new Promise(resolve=>release=resolve);
 const {book}=await fixture(t,{run:async request=>{activeRequest=request;request.onEvent({type:'input-admitted',contextId:request.contextId,messageId:'sdk',sessionId:'session',inputDigest:createHash('sha256').update(request.inputPrompt).digest('hex')});await gate;await request.tools.no_reply({});return {}},deliverTTM:async request=>{accepts++;activeRequest.onEvent({type:'ttm-admitted',deliveryId:request.deliveryId,source:{pluginId:request.source.pluginId}});return {accepted:true,runId:'dsh-run'}}});
 const owner=book.sendMessage({conversationId:'welcome',text:'active'});await eventually(()=>!!activeRequest);
 await book.sendPluginTTM({...input,mode:'steer'});await eventually(()=>accepts===1);assert.equal((await book.sendPluginTTM({...input,mode:'steer'})).outcome,'admitted');
 activeRequest.onEvent({type:'ttm-unconsumed',deliveryId:input.deliveryId,source:{pluginId:input.pluginId}});
 const duplicate=await book.sendPluginTTM({...input,mode:'steer'});assert.equal(duplicate.status,'cancelled');assert.equal(duplicate.outcome,'unconsumed');assert.equal(accepts,1);release();await owner;
});
