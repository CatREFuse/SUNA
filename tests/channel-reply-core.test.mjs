import {acceptGroupDecision} from './group-decision-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function eventually(check){for(let i=0;i<150;i++){if(check())return;await wait(5);}assert.fail('Timed out');}
async function fixture(t,{runtime,channels,...options}={}){const dataDir=await mkdtemp(path.join(tmpdir(),'channel-reply-'));const service=createBookService({dataDir,directInputTimers:{now:()=>Date.now()*200,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/200))},runtime:runtime??{run:async({tools})=>tools.no_reply({})},channels,...options});t.after(async()=>{await service.close();await rm(dataDir,{recursive:true,force:true});});service.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'qq',accountId:'test',userId:'100'}]});return {s:service,dataDir};}
const channel=(s,input={})=>s.createConversation({title:'渠道会话',channel:'onebot',channelTarget:{platform:'qq',accountId:'test',targetId:Math.random().toString()},participantIds:['aiko'],...input});
const ingest=(s,c,id,extra={})=>s.ingestChannelEvent({conversationId:c.id,messageId:id,text:id,sender:{id:'human',name:'访客'},...extra});

test('private reply gates are isolated; disabled arrivals never replay after enable; manual composer remains explicit',async t=>{
 const calls=[];const {s}=await fixture(t,{runtime:{run:async({conversation,tools})=>{calls.push(conversation.id);await tools.no_reply({});}}});const off=channel(s,{replyEnabled:false}),on=channel(s,{replyEnabled:true});
 assert.deepEqual((await ingest(s,off,'off')).runs,[]);await ingest(s,on,'on');assert.deepEqual(calls,[on.id]);s.updateConversation(off.id,{replyEnabled:true});assert.equal((await ingest(s,off,'off')).duplicate,true);assert.deepEqual(calls,[on.id]);await ingest(s,off,'fresh');assert.deepEqual(calls,[on.id,off.id]);s.updateConversation(off.id,{replyEnabled:false});await s.sendMessage({conversationId:off.id,text:'explicit local input'});assert.equal(calls.length,2);
});

test('legacy missing reply flag honors dispatch, preserving dispatch-disabled duplicate eligibility',async t=>{
 let calls=0;const {s}=await fixture(t,{runtime:{run:async({tools})=>{calls++;await tools.no_reply({});}}});const c=channel(s);assert.equal(c.replyEnabled,undefined);await ingest(s,c,'suppressed',{dispatch:false});await ingest(s,c,'suppressed',{dispatch:true});assert.equal(calls,0);await ingest(s,c,'allowed');assert.equal(calls,1);
});

test('group direct mentions and reply references bypass passive scheduler only, never reply gate',async t=>{
 const routes=[],sends=[];const {s}=await fixture(t,{workerClient:acceptGroupDecision(),runtime:{run:async({route,tools})=>{routes.push(route);if(routes.length===1)await tools.send_message({text:'答复'});else await tools.no_reply({});}},channels:{send:async({message})=>{sends.push(message.id);return {ok:true,messageId:'remote-role-message'};}}});s.setSettings({toneEnabled:false,channelGroupScheduler:{enabled:true,idleMs:10}});const c=channel(s,{kind:'group',replyEnabled:true,scheduler:{enabled:false}});
 await ingest(s,c,'ordinary');await wait(25);assert.deepEqual(routes,[]);await ingest(s,c,'mention',{mentionIds:['aiko']});assert.deepEqual(routes,['direct']);await ingest(s,c,'reply',{replyToMessageId:'remote-role-message'});assert.deepEqual(routes,['direct','direct']);s.updateConversation(c.id,{scheduler:{enabled:true}});await ingest(s,c,'ambient');await eventually(()=>routes.length===3);assert.equal(routes[2],'ambient');s.updateConversation(c.id,{replyEnabled:false});await ingest(s,c,'off-mention',{mentionIds:['aiko']});await wait(25);assert.equal(routes.length,3);assert.equal(sends.length,1);
});

