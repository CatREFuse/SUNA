import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
import {GROUP_DECISION_DEFAULT_PROMPT} from '../src/core/group-scheduler.mjs';

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {resolve,promise};};
async function until(check){const end=Date.now()+3000;while(Date.now()<end){if(check())return;await wait(5);}assert.fail('condition not reached');}
async function fixture(t,{decide,run}={}){
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-channel-group-settings-')),decisions=[],calls=[];
  const runtime={run:async request=>{calls.push(request);return run?run(request):request.tools.no_reply({});}};
  const workerClient={request:async request=>{const input=JSON.parse(request.messages[1].content);decisions.push({request,input});const response=await (decide?decide(request,input,decisions.length):{result:{characterIds:input.candidates.map(candidate=>candidate.characterId)}});if(!input.decisionWindow)return response;return {result:{decisions:input.candidates.map(({characterId})=>({characterId,shouldReply:response.result.characterIds.includes(characterId),reason:'fixture',resolvedReferences:[],replySourceId:null}))}};}};
  const channels={send:async()=>({ok:true,messageId:'fake-message'})};
  let book=createBookService({dataDir,runtime,workerClient,channels});
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:true,idleMs:20,maxWaitMs:60}});
  let serial=0;
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  return {get book(){return book;},decisions,calls,dataDir,
    group:(patch={})=>book.createConversation({title:'渠道群设置测试',kind:'group',channel:'onebot',participantIds:['aiko'],replyEnabled:true,scheduler:{enabled:true,idleMs:20,followupBatches:0},channelTarget:{platform:'qq',accountId:'fake',kind:'group',targetId:`group-${++serial}`},...patch}),
    incoming:(conv,id,patch={})=>book.ingestChannelEvent({conversationId:conv.id,messageId:id,text:id,topLevelTextSegments:[id],sender:{id:'human',name:'访客'},...patch}),
    configure:patch=>book.setSettings({channelGroupScheduler:patch,expectedVersion:book.snapshot().settings.version}),
    runs:conv=>book.snapshot().runs.filter(run=>run.conversationId===conv.id),
    async reopen(){await book.close();book=createBookService({dataDir,runtime,workerClient,channels});},
    stored(){const db=new DatabaseSync(path.join(dataDir,'book.sqlite'));try{return JSON.parse(db.prepare("SELECT payload FROM entities WHERE kind='settings' AND id='app'").get().payload);}finally{db.close();}},
  };
}

test('snapshot exposes a complete read-only Channel effective DTO and does not persist defaults',async t=>{
  const f=await fixture(t),settings=f.book.snapshot().settings;
  assert.equal(settings.channelGroupScheduler,undefined);assert.equal(f.stored().channelGroupScheduler,undefined);assert.equal(f.stored().channelGroupSchedulerEffective,undefined);
  assert.deepEqual(Object.keys(settings.channelGroupSchedulerEffective).sort(),['characterMessages','cooldownMs','decisionPrompt','decisionRetryCount','decisionTimeoutMs','directDebounceMs','enabled','followupBatches','historyLimit','humanMessages','idleMs','maxAutoTurns','maxWaitMs','messageThreshold']);assert.equal(settings.channelGroupSchedulerEffective.idleMs,30000);assert.equal(settings.channelGroupSchedulerEffective.decisionPrompt,GROUP_DECISION_DEFAULT_PROMPT);
});

test('Channel settings save partially, survive reopening and null restores original inheritance',async t=>{
  const f=await fixture(t),legacy=structuredClone(f.book.snapshot().settings.groupScheduler);
  const saved=f.configure({decisionPrompt:'只参与技术讨论',idleMs:40,decisionTimeoutMs:90000,humanMessages:false});
  assert.equal(saved.channelGroupSchedulerEffective.decisionTimeoutMs,90000);assert.deepEqual(saved.groupScheduler,legacy);
  f.configure({characterMessages:false});assert.equal(f.book.snapshot().settings.channelGroupScheduler.decisionPrompt,'只参与技术讨论');
  await f.reopen();assert.equal(f.book.snapshot().settings.channelGroupSchedulerEffective.humanMessages,false);
  f.configure({idleMs:null,decisionPrompt:null});assert.equal(f.book.snapshot().settings.channelGroupSchedulerEffective.idleMs,30000);assert.equal(f.book.snapshot().settings.channelGroupSchedulerEffective.decisionPrompt,GROUP_DECISION_DEFAULT_PROMPT);
  f.configure(null);assert.deepEqual(f.book.snapshot().settings.channelGroupScheduler,{});assert.deepEqual(f.book.snapshot().settings.groupScheduler,legacy);
});

