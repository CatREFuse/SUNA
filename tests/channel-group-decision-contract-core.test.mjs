// Actual temporary Book/SQLite with deterministic Client and runtime ports.
// No socket, paid model, real QQ transport or production data is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';

const gate=()=>{let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve};};
const flush=async()=>{for(let i=0;i<15;i++)await Promise.resolve();await new Promise(setImmediate);for(let i=0;i<15;i++)await Promise.resolve();};
async function eventually(check,label='offline Book operation did not settle'){
  const deadline=Date.now()+3000;
  while(Date.now()<deadline){if(check())return;await flush();}
  assert.fail(label);
}
function fakeClock(){
  let time=0,nextId=0;const entries=new Map();
  return {now:()=>time,setTimer(callback,delay){const id=++nextId;entries.set(id,{callback,due:time+delay});return id;},clearTimer:id=>entries.delete(id),async advance(delta){
    const end=time+delta;
    for(let count=0;;count++){
      assert.ok(count<10000,'fake clock must not loop indefinitely');
      const next=[...entries].filter(([,entry])=>entry.due<=end).sort((a,b)=>a[1].due-b[1].due||a[0]-b[0])[0];
      if(!next)break;
      time=next[1].due;entries.delete(next[0]);next[1].callback();await flush();
    }
    time=end;await flush();
  }};
}
const decisionsFor=(payload,selected=[],reason='isolated decision')=>({decisions:payload.candidates.map(candidate=>({characterId:candidate.characterId,shouldReply:selected.includes(candidate.characterId),reason,resolvedReferences:[]}))});
async function fixture(t,{channel={},respond=payload=>decisionsFor(payload),run,realTimers=false}={}){
  const directory=await mkdtemp(path.join(tmpdir(),'suna-channel-decision-contract-'));
  const timers=fakeClock(),calls=[],runtimeCalls=[],pending=[],gates=[];
  let responder=respond,runner=run,serial=0;
  const lease=({conversation,character})=>({accountId:character.accounts?.[0]?.accountId??'fixture-account',generation:'1',characterId:character.id,conversationId:conversation.id,platform:'qq',targetId:conversation.channelTarget?.targetId,externalTargetId:conversation.channelTarget?.externalTargetId,kind:'group',selfId:character.accounts?.[0]?.userId??'fixture-bot'});
  const canReply=request=>request.conversation.participantIds.includes(request.character.id)&&(request.replyLease===undefined||request.replyLease!==null&&Object.entries(lease(request)).every(([key,value])=>request.replyLease[key]===value));
  const book=createBookService({dataDir:directory,clock:()=>realTimers?new Date().toISOString():new Date(Date.parse('2026-11-03T00:00:00Z')+timers.now()).toISOString(),channelSchedulerTimers:realTimers?{}:timers,
    workerClient:{request:async request=>{assert.equal(request.name,'group_scheduler');const payload=JSON.parse(request.messages[1].content);assert.ok(payload.decisionWindow,'Channel worker must use the new decision-window protocol');calls.push({request,payload});return {result:await responder(payload,calls.length,request)};}},
    runtime:{run:async request=>{runtimeCalls.push(request);return runner?runner(request):request.tools.no_reply({});}},
    channels:{replyLease:request=>lease(request),canReply,isAdministrator:({sender})=>sender?.id==='owner',permissionStatus:()=>({ready:true,administratorUid:'owner'}),send:async()=>{assert.fail('this offline contract suite must not send a platform message');}},
  });
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false},channelGroupScheduler:{enabled:true,humanMessages:true,characterMessages:false,messageThreshold:1000,idleMs:30000,...channel}});
  book.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'qq',accountId:'fixture-account',userId:'fixture-bot'}]});
  t.after(async()=>{for(const item of gates)item.resolve();await book.close();await Promise.allSettled(pending);await rm(directory,{recursive:true,force:true});});
  const create=(extra={})=>{const target=String(910000000+(serial++));return book.createConversation({title:'isolated group '+target,kind:'group',channel:'onebot',participantIds:['aiko'],replyEnabled:true,channelTarget:{platform:'qq',accountId:'fixture-account',kind:'group',targetId:'qq:group:'+target,externalTargetId:target},...extra});};
  const ingest=async(conv,externalId,extra={})=>{const task=book.ingestChannelEvent({conversationId:conv.id,messageId:externalId,text:externalId,sender:{id:'visitor',name:'Visitor'},...extra});pending.push(task);void task.catch(()=>{});return task;};
  const message=(conv,externalId)=>book.snapshot().messages.find(item=>item.conversationId===conv.id&&item.externalId===externalId);
  const results=conv=>book.snapshot().schedulerThoughts.filter(item=>item.sourceConversationId===conv.id&&item.kind==='result');
  const runs=conv=>book.snapshot().runs.filter(item=>item.conversationId===conv.id);
  const rows=(kind)=>{const db=new DatabaseSync(path.join(directory,'book.sqlite'),{readOnly:true});try{return db.prepare('SELECT payload FROM entities WHERE kind=?').all(kind).map(row=>JSON.parse(row.payload));}finally{db.close();}};
  return {book,directory,calls,runtimeCalls,create,ingest,message,results,runs,rows,advance:timers.advance,hold(){const item=gate();gates.push(item);return item;},setRespond:next=>responder=next,setRun:next=>runner=next};
}
function decisionContext(inputPrompt){
  const match=inputPrompt.match(/<suna_group_decisions>\n?([\s\S]*?)\n?<\/suna_group_decisions>/);
  assert.ok(match,'runtime input must include the controlled decision context');
  return JSON.parse(match[1]);
}