test('global scheduler disables only ambient and no_reply stays silent',async t=>{
 const routes=[];const {s}=await fixture(t,{runtime:{run:async({route,tools})=>{routes.push(route);await tools.no_reply({reason:'无需回复'});}}});s.setSettings({channelGroupScheduler:{enabled:false,idleMs:10}});const c=channel(s,{kind:'group',replyEnabled:true,scheduler:{enabled:true}});await ingest(s,c,'ordinary');await ingest(s,c,'mention',{mentionIds:['aiko']});await wait(25);assert.deepEqual(routes,['direct']);assert.equal(s.snapshot().messages.filter(m=>m.role==='assistant').length,0);
});

test('reply and scheduler type validation and expectedVersion are atomic and persisted',async t=>{
 const {s,dataDir}=await fixture(t);const c=channel(s,{replyEnabled:false});for(const patch of [{replyEnabled:'true',title:'bad'},{scheduler:{enabled:1},replyEnabled:true},{scheduler:[]}])assert.throws(()=>s.updateConversation(c.id,patch),{code:'INVALID_REPLY_SETTINGS'});assert.throws(()=>s.createConversation({replyEnabled:true}),{code:'INVALID_REPLY_SETTINGS'});assert.throws(()=>channel(s,{replyEnabled:0}),{code:'INVALID_REPLY_SETTINGS'});
 const current=s.snapshot().conversations.find(v=>v.id===c.id);const updated=s.updateConversation(c.id,{replyEnabled:true,scheduler:{enabled:false},expectedVersion:current.version});assert.throws(()=>s.updateConversation(c.id,{replyEnabled:false,scheduler:{enabled:true},expectedVersion:current.version}),{code:'VERSION_CONFLICT'});assert.equal(s.snapshot().conversations.find(v=>v.id===c.id).replyEnabled,true);await s.close();const reopened=createBookService({dataDir});t.after(()=>reopened.close());const saved=reopened.snapshot().conversations.find(v=>v.id===c.id);assert.equal(saved.replyEnabled,true);assert.equal(saved.scheduler.enabled,false);assert.equal(saved.version,updated.version);
});

test('disabling reply cancels running and queued work and blocks late send_message',async t=>{
 let started=0;const sent=[];const {s}=await fixture(t,{runtime:{run:async({signal,tools})=>{started++;await new Promise(r=>signal.addEventListener('abort',r,{once:true}));await tools.send_message({text:'late'});}},channels:{send:async m=>{sent.push(m);return {ok:true};}}});const c=channel(s,{replyEnabled:true});const first=ingest(s,c,'one');await eventually(()=>started===1);const second=ingest(s,c,'two');s.updateConversation(c.id,{replyEnabled:false});const results=await Promise.all([first,second]);assert.equal(started,1);assert.deepEqual(results.map(result=>result.runs.map(run=>[run.status,run.code])),[[['failed','RUN_POLICY_CHANGED']],[]]);assert.equal(sent.length,0);assert.equal(s.snapshot().messages.length,2);
});

test('disabling ambient cancels pending and running ambient without cancelling queued direct',async t=>{
 const started=[];const {s}=await fixture(t,{workerClient:acceptGroupDecision(),runtime:{run:async({route,signal,tools})=>{started.push(route);if(route==='ambient'){await new Promise(r=>signal.addEventListener('abort',r,{once:true}));await tools.send_message({text:'late ambient'});}else await tools.no_reply({});}}});s.setSettings({channelGroupScheduler:{enabled:true,idleMs:10}});const c=channel(s,{kind:'group',replyEnabled:true,scheduler:{enabled:true}});await ingest(s,c,'ambient');await eventually(()=>started.length===1);const direct=ingest(s,c,'direct',{mentionIds:['aiko']});s.updateConversation(c.id,{scheduler:{enabled:false}});await direct;assert.deepEqual(started,['ambient','direct']);assert.equal(s.snapshot().messages.filter(m=>m.role==='assistant').length,0);s.updateConversation(c.id,{scheduler:{enabled:true,idleMs:1000}});await ingest(s,c,'pending');assert.equal(s.snapshot().pending.length,1);s.updateConversation(c.id,{scheduler:{enabled:false}});assert.equal(s.snapshot().pending.length,0);
});