test('invalid Channel values and CAS conflicts leave the complete settings object unchanged',async t=>{
  const f=await fixture(t),before=f.book.snapshot().settings;
  for(const patch of [{enabled:'yes'},{decisionPrompt:' '},{unknown:true},{decisionTimeoutMs:120001}]){assert.throws(()=>f.configure(patch),{code:'INVALID_GROUP_SCHEDULER'});assert.deepEqual(f.book.snapshot().settings,before);}
  assert.throws(()=>f.configure({idleMs:9}),{code:'INVALID_CHANNEL_GROUP_TIMING'});assert.deepEqual(f.book.snapshot().settings,before);
  assert.throws(()=>f.book.setSettings({channelGroupScheduler:{humanMessages:false},expectedVersion:before.version-1}),{code:'VERSION_CONFLICT'});assert.deepEqual(f.book.snapshot().settings,before);
});

test('Channel timing inheritance and per-group overrides do not change desktop group policy',async t=>{
  const f=await fixture(t),channel=f.group({scheduler:{enabled:true}}),override=f.group({scheduler:{enabled:true,idleMs:30}}),desktop=f.book.createConversation({kind:'group',title:'旧应用群',participantIds:['aiko']});
  f.configure({idleMs:500,maxWaitMs:800,cooldownMs:40,maxAutoTurns:1,runTimeoutMs:3000});
  const views=f.book.snapshot().conversations;assert.equal(views.find(c=>c.id===channel.id).schedulerEffective.idleMs,500);assert.equal(views.find(c=>c.id===override.id).schedulerEffective.idleMs,30);assert.equal(views.find(c=>c.id===desktop.id).schedulerEffective.idleMs,20);
  await f.incoming(channel,'slow');await f.incoming(override,'fast');await until(()=>f.calls.length===1);assert.equal(f.calls[0].conversation.id,override.id);assert.equal(f.decisions.length,1);
  f.book.cancelConversation(channel.id);
});

test('ordinary human and role messages can be disabled without suppressing @, quote or wake words',async t=>{
  const f=await fixture(t,{run:async request=>request.tools.send_message({text:'公开角色回复'})}),c=f.group();f.configure({humanMessages:false,characterMessages:false});
  await f.incoming(c,'ordinary');await wait(45);assert.equal(f.decisions.length,0);assert.equal(f.calls.length,0);
  await f.incoming(c,'mention',{mentionIds:['aiko']});assert.equal(f.calls.length,1);const reply=f.book.snapshot().messages.find(message=>message.conversationId===c.id&&message.sender.type==='character');assert(reply);
  await f.incoming(c,'quote',{replyToMessageId:reply.id});assert.equal(f.calls.length,2);
  f.book.updateCharacter('aiko',{groupWakeWords:['wake']});await f.incoming(c,'wake');assert.equal(f.calls.length,3);assert.equal(f.decisions.length,0);
  f.configure({humanMessages:true,characterMessages:true});await f.incoming(c,'ordinary');assert.equal(f.decisions.length,0,'a suppressed source cannot be replayed after enabling');await f.incoming(c,'new-ordinary');await until(()=>f.decisions.length===1);
});

test('Channel automatic participation disabled still permits explicit @, quote and wake direct requests',async t=>{
  const f=await fixture(t,{run:async request=>request.tools.send_message({text:'受控直接回复'})}),c=f.group();f.configure({enabled:false});
  await f.incoming(c,'ordinary-disabled');await wait(40);assert.equal(f.decisions.length,0);assert.equal(f.calls.length,0);
  await f.incoming(c,'mention-disabled',{mentionIds:['aiko']});assert.equal(f.calls.length,1);assert.equal(f.calls[0].route,'direct');
  const reply=f.book.snapshot().messages.find(message=>message.conversationId===c.id&&message.sender.type==='character');assert(reply);
  await f.incoming(c,'quote-disabled',{replyToMessageId:reply.id});assert.equal(f.calls.length,2);assert.equal(f.calls[1].route,'direct');
  f.book.updateCharacter('aiko',{groupWakeWords:['wake-disabled']});await f.incoming(c,'wake-disabled');assert.equal(f.calls.length,3);assert.equal(f.calls[2].route,'direct');assert.equal(f.decisions.length,0);
});