test('decision window keeps exactly 16 pre-trigger rows and every later row beyond 64, frozen at the captured watermark',async t=>{
  const f=await fixture(t),conv=f.create(),other=f.create(),held=f.hold();
  f.setRespond(async payload=>{await held.promise;return decisionsFor(payload);});
  for(let index=0;index<25;index++)await f.ingest(conv,'before-'+index,{dispatch:false});
  await f.ingest(conv,'decision-trigger');
  for(let index=0;index<80;index++)await f.ingest(conv,'following-'+index);
  await f.advance(30000);await eventually(()=>f.calls.length===1);
  const {payload,request}=f.calls[0],window=payload.decisionWindow;
  const trigger=f.message(conv,'decision-trigger'),last=f.message(conv,'following-79');
  assert.equal(window.anchorMessageId,trigger.id);assert.equal(window.upperSequence,last.sequence);
  assert.equal(window.messages.length,97,'16 prior + trigger + all 80 following messages');
  assert.equal(window.messages[0].text,'before-9');assert.equal(window.messages[16].id,trigger.id);assert.equal(window.messages.at(-1).id,last.id);
  assert.equal(window.messages.filter(message=>message.sequence<trigger.sequence).length,16);
  assert.equal(new Set(window.messages.map(message=>message.id)).size,97);
  await f.ingest(conv,'watermark-later',{dispatch:false});await f.ingest(other,'foreign-group-secret',{dispatch:false});
  assert.doesNotMatch(request.messages[1].content,/before-8\"|watermark-later|foreign-group-secret/);
  assert.ok(window.messages.every(message=>message.sequence<=window.upperSequence));
  held.resolve();await eventually(()=>f.results(conv).some(item=>item.status==='not-participating'));
  assert.equal(f.runtimeCalls.length,0);assert.equal(f.calls.length,1);
  const persisted=f.rows('channel-scheduler-result').filter(item=>item.conversationId===conv.id);
  assert.equal(persisted[0].inputUpperSequence,last.sequence);
});

test('one group and multiple candidate roles use one worker call and persist both selected and not-selected decision details',async t=>{
  const f=await fixture(t,{channel:{messageThreshold:1},respond:payload=>decisionsFor(payload,['aiko'])});
  const other=f.book.createCharacter({name:'Isolated second role'});
  f.book.updateCharacter(other.id,{accounts:[{channel:'onebot',platform:'qq',accountId:'fixture-peer',userId:'fixture-peer-bot'}]});
  const privatePeer=f.book.createConversation({title:'peer direct',kind:'direct',channel:'desktop',participantIds:[other.id]});
  const conv=f.create({participantIds:['aiko',other.id]});await f.ingest(conv,'multi-role-trigger');await f.advance(0);
  await eventually(()=>f.results(conv).length===2&&f.runtimeCalls.length===1&&!f.book.snapshot().activity.length);
  assert.equal(f.calls.length,1);assert.deepEqual(new Set(f.calls[0].payload.candidates.map(candidate=>candidate.characterId)),new Set(['aiko',other.id]));
  assert.equal(f.runtimeCalls[0].character.id,'aiko');
  const before=f.results(conv);
  assert.deepEqual(before.find(item=>item.characterId==='aiko').decision,{shouldReply:true,reason:'isolated decision',resolvedReferences:[]});
  assert.deepEqual(before.find(item=>item.characterId===other.id).decision,{shouldReply:false,reason:'isolated decision',resolvedReferences:[]});
  assert.equal(before.find(item=>item.characterId==='aiko').status,'participating');assert.equal(before.find(item=>item.characterId===other.id).status,'not-participating');
  assert.equal(before.find(item=>item.characterId==='aiko').targetConversationId,'welcome');assert.equal(before.find(item=>item.characterId===other.id).targetConversationId,privatePeer.id);
  assert.ok(f.rows('channel-scheduler-result').filter(item=>item.conversationId===conv.id).every(item=>typeof item.decision?.shouldReply==='boolean'));
  await f.book.close();const reopened=createBookService({dataDir:f.directory});
  try{assert.deepEqual(reopened.snapshot().schedulerThoughts.filter(item=>item.sourceConversationId===conv.id&&item.kind==='result').map(item=>({id:item.id,status:item.status,decision:item.decision})),before.map(item=>({id:item.id,status:item.status,decision:item.decision})));}finally{await reopened.close();}
});

test('real Node timer callbacks keep same-group peer roles in one Client call for every completed burst',async t=>{
  const f=await fixture(t,{realTimers:true,channel:{idleMs:20,directDebounceMs:0}});
  const peers=Array.from({length:2},(_,index)=>f.book.createCharacter({name:'Real clock peer '+index}));
  for(const [index,peer] of peers.entries())f.book.updateCharacter(peer.id,{accounts:[{channel:'onebot',platform:'qq',accountId:'real-clock-'+index,userId:'real-clock-bot-'+index}]});
  const ids=['aiko',...peers.map(peer=>peer.id)],conv=f.create({participantIds:ids});
  for(let round=0;round<5;round++){
    await f.ingest(conv,'real-clock-'+round+'-one');await f.ingest(conv,'real-clock-'+round+'-two');
    await eventually(()=>f.results(conv).length>=(round+1)*ids.length);
    assert.equal(f.calls.length,round+1,'one provider call per burst, never one timer callback per role');
    assert.deepEqual(new Set(f.calls[round].payload.candidates.map(candidate=>candidate.characterId)),new Set(ids));
  }
  assert.equal(f.runtimeCalls.length,0);assert.equal(f.results(conv).length,15);
});

test('foreign candidate IDs and out-of-window reference IDs fail closed without starting a runtime',async t=>{
  for(const mode of ['candidate','foreign-reference','old-reference'])await t.test(mode,async t=>{
    const f=await fixture(t,{channel:{messageThreshold:1,decisionRetryCount:0}}),conv=f.create(),foreign=f.create();
    await f.ingest(foreign,'foreign-source',{dispatch:false});
    for(let index=0;index<18;index++)await f.ingest(conv,'old-'+index,{dispatch:false});
    f.setRespond(payload=>{
      const result=decisionsFor(payload,['aiko']);
      if(mode==='candidate')result.decisions[0].characterId='outside-candidate';
      else result.decisions[0].resolvedReferences=[{expression:'that message',referent:'isolated reference',messageIds:[mode==='foreign-reference'?f.message(foreign,'foreign-source').id:f.message(conv,'old-0').id]}];
      return result;
    });
    await f.ingest(conv,'reject-trigger');await f.advance(0);
    await eventually(()=>f.runs(conv).some(item=>item.stage==='group_scheduler'&&item.status==='failed'));
    assert.equal(f.calls.length,1);assert.equal(f.runtimeCalls.length,0);
    assert.equal(f.results(conv).some(item=>item.status==='participating'),false);
    assert.ok(f.results(conv).every(item=>item.decision===undefined),'invalid output must not be persisted as validated decision details');
  });
});

test('a reference to a real same-group message after the worker watermark is rejected',async t=>{
  const f=await fixture(t,{channel:{messageThreshold:1,decisionRetryCount:0}}),conv=f.create(),held=f.hold();
  f.setRespond(async payload=>{await held.promise;const result=decisionsFor(payload,['aiko']);result.decisions[0].resolvedReferences=[{expression:'later message',referent:'future source',messageIds:[f.message(conv,'future-source').id]}];return result;});
  await f.ingest(conv,'frozen-trigger');await f.advance(0);await eventually(()=>f.calls.length===1);
  await f.ingest(conv,'future-source',{dispatch:false});held.resolve();
  await eventually(()=>f.runs(conv).some(item=>item.stage==='group_scheduler'&&item.status==='failed'));
  assert.equal(f.runtimeCalls.length,0);assert.doesNotMatch(f.calls[0].request.messages[1].content,/future-source/);
});

test('cancelled late decisions never persist or enter the next direct runtime context',async t=>{
  const f=await fixture(t,{channel:{messageThreshold:1}}),conv=f.create(),held=f.hold();
  f.setRespond(async payload=>{await held.promise;return decisionsFor(payload,['aiko'],'cancelled-late-decision');});
  await f.ingest(conv,'cancel-trigger');await f.advance(0);await eventually(()=>f.calls.length===1);
  f.book.cancelConversation(conv.id);assert.equal(f.calls[0].request.signal.aborted,true);
  held.resolve();await flush();
  assert.equal(f.rows('channel-scheduler-result').some(item=>item.conversationId===conv.id&&item.decision),false);
  assert.equal(f.runtimeCalls.length,0);
  const direct=f.ingest(conv,'fresh-direct',{mentionIds:['aiko']});await flush();await f.advance(5000);await direct;
  assert.equal(f.runtimeCalls.length,1);assert.doesNotMatch(f.runtimeCalls[0].inputPrompt,/cancelled-late-decision|<suna_group_decisions>/);
});

test('oversized decision context is a real recorded failure before any worker or runtime call',async t=>{
  const f=await fixture(t,{channel:{messageThreshold:1,decisionRetryCount:0}}),conv=f.create();
  await f.ingest(conv,'oversized-trigger',{text:'x'.repeat(40000)});await f.advance(0);
  await eventually(()=>f.runs(conv).some(item=>item.stage==='group_scheduler'&&item.status==='failed'));
  assert.equal(f.calls.length,0);assert.equal(f.runtimeCalls.length,0);
  assert.ok(f.runs(conv).some(item=>item.code==='GROUP_DECISION_INPUT_LIMIT'));
  assert.ok(f.results(conv).some(item=>item.status==='failed'&&item.code==='GROUP_DECISION_INPUT_LIMIT'));
  assert.equal(f.results(conv).some(item=>item.status==='not-participating'),false,'failure must not be disguised as a valid silent choice');
});

test('current selected and prior silent decisions reach only their own role/group in initial and prepared runtime input',async t=>{
  const f=await fixture(t,{channel:{messageThreshold:1}}),conv=f.create(),foreign=f.create();
  const other=f.book.createCharacter({name:'Other context role'});f.book.updateCharacter(other.id,{accounts:[{channel:'onebot',platform:'qq',accountId:'peer-account',userId:'peer-bot'}]});
  const shared=f.book.addParticipants(conv.id,[other.id]);
  f.setRespond(payload=>decisionsFor(payload,[],payload.conversationId===foreign.id?'foreign-group-only':'prior-silent-own-group'));
  await f.ingest(foreign,'foreign-decision');await f.advance(0);await eventually(()=>f.results(foreign).length===1);
  await f.ingest(shared,'prior-silent');await f.advance(0);await eventually(()=>f.results(shared).length===2);
  f.setRespond(payload=>({decisions:payload.candidates.map(candidate=>({characterId:candidate.characterId,shouldReply:candidate.characterId==='aiko',reason:candidate.characterId==='aiko'?'current-selected <safe> & data':'other-role-only',resolvedReferences:[{expression:'earlier',referent:'same-group prior message',messageIds:[f.message(shared,'prior-silent').id]}]}))}));
  let prepared;
  f.setRun(async request=>{prepared=await request.prepareInput({limits:{text:{maxInputTokens:1000000,historyMaxMessages:32,historyMaxTokens:4096},images:{supported:false}},measure:({inputPrompt})=>Buffer.byteLength(inputPrompt),signal:request.signal});return request.tools.no_reply({});});
  await f.ingest(shared,'current-selected');await f.advance(0);await eventually(()=>f.runtimeCalls.length===1&&prepared&&!f.book.snapshot().activity.length);
  const request=f.runtimeCalls[0];assert.equal(request.character.id,'aiko');
  for(const prompt of [request.inputPrompt,prepared.inputPrompt]){
    const context=decisionContext(prompt);
    assert.deepEqual(context.decisions.map(item=>item.decision.shouldReply),[false,true]);
    assert.equal(context.decisions[0].decision.reason,'prior-silent-own-group');
    assert.equal(context.decisions[1].decision.reason,'current-selected <safe> & data');
    assert.doesNotMatch(prompt,/foreign-group-only|other-role-only|<safe>/);
    assert.match(prompt,/\\u003csafe\\u003e/);
    assert.ok(context.decisions.every(item=>item.inputUpperSequence<=request.messages.at(-1).sequence));
  }
  const persisted=f.runs(shared).find(item=>item.characterId==='aiko'&&item.stage!=='group_scheduler');
  assert.deepEqual(persisted.groupDecisionContext,decisionContext(request.inputPrompt).decisions);
  assert.equal(f.book.snapshot().messages.some(item=>item.text.includes('prior-silent-own-group')),false,'decision context is not appended as a user/assistant message');
});

test('Channel overflow sheds decision history with its source and can omit the final optional decision',async t=>{
  const f=await fixture(t,{channel:{messageThreshold:1}}),conv=f.create();
  f.setRespond(payload=>decisionsFor(payload,[],'old-decision-marker'));
  await f.ingest(conv,'old-decision-source');await f.advance(0);
  await eventually(()=>f.results(conv).length===1);
  const oldId=f.message(conv,'old-decision-source').id;
  f.setRespond(payload=>{
    const result=decisionsFor(payload,['aiko'],'current-decision-marker');
    result.decisions[0].resolvedReferences=[
      {expression:'old',referent:'removed-referent',messageIds:[oldId]},
      ...Array.from({length:8},(_,i)=>({expression:'reference '+i,referent:'r'.repeat(200),messageIds:[payload.decisionWindow.anchorMessageId]})),
    ];
    return result;
  });
  f.book.publishPrompt({characterId:'aiko',scope:'runtime',name:'user_input',content:'{{user_input}}'});
  const attempts=[],budget=1700;
  let prepared;
  f.setRun(async request=>{
    prepared=await request.prepareInput({limits:{text:{maxInputTokens:budget}},signal:request.signal,measure:({messages,inputPrompt})=>{
      attempts.push({ids:messages.map(message=>message.id),inputPrompt});
      return Buffer.byteLength(inputPrompt);
    }});
    return request.tools.no_reply({});
  });
  await f.ingest(conv,'full-current-trigger');await f.advance(0);
  await eventually(()=>f.runtimeCalls.length===1&&!f.book.snapshot().activity.length);
  const currentId=f.message(conv,'full-current-trigger').id;
  assert.equal(f.runs(conv).find(run=>run.stage!=='group_scheduler').status,'silent');
  assert.deepEqual(attempts.map(attempt=>attempt.ids),[[oldId,currentId],[currentId],[currentId]]);
  assert.match(attempts[0].inputPrompt,/old-decision-marker/);
  assert.match(attempts[1].inputPrompt,/current-decision-marker/);
  assert.doesNotMatch(attempts[1].inputPrompt,/old-decision-source|old-decision-marker|removed-referent/);
  assert.doesNotMatch(prepared.inputPrompt,/<suna_group_decisions>|old-decision-source|removed-referent/);
  assert.match(prepared.inputPrompt,/full-current-trigger/);
  assert.ok(Buffer.byteLength(prepared.inputPrompt)<=budget);
});