test('closing ambient keeps active direct send alive',async t=>{
 let directStarted=false,release;const blocked=new Promise(r=>release=r);const sends=[];const {s}=await fixture(t,{runtime:{run:async({tools})=>{directStarted=true;await blocked;await tools.send_message({text:'direct survives'});}},channels:{send:async({message})=>{sends.push(message.text);return {ok:true};}}});s.setSettings({toneEnabled:false});const c=channel(s,{kind:'group',replyEnabled:true});const direct=ingest(s,c,'mention',{mentionIds:['aiko']});await eventually(()=>directStarted);s.updateConversation(c.id,{scheduler:{enabled:false}});release();await direct;assert.deepEqual(sends,['direct survives']);
});

test('reply disabled during accepted outbox tone prevents transport',async t=>{
 let toneStarted=false;const sends=[];const {s}=await fixture(t,{runtime:{run:async({tools})=>tools.send_message({text:'pending tone'})},workerClient:{request:async({signal})=>{toneStarted=true;await new Promise(r=>signal.addEventListener('abort',r,{once:true}));return {result:'<dialog>late</dialog>'};}},channels:{send:async m=>{sends.push(m);return {ok:true};}}});const c=channel(s,{replyEnabled:true});const incoming=ingest(s,c,'tone');await eventually(()=>toneStarted);s.updateConversation(c.id,{replyEnabled:false});await incoming;assert.equal(sends.length,0);assert.equal(s.snapshot().messages.filter(m=>m.role==='assistant').length,0);
});

test('ordinary arrivals while proactive reply is off never replay when enabled',async t=>{let calls=0;const {s}=await fixture(t,{workerClient:acceptGroupDecision(),runtime:{run:async({tools})=>{calls++;await tools.no_reply({});}}});s.setSettings({channelGroupScheduler:{enabled:true,idleMs:10}});const c=channel(s,{kind:'group',replyEnabled:true,scheduler:{enabled:false}});await ingest(s,c,'old');s.updateConversation(c.id,{scheduler:{enabled:true}});await ingest(s,c,'old');await wait(25);assert.equal(calls,0);await ingest(s,c,'new');await eventually(()=>calls===1);});

test('desktop scheduler retains its prior broad cancellation contract',async t=>{let started=false;const {s}=await fixture(t,{runtime:{run:async({signal,tools})=>{started=true;await new Promise(r=>signal.addEventListener('abort',r,{once:true}));await tools.send_message({text:'late'});}}});const c=s.createConversation({kind:'group'});const sending=s.sendMessage({conversationId:c.id,text:'manual desktop',mentionIds:['aiko']});await eventually(()=>started);s.updateConversation(c.id,{scheduler:{enabled:false}});const result=await sending;assert.equal(result.runs[0].status,'failed');assert.equal(result.runs[0].code,'RUN_POLICY_CHANGED');});

test('shared group source dedupe preserves later-added role consumption without replaying gated arrivals',async t=>{
 const calls=[];const {s}=await fixture(t,{workerClient:acceptGroupDecision(),runtime:{run:async({character,tools})=>{calls.push(character.id);await tools.no_reply({});}}});s.setSettings({channelGroupScheduler:{enabled:true,idleMs:10}});const b=s.createCharacter({name:'第二角色'}),c=channel(s,{kind:'group',replyEnabled:true,scheduler:{enabled:true}});
 await ingest(s,c,'shared-source');await eventually(()=>calls.length===1);s.addParticipants(c.id,[b.id]);await ingest(s,c,'shared-source');await eventually(()=>calls.includes(b.id));await ingest(s,c,'shared-source');await wait(25);assert.deepEqual(calls.sort(),['aiko',b.id].sort());assert.equal(s.snapshot().messages.filter(m=>m.conversationId===c.id).length,1);
 s.updateConversation(c.id,{replyEnabled:false});await ingest(s,c,'off-source');s.updateConversation(c.id,{replyEnabled:true});await ingest(s,c,'off-source');await wait(25);assert.equal(calls.length,2);
 s.updateConversation(c.id,{scheduler:{enabled:false}});await ingest(s,c,'ambient-off-source');const third=s.createCharacter({name:'第三角色'});s.addParticipants(c.id,[third.id]);s.updateConversation(c.id,{scheduler:{enabled:true}});await ingest(s,c,'ambient-off-source');await wait(25);assert.equal(calls.length,2);
});