test('editing Channel settings preserves an already running queued TTUF task and its controlled send',async t=>{
  const release=deferred();t.after(()=>release.resolve());
  const f=await fixture(t,{run:async request=>{await release.promise;return request.tools.send_message({text:'受控内部任务回复'});}}),c=f.group();
  const receipt=await f.book.sendPluginTTM({pluginId:'suna-isolated-settings-test',characterId:'aiko',conversationId:c.id,deliveryId:'settings-ttm-once',content:'受控内部任务',mode:'queue'});assert.equal(receipt.appliedMode,'queue');
  await until(()=>f.calls.length===1);assert.equal(f.calls[0].route,'event-message');assert.equal(f.calls[0].inputSource.kind,'suna-ttuf');
  f.configure({enabled:false,humanMessages:false,decisionPrompt:'修改后的参与规则'});assert.equal(f.calls[0].signal.aborted,false);
  release.resolve();await until(()=>f.runs(c).some(run=>run.route==='event-message'&&run.status==='completed'));
  assert.equal(f.calls[0].signal.aborted,false);assert.equal(f.decisions.length,0);assert(f.book.snapshot().messages.some(message=>message.conversationId===c.id&&message.text==='受控内部任务回复'));
});

test('custom prompt and request timeout reach Channel decisions, while desktop decisions keep their defaults',async t=>{
  const f=await fixture(t),c=f.group(),desktop=f.book.createConversation({kind:'group',title:'旧应用群',participantIds:['aiko']});f.configure({decisionPrompt:'只参与技术讨论。',decisionTimeoutMs:85000});
  await f.incoming(c,'channel');await f.book.sendMessage({conversationId:desktop.id,text:'desktop'});await until(()=>f.decisions.length===2&&f.calls.length===2);
  const channel=f.decisions.find(d=>d.input.conversationId===c.id).request,inapp=f.decisions.find(d=>d.input.conversationId===desktop.id).request;
  assert(channel.messages[0].content.startsWith('只参与技术讨论。'));assert.match(channel.messages[0].content,/协议约束/);assert.equal(channel.timeoutMs,85000);assert(inapp.messages[0].content.startsWith(GROUP_DECISION_DEFAULT_PROMPT));assert.equal(inapp.timeoutMs,30000);
});

test('editing Channel policy aborts old Channel decisions without replaying sources or interrupting desktop',async t=>{
  const gates=new Map();t.after(()=>{for(const gate of gates.values())gate.resolve({result:{characterIds:[]}});});
  const f=await fixture(t,{decide:async(_request,input)=>{const gate=deferred();gates.set(input.conversationId,gate);return gate.promise;}}),c=f.group(),desktop=f.book.createConversation({kind:'group',title:'旧应用群',participantIds:['aiko']});
  await f.incoming(c,'old');await f.book.sendMessage({conversationId:desktop.id,text:'desktop'});await until(()=>f.decisions.length===2);
  const channel=f.decisions.find(d=>d.input.conversationId===c.id).request,inapp=f.decisions.find(d=>d.input.conversationId===desktop.id).request;
  f.configure({decisionPrompt:'新策略'});assert.equal(channel.signal.aborted,true);assert.equal(inapp.signal.aborted,false);
  gates.get(c.id).resolve({result:{characterIds:['aiko']}});gates.get(desktop.id).resolve({result:{characterIds:['aiko']}});await until(()=>f.calls.length===1);assert.equal(f.calls[0].conversation.id,desktop.id);
  await f.incoming(c,'old');await wait(40);assert.equal(f.decisions.length,2);
});

test('Channel settings edits do not cancel direct runs, and identical effective saves do not cancel a paid decision',async t=>{
  const runGate=deferred(),decisionGate=deferred();t.after(()=>{runGate.resolve();decisionGate.resolve({result:{characterIds:[]}});});
  const f=await fixture(t,{run:async request=>{await runGate.promise;return request.tools.no_reply({});},decide:async()=>decisionGate.promise}),directGroup=f.group(),ambient=f.group();
  const direct=f.incoming(directGroup,'direct',{mentionIds:['aiko']});await until(()=>f.calls.length===1);
  f.configure({characterMessages:false});assert.equal(f.calls[0].signal.aborted,false);
  await f.incoming(ambient,'ambient');await until(()=>f.decisions.length===1);f.configure({characterMessages:false});assert.equal(f.decisions[0].request.signal.aborted,false);
  decisionGate.resolve({result:{characterIds:[]}});runGate.resolve();await direct;
});