test('later-role direct eligibility never revives off arrivals or changes original members eligibility',async t=>{
 const calls=[];const {s}=await fixture(t,{runtime:{run:async({character,tools})=>{calls.push(character.id);await tools.no_reply({});}}});const b=s.createCharacter({name:'B'}),c=channel(s,{kind:'group',replyEnabled:false,scheduler:{enabled:false}});
 await ingest(s,c,'reply-off',{mentionIds:[b.id]});s.addParticipants(c.id,[b.id]);s.updateConversation(c.id,{replyEnabled:true});await ingest(s,c,'reply-off',{mentionIds:[b.id]});assert.deepEqual(calls,[]);
 const third=s.createCharacter({name:'C'});await ingest(s,c,'transport-off',{dispatch:false,mentionIds:[third.id]});s.addParticipants(c.id,[third.id]);await ingest(s,c,'transport-off',{mentionIds:[third.id]});assert.deepEqual(calls,[]);
 await ingest(s,c,'existing-no-mention');s.updateConversation(c.id,{scheduler:{enabled:true}});await ingest(s,c,'existing-no-mention',{mentionIds:[b.id]});await wait(25);assert.deepEqual(calls,[]);
});

test('reply closure preserves explicit manual channel sends without Agent dispatch',async t=>{
 let started=0,release;const blocked=new Promise(r=>release=r),sent=[];const {s}=await fixture(t,{runtime:{run:async()=>assert.fail('manual channel must not call Agent')},channels:{send:async({message})=>{started++;if(started===1)await blocked;sent.push(message.text);return {ok:true};}}});
 const c=channel(s,{replyEnabled:true});const first=s.sendMessage({conversationId:c.id,text:'manual one'});await eventually(()=>started===1);const second=s.sendMessage({conversationId:c.id,text:'manual two'});s.updateConversation(c.id,{replyEnabled:false});release();
 const results=await Promise.all([first,second]);assert(results.every(r=>r.status==='completed'&&r.runs.length===0));assert.equal(started,2);assert.deepEqual(sent.sort(),['manual one','manual two']);
});

test('manual channel composer skips Tone while automatic reply remains separately gated',async t=>{
 let toneCalls=0;const sent=[],routes=[];const {s}=await fixture(t,{runtime:{run:async({tools,messages})=>{routes.push(messages.at(-1).text);await tools.no_reply({});}},workerClient:{request:async()=>{toneCalls++;throw new Error('unexpected Tone');}},channels:{send:async({message})=>{sent.push(message.text);return {ok:true};}}});
 const c=channel(s,{replyEnabled:false});const manualResult=await s.sendMessage({conversationId:c.id,text:'manual'}),autoResult=await ingest(s,c,'automatic-off');
 assert.equal(manualResult.status,'completed');assert.deepEqual(manualResult.runs,[]);assert.deepEqual(autoResult.runs,[]);assert.equal(toneCalls,0);assert.equal(routes.length,0);assert.deepEqual(sent,['manual']);
});

test('automatic role admission hook isolates shared-group accounts and rechecks late sends',async t=>{
 const calls=[],sent=[];let allowA=true,started=false,release;const blocked=new Promise(r=>release=r);const {s}=await fixture(t,{channels:{canReply:({character,automatic})=>{assert.equal(automatic,true);return character.id==='aiko'&&allowA;},send:async({character})=>{sent.push(character.id);return {ok:true};}},runtime:{run:async({character,tools})=>{calls.push(character.id);started=true;await blocked;await tools.send_message({text:'must not send after disconnect'});}}});s.setSettings({toneEnabled:false});const b=s.createCharacter({name:'Denied B'}),c=channel(s,{kind:'group',replyEnabled:true,participantIds:['aiko',b.id]});const incoming=ingest(s,c,'both',{mentionIds:['aiko',b.id]});await eventually(()=>started);assert.deepEqual(calls,['aiko']);allowA=false;release();await incoming;assert.deepEqual(sent,[]);
});
