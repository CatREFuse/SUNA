// Actual temporary Book/SQLite/outbox with deterministic Client, DSH and QQ ports.
// No real model, external QQ transport, production database or installed runtime.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {resolveDevelopmentWorkspace} from '../plugins/suna-dsh/development-workspace.mjs';
import {createBookService} from '../src/core/book-service.mjs';

const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no});return {promise,resolve,reject};};
const decisionSources=payload=>{if(!payload.decisionWindow)return payload.sourceMessages;const ids=new Set(payload.candidates.flatMap(candidate=>candidate.sourceIds));return payload.decisionWindow.messages.filter(message=>ids.has(message.id));};
const microtasks=async()=>{for(let i=0;i<20;i++)await Promise.resolve();};
const io=async()=>{await microtasks();await new Promise(resolve=>setImmediate(resolve));await microtasks();};
async function eventually(check,label='condition not reached'){const deadline=Date.now()+2500;while(Date.now()<deadline){if(check())return;await io();}assert.fail(label);}
function timers(){let at=0,serial=0;const pending=new Map();return {now:()=>at,setTimer:(callback,delay)=>{const id=++serial;pending.set(id,{at:at+delay,callback});return id;},clearTimer:id=>pending.delete(id),async advance(delta){const end=at+delta;for(let steps=0;;steps++){if(steps>10000)throw new Error('fake timer loop');const next=[...pending].filter(([,timer])=>timer.at<=end).sort((a,b)=>a[1].at-b[1].at||a[0]-b[0])[0];if(!next)break;at=next[1].at;pending.delete(next[0]);next[1].callback();await io();}at=end;await io();}};}
async function fixture(t,{run,send,choose=()=>[],replySource,channel={},group={enabled:false}}={}){
  const directory=await mkdtemp(path.join(tmpdir(),'suna-channel-group-v2-book-')),calls=[],decisions=[],deliveries=[],events=[],held=[],pending=[],generations=new Map(),schedulerTimers=timers();let book,runner=run,sender=send,chooser=choose,connected=true;
  const lease=({conversation,character})=>({accountId:character.accounts?.[0]?.accountId??'account-a',generation:String(generations.get(character.id)??1),characterId:character.id,conversationId:conversation.id,platform:'qq',targetId:conversation.channelTarget?.targetId,externalTargetId:conversation.channelTarget?.externalTargetId,kind:conversation.channelTarget?.kind,selfId:character.accounts?.[0]?.userId??'bot-a'});
  const canReply=request=>connected&&request.conversation.participantIds.includes(request.character.id)&&(request.replyLease===undefined||request.replyLease!==null&&Object.entries(lease(request)).every(([key,value])=>request.replyLease[key]===value));
  book=createBookService({dataDir:directory,channelSchedulerTimers:schedulerTimers,workerClient:{request:async request=>{assert.equal(request.name,'group_scheduler');decisions.push(request);const payload=JSON.parse(request.messages[1].content),selected=await chooser(payload,decisions.length);return {result:payload.decisionWindow?{decisions:payload.candidates.map(candidate=>({characterId:candidate.characterId,shouldReply:selected.includes(candidate.characterId),reason:'isolated decision',resolvedReferences:[],...(replySource?{replySourceId:replySource(payload,candidate)}:{})}))}:{characterIds:selected}};}},runtime:{resolveDevelopmentWorkspace:request=>resolveDevelopmentWorkspace({...request,policy:{sandbox:'workspace-write',workspaceRoot:directory}}),run:async request=>{calls.push(request);return runner?runner(request,calls.length):request.tools.send_message({content:'<dialog>isolated final reply</dialog>',terminate:true});}},channels:{replyLease:request=>canReply({...request,replyLease:undefined})?lease(request):null,canReply,isAdministrator:({sender})=>sender?.id==='owner',permissionStatus:()=>({ready:true,administratorUid:'owner'}),send:async request=>{deliveries.push(request);return sender?sender(request,deliveries.length):{ok:true,status:'completed',messageId:'isolated-delivery-'+deliveries.length};}}});
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:group,channelGroupScheduler:{enabled:true,humanMessages:true,characterMessages:false,...channel}});
  book.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'qq',accountId:'account-a',userId:'bot-a'}]});book.subscribe(event=>events.push(event));
  t.after(async()=>{for(const gate of held)gate.resolve();await book.close();await Promise.allSettled(pending);await rm(directory,{recursive:true,force:true});});
  let groupSerial=0;
  const create=(patch={})=>book.createConversation({title:'isolated group',kind:'group',channel:'onebot',participantIds:['aiko'],replyEnabled:true,channelTarget:{platform:'qq',accountId:'account-a',kind:'group',targetId:'qq:group:'+(103000001+groupSerial),externalTargetId:String(103000001+groupSerial++)},...patch});
  const ingest=(conversation,messageId,patch={})=>{const task=book.ingestChannelEvent({conversationId:conversation.id,messageId,text:'isolated input '+messageId,sender:{id:'visitor',name:'Visitor'},...patch});pending.push(task);void task.catch(()=>{});return task;};
  const message=(conversation,externalId)=>book.snapshot().messages.find(item=>item.conversationId===conversation.id&&item.externalId===externalId);
  const state=(conversation,characterId='aiko')=>book.snapshot().channelScheduler.find(item=>item.conversationId===conversation.id&&item.characterId===characterId);
  const rows=(sql,...args)=>{const db=new DatabaseSync(path.join(directory,'book.sqlite'),{readOnly:true});try{return db.prepare(sql).all(...args);}finally{db.close();}};
  return {book,calls,decisions,deliveries,events,create,ingest,message,state,rows,advance:schedulerTimers.advance,hold(){const gate=deferred();held.push(gate);return gate;},setRun:next=>{runner=next},setSend:next=>{sender=next},setChoose:next=>{chooser=next},setConnected:next=>{connected=next},rotateLease:(role='aiko')=>{generations.set(role,(generations.get(role)??1)+1)},runtimeErrors:[]};
}
const runs=(f,conv)=>f.book.snapshot().runs.filter(run=>run.conversationId===conv.id);
const complete=async(f,conv)=>eventually(()=>runs(f,conv).length>0&&runs(f,conv).every(run=>!['queued','running'].includes(run.status)),'runs did not settle');

test('Channel timing defaults stay independent of desktop legacy values and per-group null overrides restore inheritance',async t=>{
  const f=await fixture(t,{group:{enabled:true,idleMs:20,maxWaitMs:100}}),settings=f.book.snapshot().settings;
  assert.equal(settings.channelGroupSchedulerEffective.historyLimit,64);assert.equal(settings.channelGroupSchedulerEffective.directDebounceMs,5000);assert.equal(settings.channelGroupSchedulerEffective.followupBatches,3);assert.equal(settings.channelGroupSchedulerEffective.idleMs,30000);assert.equal(settings.channelGroupSchedulerEffective.messageThreshold,15);assert.equal(settings.groupScheduler.idleMs,20);
  const conv=f.create({scheduler:{historyLimit:20,directDebounceMs:100,followupBatches:1,idleMs:10000,messageThreshold:4}});assert.equal(f.book.snapshot().conversations.find(value=>value.id===conv.id).schedulerEffective.directDebounceMs,100);
  const inherited=f.book.updateConversation(conv.id,{expectedVersion:conv.version,scheduler:{historyLimit:null,directDebounceMs:null,followupBatches:null,idleMs:null,messageThreshold:null}});assert.equal(inherited.schedulerEffective.historyLimit,64);assert.equal(inherited.schedulerEffective.directDebounceMs,5000);assert.equal(inherited.schedulerEffective.idleMs,30000);
  assert.throws(()=>f.book.updateConversation(conv.id,{expectedVersion:conv.version,scheduler:{historyLimit:99}}),{code:'VERSION_CONFLICT'});assert.equal(f.book.snapshot().conversations.find(item=>item.id===conv.id).schedulerEffective.historyLimit,64);
});

test('explicit mention skips timers and preserves its anchor',async t=>{
 const f=await fixture(t),conv=f.create();
 const {runs:[run],message}=await f.ingest(conv,'anchor',{mentionIds:['aiko']});
 assert.equal(run.status,'completed');assert.equal(f.decisions.length,0);
 assert.deepEqual(run.triggerIds,[message.id]);assert.equal(f.deliveries[0].message.replyToMessageId,message.id);
});

test('role name plus mention of someone else resets even an in-flight decision and immediately calls the agent',async t=>{
 const f=await fixture(t,{channel:{messageThreshold:1}}),conv=f.create(),held=f.hold();
 f.book.updateCharacter('aiko',{name:'同行者B'});
 f.setChoose(async()=>{await held.promise;return ['aiko'];});
 await f.ingest(conv,'ambient');await eventually(()=>f.decisions.length===1);
 const {runs:[run],message}=await f.ingest(conv,'explicit',{text:'@别人 同行者B把这个换成你',topLevelTextSegments:[' 同行者B把这个换成你'],mentionIds:[]});
 assert.equal(run.status,'completed');assert.equal(f.calls.length,1);assert.equal(f.decisions.length,1);
 held.resolve();await f.advance(60000);assert.equal(f.calls.length,1);assert.equal(f.deliveries[0].message.replyToMessageId,message.id);
});

test('a name wake clears only its pending group context and duplicates cannot clear later work',async t=>{
  const f=await fixture(t),one=f.create(),two=f.create();
  f.book.updateCharacter('aiko',{name:'同行者B'});
  await f.ingest(one,'before');await f.ingest(two,'unrelated');
  const event={text:'@另一位群友 同行者B把这个换成你',topLevelTextSegments:[' 同行者B把这个换成你']};
  const wake=await f.ingest(one,'wake',event);
  assert.equal(wake.runs[0].route,'direct');
  assert.equal(f.rows('SELECT state FROM group_dispatch WHERE source_id=?',f.message(one,'before').id)[0].state,'cancelled');
  await f.ingest(one,'later',{sender:{id:'third'}});
  await f.ingest(one,'wake',event);
  await f.advance(30000);
  await eventually(()=>f.decisions.length===2);
  const sources=f.decisions.flatMap(req=>decisionSources(JSON.parse(req.messages[1].content)).map(msg=>msg.id));
  assert.deepEqual(new Set(sources),new Set([f.message(two,'unrelated').id,f.message(one,'later').id]));
  assert.equal(f.calls.length,1);
});

test('per-group proactive off keeps wake and mention direct, allows no_reply and suppresses decisions',async t=>{
  const f=await fixture(t,{run:request=>request.tools.no_reply({})});
  f.book.updateCharacter('aiko',{groupWakeWords:['plana']});
  const conv=f.create({scheduler:{enabled:false}});
  await f.ingest(conv,'ordinary');await f.advance(30000);
  assert.equal(f.calls.length,0);assert.equal(f.decisions.length,0);
  for(const [messageId,patch] of [['wake-off',{text:'PLANA answer',topLevelTextSegments:['PLANA answer']}],['mention-off',{mentionIds:['aiko']}]]){
    const before=f.calls.length;const result=await f.ingest(conv,messageId,patch);
    assert.equal(f.calls.length,before+1);assert.equal(result.runs.length,1);
    assert.equal(result.runs[0].route,'direct');assert.equal(result.runs[0].status,'silent');
    assert.equal(f.decisions.length,0);assert.equal(f.deliveries.length,0);
  }
  f.book.updateConversation(conv.id,{replyEnabled:false});
  const blocked=await f.ingest(conv,'permission-off',{text:'plana',topLevelTextSegments:['plana'],mentionIds:['aiko']});
  await f.advance(30000);assert.equal(blocked.runs.length,0);assert.equal(f.calls.length,2);assert.equal(f.decisions.length,0);
});

test('duplicate direct receipts neither reset the clock nor create a second run or reset watch count',async t=>{
  const f=await fixture(t),conv=f.create(),first=f.ingest(conv,'same',{mentionIds:['aiko']});await io();await f.advance(4000);const duplicate=f.ingest(conv,'same',{mentionIds:['aiko']});await io();await f.advance(1000);const [a,b]=await Promise.all([first,duplicate]);assert.equal(f.calls.length,1);assert.equal(b.duplicate,true);assert.equal(a.runs[0].id,b.runs[0].id);
  await f.ingest(conv,'follow');await f.advance(5000);await eventually(()=>f.decisions.length===1);assert.equal(f.state(conv).watchers[0].remainingBatches,2);await f.ingest(conv,'same',{mentionIds:['aiko']});assert.equal(f.calls.length,1);assert.equal(f.state(conv).watchers[0].remainingBatches,2);
});

test('successful direct replies enable exactly three triggering-human debounce batches, each judged rather than forced to reply',async t=>{
  const f=await fixture(t),conv=f.create(),first=f.ingest(conv,'start',{mentionIds:['aiko']});await io();await f.advance(5000);await first;
  await f.ingest(conv,'follow-1');await f.advance(2000);await f.ingest(conv,'follow-1-more');await f.advance(4999);assert.equal(f.decisions.length,0);await f.advance(1);await eventually(()=>f.decisions.length===1);assert.equal(f.state(conv).watchers[0].remainingBatches,2);
  for(const id of ['follow-2','follow-3']){await f.ingest(conv,id);await f.advance(5000);await io();}await eventually(()=>f.decisions.length===3);
  assert.equal(f.calls.length,1,'three silent decisions are not three forced replies');assert.equal(f.state(conv).watchers.length,0);const firstPayload=JSON.parse(f.decisions[0].messages[1].content);assert.equal(decisionSources(firstPayload).length,2);
  await f.ingest(conv,'ordinary-again');await f.advance(5000);assert.equal(f.decisions.length,3);await f.advance(25000);await eventually(()=>f.decisions.length===4);assert.equal(f.calls.length,1);
});

test('two explicit human triggers maintain separate runs, anchors and real sender authority',async t=>{
  const f=await fixture(t),conv=f.create(),first=f.ingest(conv,'first-human',{mentionIds:['aiko']});await io();await f.advance(1000);const second=f.ingest(conv,'second-human',{sender:{id:'other',name:'Other'},mentionIds:['aiko']});await io();await first;await second;assert.equal(f.calls.length,2);assert.equal(f.calls[0].authority.sender.id,'visitor');await f.advance(1000);await second;assert.equal(f.calls.length,2);assert.equal(f.calls[1].authority.sender.id,'other');assert.equal(f.deliveries[0].message.replyToMessageId,f.message(conv,'first-human').id);assert.equal(f.deliveries[1].message.replyToMessageId,f.message(conv,'second-human').id);
});

test('a watched human bypasses ordinary-human trigger filtering without another person resetting its debounce',async t=>{
  const f=await fixture(t,{channel:{humanMessages:false}}),conv=f.create(),start=f.ingest(conv,'start-filtered',{mentionIds:['aiko']});await io();await f.advance(5000);await start;await f.ingest(conv,'watched');await f.advance(3000);await f.ingest(conv,'ignored-other',{sender:{id:'other',name:'Other'}});await f.advance(2000);await eventually(()=>f.decisions.length===1);const payload=JSON.parse(f.decisions[0].messages[1].content);assert.equal(decisionSources(payload).length,1);assert.equal(decisionSources(payload)[0].text,'isolated input watched');assert.equal(f.calls.length,1);assert.equal(f.state(conv).watchers[0].remainingBatches,2);
});

test('watch begins at positive final transport delivery even while its DSH callback remains active',async t=>{
  const f=await fixture(t),conv=f.create(),hold=f.hold();f.setRun(async request=>{await request.tools.send_message({content:'<dialog>positive final</dialog>',terminate:true});await hold.promise;return {};});
  const pending=f.ingest(conv,'held-after-final',{mentionIds:['aiko']});await io();await f.advance(5000);await eventually(()=>f.state(conv)?.watchers.length===1,'positive final did not arm watching before callback ended');assert.equal(f.book.snapshot().activity.length,1);
  await f.ingest(conv,'follow-during-active');await f.advance(5000);assert.equal(f.decisions.length,0);assert.equal(f.state(conv).readyCount,1);assert.equal(f.state(conv).watchers[0].remainingBatches,2);hold.resolve();await pending;await eventually(()=>f.decisions.length===1);assert.equal(f.calls.length,1);
});

test('progress-only, failed and merely accepted sends never arm followup watching',async t=>{
  for(const mode of ['progress','failed','accepted'])await t.test(mode,async t=>{
    const f=await fixture(t,{run:request=>request.tools.send_message({content:'<dialog>isolated '+mode+'</dialog>',terminate:mode!=='progress'}),send:()=>mode==='failed'?{ok:false,status:'failed',error:'synthetic delivery failure'}:{ok:true,status:mode==='accepted'?'accepted':'completed',messageId:'synthetic-'+mode}}),conv=f.create(),pending=f.ingest(conv,'start-'+mode,{mentionIds:['aiko']});await io();await f.advance(5000);await pending;await complete(f,conv);assert.equal(f.state(conv).watchers.length,0);await f.ingest(conv,'after-'+mode);await f.advance(5000);assert.equal(f.decisions.length,0);assert.equal(f.calls.length,1);
  });
});

test('a pending transport final does not arm watching or treat an earlier new message as a followup',async t=>{
  const f=await fixture(t),conv=f.create(),transport=f.hold();f.setSend(async()=>{await transport.promise;return {ok:true,status:'completed',messageId:'held-transport'};});
  const pending=f.ingest(conv,'transport-pending',{mentionIds:['aiko']});await io();await f.advance(5000);await eventually(()=>f.deliveries.length===1);assert.equal(f.state(conv).watchers.length,0);await f.ingest(conv,'before-final');transport.resolve();await pending;await eventually(()=>f.state(conv).watchers.length===1);assert.equal(f.state(conv).watchers[0].remainingBatches,3);assert.equal(f.decisions.length,0);
});

test('successful progress followed by failed final delivery does not arm a watcher',async t=>{
  const f=await fixture(t,{run:async request=>{await request.tools.send_message({content:'<dialog>progress only</dialog>',terminate:false});return request.tools.send_message({content:'<dialog>final will fail</dialog>',terminate:true});},send:request=>request.message.text.includes('progress')?{ok:true,status:'completed',messageId:'progress-delivery'}:{ok:false,status:'failed',error:'synthetic final failure'}}),conv=f.create(),pending=f.ingest(conv,'mixed-delivery',{mentionIds:['aiko']});await io();await f.advance(5000);await pending;await complete(f,conv);assert.equal(f.deliveries.length,2);assert.equal(f.state(conv).watchers.length,0);assert.equal(runs(f,conv)[0].status,'failed');await f.ingest(conv,'after-failure');await f.advance(5000);assert.equal(f.decisions.length,0);
});

test('direct reply context ends at the trigger and excludes later senders',async t=>{
  const f=await fixture(t,{run:request=>request.tools.no_reply({})}),conv=f.create();
  for(let index=0;index<80;index++)await f.ingest(conv,'old-'+index,{dispatch:false});
  const pending=f.ingest(conv,'history-direct',{mentionIds:['aiko']});await io();await f.ingest(conv,'other-before-dispatch',{sender:{id:'other',name:'Other'}});await f.advance(5000);await pending;
  assert.equal(f.calls.length,1);const history=f.calls[0].messages;assert.equal(history.length,32);assert.equal(history[0].externalId,'old-49');assert.equal(history.at(-1).externalId,'history-direct');assert.ok(history.some(message=>message.externalId==='old-60'),'the selected newest32 window is preserved');
  const record=runs(f,conv)[0];assert.equal(record.inputUpperSequence,history.at(-1).sequence);assert.ok(history.every(message=>message.sequence<=record.inputUpperSequence));assert.match(f.calls[0].inputPrompt,/old-60/);
});

test('ordinary decisions use trigger plus 16 preceding messages independently of the selected DSH reply window of 32',async t=>{
  const f=await fixture(t,{choose:payload=>payload.candidates.map(candidate=>candidate.characterId),run:request=>request.tools.no_reply({}),channel:{messageThreshold:1}}),conv=f.create();
  for(let index=0;index<80;index++)await f.ingest(conv,'history-'+index,{dispatch:false});await f.ingest(conv,'ambient-trigger');await f.advance(0);await eventually(()=>f.calls.length===1);
  assert.equal(f.decisions.length,1);const payload=JSON.parse(f.decisions[0].messages[1].content),window=payload.decisionWindow;assert.equal(window.messages.length,17);assert.equal(window.messages[0].text,'isolated input history-64');assert.equal(window.messages.at(-1).id,f.message(conv,'ambient-trigger').id);assert.equal(window.anchorMessageId,f.message(conv,'ambient-trigger').id);assert.equal(f.calls[0].messages.length,32);assert.equal(f.calls[0].messages[0].externalId,'history-49');
});

test('busy ambient decisions see the whole burst while only the independently limited reply expires sources outside its latest 32',async t=>{
  const f=await fixture(t,{choose:payload=>payload.candidates.map(candidate=>candidate.characterId)}),conv=f.create(),held=f.hold();f.setRun(async(request,index)=>{if(index===1){await held.promise;return request.tools.no_reply({});}return request.tools.send_message({content:'<dialog>latest burst reply</dialog>',terminate:true});});
  const first=f.ingest(conv,'busy-holder',{mentionIds:['aiko']});await io();await f.advance(5000);await eventually(()=>f.calls.length===1);for(let index=0;index<80;index++)await f.ingest(conv,'burst-'+index,{sender:{id:'other',name:'Other'}});assert.equal(f.decisions.length,0);assert.equal(f.state(conv).readyCount,1);held.resolve();await first;await eventually(()=>f.calls.length===2);await complete(f,conv);
  assert.equal(f.decisions.length,1);const payload=JSON.parse(f.decisions[0].messages[1].content),window=payload.decisionWindow;assert.equal(window.messages.length,81);assert.equal(window.anchorMessageId,f.message(conv,'burst-0').id);assert.equal(window.messages[0].id,f.message(conv,'busy-holder').id);assert.equal(window.messages.at(-1).id,f.message(conv,'burst-79').id);assert.equal(f.calls[1].messages.length,32);assert.equal(f.calls[1].messages[0].externalId,'burst-48');assert.equal(f.deliveries[0].message.replyToMessageId,null,'participating without source evidence does not quote the tail');
  const states=f.rows('SELECT state,reason FROM group_dispatch WHERE conversation_id=?',conv.id);assert.equal(states.filter(row=>row.reason==='history_window_expired').length,48);assert.ok(states.filter(row=>row.reason==='history_window_expired').every(row=>row.state==='cancelled'));const expired=f.message(conv,'burst-0');assert.equal(f.rows('SELECT state FROM group_dispatch WHERE conversation_id=? AND source_id=?',conv.id,expired.id)[0].state,'cancelled');await f.ingest(conv,'burst-0',{sender:{id:'other',name:'Other'}});await f.advance(30000);assert.equal(f.decisions.length,1,'out-of-window source replay must not revive');
});

test('80 subsequent messages cannot become sources or quote anchors of a direct reply',async t=>{
 const f=await fixture(t),conv=f.create(),pending=f.ingest(conv,'external-anchor',{mentionIds:['aiko']});
 for(let i=0;i<80;i++)await f.ingest(conv,'later-'+i,{dispatch:false});
 const {runs:[run],message}=await pending;assert.deepEqual(run.triggerIds,[message.id]);assert.equal(run.inputUpperSequence,message.sequence);
 assert.equal(f.deliveries[0].message.replyToMessageId,message.id);
});

test('ordinary traffic waits for either 30 seconds of silence or 15 messages without timer or duplicate replay',async t=>{
  const f=await fixture(t),conv=f.create();await f.ingest(conv,'idle-1');await f.advance(20000);await f.ingest(conv,'idle-2');await f.advance(29999);assert.equal(f.decisions.length,0);await f.advance(1);await eventually(()=>f.decisions.length===1);await f.advance(60000);assert.equal(f.decisions.length,1);
  for(let index=0;index<15;index++)await f.ingest(conv,'threshold-'+index);await f.advance(0);await eventually(()=>f.decisions.length===2);const payload=JSON.parse(f.decisions[1].messages[1].content);assert.equal(decisionSources(payload).length,15);await f.ingest(conv,'threshold-0');await f.advance(30000);assert.equal(f.decisions.length,2);
});

test('shared group roles make one Client participation decision and keep independent role runs',async t=>{
  const f=await fixture(t,{choose:payload=>payload.candidates.map(candidate=>candidate.characterId),run:request=>request.tools.no_reply({}),channel:{messageThreshold:1}}),other=f.book.createCharacter({name:'Second role'});f.book.updateCharacter(other.id,{accounts:[{channel:'onebot',platform:'qq',accountId:'account-b',userId:'bot-b'}]});const conv=f.create({participantIds:['aiko',other.id]});await f.ingest(conv,'two-candidates');await f.advance(0);await eventually(()=>f.calls.length===2);await complete(f,conv);
  assert.equal(f.decisions.length,1);const payload=JSON.parse(f.decisions[0].messages[1].content);assert.deepEqual(new Set(payload.candidates.map(candidate=>candidate.characterId)),new Set(['aiko',other.id]));assert.deepEqual(new Set(f.calls.map(request=>request.character.id)),new Set(['aiko',other.id]));assert.ok(f.calls.every(request=>request.conversation.id===conv.id));
});

test('role default quote, Channel override and null inheritance use CAS and cannot be redirected by model args',async t=>{
  const f=await fixture(t,{channel:{directDebounceMs:0},run:request=>request.tools.send_message({content:'<dialog>quote policy test</dialog>',terminate:true,replyToMessageId:'foreign-message'})}),conv=f.create();
  assert.equal(f.book.snapshot().characters.find(person=>person.id==='aiko').replyToTrigger,true);const first=await f.ingest(conv,'quote-default',{mentionIds:['aiko']});assert.equal(f.deliveries[0].message.replyToMessageId,first.message.id);
  const person=f.book.snapshot().characters.find(person=>person.id==='aiko');assert.throws(()=>f.book.updateCharacter('aiko',{replyToTrigger:false},{expectedVersion:person.version-1}),{code:'VERSION_CONFLICT'});f.book.updateCharacter('aiko',{replyToTrigger:false},{expectedVersion:person.version});await f.ingest(conv,'role-off',{mentionIds:['aiko']});assert.equal(f.deliveries[1].message.replyToMessageId,null);
  const current=f.book.snapshot().conversations.find(value=>value.id===conv.id),overridden=f.book.updateConversation(conv.id,{replyToTrigger:true,expectedVersion:current.version});await f.ingest(conv,'channel-on',{mentionIds:['aiko']});assert.equal(f.deliveries[2].message.replyToMessageId,f.message(conv,'channel-on').id);
  assert.throws(()=>f.book.updateConversation(conv.id,{replyToTrigger:false,expectedVersion:current.version}),{code:'VERSION_CONFLICT'});const latest=f.book.snapshot().conversations.find(value=>value.id===conv.id);const inherited=f.book.updateConversation(conv.id,{replyToTrigger:null,expectedVersion:latest.version});assert.equal(inherited.replyToTrigger,undefined);assert.equal(inherited.replyToTriggerEffective.aiko,false);assert.equal(overridden.replyToTriggerEffective.aiko,true);await f.ingest(conv,'restored-off',{mentionIds:['aiko']});assert.equal(f.deliveries[3].message.replyToMessageId,null);
});

test('pending cancellation, reply disable and immutable account lease replacement prevent late direct execution',async t=>{
  for(const mode of ['cancel','disable','lease'])await t.test(mode,async t=>{
    const f=await fixture(t),conv=f.create(),hold=f.hold();f.setRun(async req=>{await hold.promise;return req.tools.no_reply({});});const busy=f.ingest(conv,'busy',{mentionIds:['aiko']});await eventually(()=>f.calls.length===1);const pending=f.ingest(conv,'pending-'+mode,{mentionIds:['aiko']});
    if(mode==='cancel')f.book.cancelConversation(conv.id);else if(mode==='disable')f.book.updateConversation(conv.id,{replyEnabled:false});else f.rotateLease();
    hold.resolve();await busy;await pending;assert.equal(f.calls.length,1);assert.equal(f.state(conv)?.watchers.length??0,0);assert.equal(f.deliveries.length,0);
    if(mode==='disable')f.book.updateConversation(conv.id,{replyEnabled:true});f.setRun(null);const next=f.ingest(conv,'fresh-'+mode,{mentionIds:['aiko']});await io();await f.advance(5000);await next;assert.equal(f.calls.length,2);assert.equal(f.deliveries.length,1);
  });
});

test('revocation aborts an active run, prevents its captured send and does not open a future watcher',async t=>{
  const f=await fixture(t),conv=f.create(),held=f.hold(),entered=deferred();f.setRun(async request=>{entered.resolve(request);await held.promise;return {};});const pending=f.ingest(conv,'active-revoke',{mentionIds:['aiko']});await io();for(let index=0;index<80;index++)await f.ingest(conv,'revoke-supplement-'+index);await f.advance(5000);const request=await entered.promise;assert.equal(request.messages.some(message=>message.externalId==='active-revoke'),true,'original wake is inside the frozen input window');f.book.revokeToolPermissions({characterId:'aiko',conversationId:conv.id});assert.equal(request.signal.aborted,true);await assert.rejects(request.tools.send_message({content:'must not send',terminate:true}),error=>['RUN_CANCELLED','RUN_PERMISSION_REVOKED'].includes(error.code));held.resolve();const result=await pending;
  assert.equal(result.runs[0].status,'failed');assert.equal(result.runs[0].code,'RUN_PERMISSION_REVOKED');assert.equal(f.deliveries.length,0);assert.equal(f.state(conv).watchers.length,0);
});

test('role account replacement cannot upgrade a pending old lease or transfer the original account quote',async t=>{
  const f=await fixture(t),conv=f.create(),hold=f.hold();f.setRun(async req=>{await hold.promise;return req.tools.no_reply({});});const busy=f.ingest(conv,'busy-account',{mentionIds:['aiko']});await eventually(()=>f.calls.length===1);const pending=f.ingest(conv,'old-account',{mentionIds:['aiko']});await io();f.book.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'qq',accountId:'account-b',userId:'bot-b'}]});hold.resolve();await busy;await pending;assert.equal(f.calls.length,1);f.setRun(null);
  const fresh=f.ingest(conv,'new-account',{mentionIds:['aiko']});await io();await f.advance(5000);await fresh;assert.equal(f.calls.length,2);assert.equal(f.deliveries[0].replyLease.accountId,'account-b');assert.equal(f.deliveries[0].message.replyToMessageId,null,'message identifier from account A cannot be quoted using account B');
});

test('one role lease revocation cancels its shared pending decision without losing the healthy peer pending source',async t=>{
  const f=await fixture(t,{run:request=>request.tools.no_reply({}),channel:{messageThreshold:1}}),other=f.book.createCharacter({name:'Healthy peer'});f.book.updateCharacter(other.id,{accounts:[{channel:'onebot',platform:'qq',accountId:'account-b',userId:'bot-b'}]});const conv=f.create({participantIds:['aiko',other.id]}),held=f.hold(),entered=deferred();
  f.setChoose(async(payload,count)=>{if(count===1){entered.resolve(payload);await held.promise;}return payload.candidates.map(candidate=>candidate.characterId);});await f.ingest(conv,'shared-source');await f.advance(0);await entered.promise;f.rotateLease('aiko');f.book.revokeToolPermissions({characterId:'aiko',conversationId:conv.id});await io();held.resolve();await eventually(()=>f.calls.length===1,'healthy peer source was lost after cancellation');await complete(f,conv);
  assert.equal(f.calls[0].character.id,other.id);assert.equal(f.decisions.length,2);const retry=JSON.parse(f.decisions[1].messages[1].content);assert.deepEqual(retry.candidates.map(candidate=>candidate.characterId),[other.id]);assert.equal(f.deliveries.length,0);const states=f.rows('SELECT character_id,state FROM group_dispatch WHERE conversation_id=?',conv.id);assert.ok(states.some(row=>row.character_id==='aiko'&&row.state==='cancelled'));assert.ok(states.some(row=>row.character_id===other.id&&row.state==='silent'));
});

test('direct role authority derives only from the real trigger sender and retains its captured account lease',async t=>{
  const f=await fixture(t,{run:async request=>{await assert.rejects(request.tools.recall_memory({query:'background owner must not authorize visitor'}),{code:'permission.denied'});return request.tools.send_message({content:'<dialog>authority preserved</dialog>',terminate:true});}}),conv=f.create();await f.ingest(conv,'owner-background',{sender:{id:'owner',name:'Owner'}});const pending=f.ingest(conv,'visitor-direct',{mentionIds:['aiko']});await io();await f.advance(5000);await pending;
  assert.equal(f.calls[0].authority.isOwner,false);assert.equal(f.calls[0].authority.sender.id,'visitor');assert.equal(f.deliveries[0].replyLease.generation,'1');assert.equal(f.deliveries[0].replyLease.characterId,'aiko');assert.equal(f.deliveries[0].replyLease.conversationId,conv.id);assert.match(f.calls[0].inputPrompt,/owner-background/);
});

test('scheduler state and safe role thought projections stay local, scoped and separate from group message history',async t=>{
  const f=await fixture(t),conv=f.create(),before=f.book.snapshot().messages.length,pending=f.ingest(conv,'private-source',{text:'SECRET_SOURCE_BODY must not be projected as thought',mentionIds:['aiko']});await pending;const state=f.state(conv);assert.equal(state.watchers.length,1);const thoughts=f.book.snapshot().schedulerThoughts.filter(item=>item.sourceConversationId===conv.id);
  assert.ok(thoughts.length);assert.ok(thoughts.every(item=>item.characterId==='aiko'&&item.targetConversationId==='welcome'));assert.doesNotMatch(JSON.stringify(thoughts),/SECRET_SOURCE_BODY|<analysis>|rawAnalysis/);assert.equal(f.book.snapshot().messages.length,before+2);assert.equal(f.deliveries.length,1);
});

test('desktop direct messages remain immediate and independent from the Channel debounce clock',async t=>{
  const f=await fixture(t,{run:request=>request.tools.send_message({content:'<dialog>desktop unaffected</dialog>',terminate:true})});const result=await f.book.sendMessage({conversationId:'welcome',text:'desktop immediate'});assert.equal(result.runs[0].status,'completed');assert.equal(f.calls.length,1);assert.equal(f.calls[0].conversation.channel,'desktop');assert.equal(f.book.snapshot().channelScheduler.length,0);assert.equal(f.deliveries.length,0);
});


test('one turn quotes only its original wake once across concurrent tool tasks and semantic bubbles',async t=>{
 const f=await fixture(t,{channel:{directDebounceMs:0},run:async request=>{await Promise.all([request.tools.send_message({content:'<dialog>first</dialog><dialog>second</dialog>',terminate:false,replyToMessageId:'foreign'}),request.tools.send_message({content:'<dialog>third</dialog>',terminate:true,replyToMessageId:'foreign'})]);return {};}}),conv=f.create();
 const result=await f.ingest(conv,'original',{mentionIds:['aiko']});await complete(f,conv);assert.equal(result.runs.length,1);assert.equal(f.deliveries.length,3);assert.deepEqual(f.deliveries.map(d=>d.message.replyToMessageId).filter(Boolean),[f.message(conv,'original').id]);
 await f.ingest(conv,'next-turn',{mentionIds:['aiko']});await complete(f,conv);assert.equal(f.deliveries.length,6);assert.deepEqual(f.deliveries.slice(3).map(d=>d.message.replyToMessageId).filter(Boolean),[f.message(conv,'next-turn').id]);
});
test('uncertain first delivery retains the quote slot across another send in the same turn',async t=>{
 let count=0;const f=await fixture(t,{channel:{directDebounceMs:0},send:async()=>{if(++count===1)throw Object.assign(Error('unknown fixture'),{deliveryUncertain:true});return {ok:true,status:'completed',messageId:'fixture-'+count};},run:async request=>{await request.tools.send_message({content:'<dialog>one</dialog>',terminate:false});await request.tools.send_message({content:'<dialog>two</dialog>',terminate:false});return {};}}),conv=f.create();
 await f.ingest(conv,'uncertain',{mentionIds:['aiko']});await complete(f,conv);assert.equal(f.deliveries.length,2);assert.equal(f.deliveries[0].message.replyToMessageId,f.message(conv,'uncertain').id);assert.equal(f.deliveries[1].message.replyToMessageId,null);
});
test('quote disabled preserves every outgoing semantic bubble without any automatic reference',async t=>{
 const f=await fixture(t,{channel:{directDebounceMs:0},run:request=>request.tools.send_message({content:'<dialog>one</dialog><dialog>two</dialog>',terminate:true})}),conv=f.create();f.book.updateCharacter('aiko',{replyToTrigger:false});await f.ingest(conv,'unquoted',{mentionIds:['aiko']});await complete(f,conv);assert.equal(f.deliveries.length,2);assert.ok(f.deliveries.every(d=>d.message.replyToMessageId===null));
});

test('ordinary private Channel reply ignores model quote redirection for every bubble',async t=>{
 const f=await fixture(t,{run:request=>request.tools.send_message({content:'<dialog>one</dialog><dialog>two</dialog>',terminate:true,replyToMessageId:'foreign'})}),conv=f.create({kind:'direct',channelTarget:{platform:'qq',accountId:'account-a',kind:'private',targetId:'qq:private:1234',externalTargetId:'1234'}});await f.ingest(conv,'private-trigger');await complete(f,conv);assert.equal(f.deliveries.length,2);assert.deepEqual(f.deliveries.map(d=>d.message.replyToMessageId),[null,null]);
});
test('replying to a quoted human message anchors the triggering event rather than its quoted parent',async t=>{
 const f=await fixture(t,{channel:{directDebounceMs:0}}),conv=f.create();await f.ingest(conv,'parent');const parent=f.message(conv,'parent');await f.ingest(conv,'real-trigger',{mentionIds:['aiko'],replyToMessageId:parent.id});await complete(f,conv);assert.equal(f.deliveries.length,1);assert.equal(f.deliveries[0].message.replyToMessageId,f.message(conv,'real-trigger').id);
});

test('known failed dispatch consumes its persisted reference claim without repeating it on another tool call',async t=>{
 let count=0;const f=await fixture(t,{channel:{directDebounceMs:0},send:async()=>{if(++count===1)throw Object.assign(Error('definite fixture failure'),{code:'CHANNEL_SEND_FAILED'});return {ok:true,status:'completed',messageId:'fixture-'+count};},run:async request=>{await request.tools.send_message({content:'<dialog>one</dialog>',terminate:false});await request.tools.send_message({content:'<dialog>two</dialog>',terminate:false});return {};}}),conv=f.create();await f.ingest(conv,'failed-claim',{mentionIds:['aiko']});await complete(f,conv);assert.equal(f.deliveries.length,2);assert.equal(f.deliveries[0].message.replyToMessageId,f.message(conv,'failed-claim').id);assert.equal(f.deliveries[1].message.replyToMessageId,null);
});
test('pre-admission invalid content does not consume a quote and duplicate tool keys do not quote again',async t=>{
 const f=await fixture(t,{channel:{directDebounceMs:0},run:async request=>{await assert.rejects(request.tools.send_message({content:'<dialog>missing closing tag',terminate:false}));const args={content:'<dialog>valid</dialog>',terminate:true,idempotencyKey:'same'};await Promise.all([request.tools.send_message(args),request.tools.send_message(args)]);return {};}}),conv=f.create();await f.ingest(conv,'admission',{mentionIds:['aiko']});await complete(f,conv);assert.equal(f.deliveries.length,1);assert.equal(f.deliveries[0].message.replyToMessageId,f.message(conv,'admission').id);
});

test('positive ambient participation without a verified quote source never quotes the newest batch message', async t => {
 const f = await fixture(t, {
  choose: payload => payload.candidates.map(candidate => candidate.characterId),
  channel: { messageThreshold: 2 },
 });
 const conv = f.create();
 await f.ingest(conv, 'weather-request', { text: 'What is the weather?' });
 await f.ingest(conv, 'unrelated-later-message', { text: 'An unrelated topic', sender: { id: 'other', name: 'Other' } });
 await f.advance(0);
 await complete(f, conv);
 assert.equal(f.calls.length, 1);
 assert.equal(f.deliveries.length, 1);
 assert.equal(f.deliveries[0].message.replyToMessageId, null);
 const group = JSON.parse(f.calls[0].inputPrompt.match(/<suna_channel_group>\n(.*?)\n<\/suna_channel_group>/s)[1]);
 assert.equal(group.replyAnchorId,null);
 assert.equal(group.triggerMessageId,null);
 assert.equal(group.latestBatchMessageId,f.message(conv,'unrelated-later-message').id);
});

test('a verified ambient request stays the single quote across tool wait, newer arrivals and multiple sends', async t => {
 const entered = deferred();
 let weatherId, foreignId;
 const f = await fixture(t, {
  choose: payload => payload.candidates.map(candidate => candidate.characterId),
  replySource: (_payload, candidate) => candidate.sourceIds.includes(weatherId) ? weatherId : null,
  channel: { messageThreshold: 15 },
  run: async request => {
   await request.tools.send_message({ content: '<dialog>I will check the weather</dialog>', replyToMessageId: foreignId });
   entered.resolve();
   await toolWait.promise;
   await Promise.all([
    request.tools.send_message({ content: '<dialog>Weather result</dialog>', replyToMessageId: foreignId }),
    request.tools.send_message({ content: '<dialog>Additional result</dialog>', replyToMessageId: 'arbitrary-platform-id' }),
   ]);
  },
 });
 const toolWait = f.hold(), conv = f.create();
 await f.ingest(conv, 'weather-request', { text: 'Could you check the weather?' });
 weatherId = f.message(conv, 'weather-request').id;
 for(let index=2;index<=13;index++)await f.ingest(conv,'group-talk-'+index);
 await f.ingest(conv,'addressed-to-other',{text:'@another about an earlier topic',replyToMessageId:f.message(conv,'group-talk-2').id});
 await f.ingest(conv, 'unrelated-later-message', { text: 'An unrelated topic', sender: { id: 'other', name: 'Other' } });
 foreignId = f.message(conv, 'unrelated-later-message').id;
 await f.advance(0);
 await entered.promise;
 await eventually(()=>f.deliveries.length===1);
 assert.equal(f.deliveries[0].message.replyToMessageId,weatherId);
 await f.ingest(conv, 'arrived-during-search', { sender: { id: 'waiting-other', name: 'Another person' } });
 toolWait.resolve();
 await complete(f, conv);
 assert.equal(f.calls.length, 1);
 assert.equal(f.deliveries.length, 3);
 assert.deepEqual(f.deliveries.map(delivery => delivery.message.replyToMessageId).filter(Boolean), [weatherId]);
 assert.equal(runs(f, conv)[0].replyAnchorId, weatherId);
 const group = JSON.parse(f.calls[0].inputPrompt.match(/<suna_channel_group>\n(.*?)\n<\/suna_channel_group>/s)[1]);
 assert.equal(JSON.parse(f.decisions[0].messages[1].content).candidates[0].sourceIds.length,15);
 assert.equal(group.triggerMessageId, weatherId);
 assert.equal(group.latestBatchMessageId, foreignId);
 assert.equal(group.replyAnchorId, weatherId);
});

test('ambient quote candidates outside the admitted account or current decision sources do not stop delivery', async t => {
 for(const scenario of ['wrong-account','history-only','null','platform-id'])await t.test(scenario,async t=>{
  let supplied;
  const f = await fixture(t, {
   choose: payload => payload.candidates.map(candidate => candidate.characterId),
   replySource: () => supplied,
   channel: { messageThreshold: 2 },
  });
  const conv = f.create();
  await f.ingest(conv,'old-context',{dispatch:false});
  await f.ingest(conv,'first-source',scenario==='wrong-account'?{admissionAccountId:'elsewhere',roleEligibility:{aiko:true}}:{});
  supplied = scenario==='wrong-account'?f.message(conv,'first-source').id:
    scenario==='history-only'?f.message(conv,'old-context').id:scenario==='platform-id'?'first-source':null;
  await f.ingest(conv,'second-source',{sender:{id:'other',name:'Other'}});
  await f.advance(0);
  await complete(f,conv);
  assert.equal(f.deliveries.length,1);
  assert.equal(f.deliveries[0].message.replyToMessageId,null);
  assert.equal(runs(f,conv)[0].replyAnchorId,null);
 });
});

test('ambient dispatch keeps the selected old source in a bounded role input when later arrivals pass its frozen watermark',async t=>{
  const entered=deferred();
  const f=await fixture(t,{
    channel:{messageThreshold:12,historyLimit:8},
    choose:async payload=>{entered.resolve(payload);await release.promise;return ['aiko'];},
    replySource:(_payload,candidate)=>candidate.sourceIds[0],
  });
  const release=f.hold(),conv=f.create();
  for(let i=1;i<=12;i++)await f.ingest(conv,'batch-'+i);
  await f.advance(0);
  const payload=await entered.promise,anchor=f.message(conv,'batch-1'),tail=f.message(conv,'batch-12');
  for(let i=1;i<=16;i++)await f.ingest(conv,'late-'+i,{dispatch:false});
  release.resolve();await complete(f,conv);
  assert.equal(f.calls.length,1);
  assert.deepEqual(f.calls[0].messages.map(m=>m.externalId),['batch-1',...Array.from({length:7},(_,i)=>'batch-'+(i+6))]);
  assert.equal(payload.decisionWindow.upperSequence,tail.sequence);
  const role=runs(f,conv)[0];assert.equal(role.inputUpperSequence,tail.sequence);
  assert.equal(role.replyAnchorId,anchor.id);assert.ok(role.triggerIds.includes(anchor.id));
  assert.deepEqual(f.deliveries.map(d=>d.message.replyToMessageId),[anchor.id]);
});


test('custom group templates do not mirror message bodies outside the owned incremental envelope',async t=>{
  const f=await fixture(t,{run:request=>request.tools.no_reply({})}),conv=f.create();
  f.book.publishPrompt({characterId:'aiko',scope:'runtime',name:'user_input',content:'{{recent_messages}} / {{user_input}}'});
  await f.ingest(conv,'UNIQUE_HISTORY_BODY',{dispatch:false});
  const pending=f.ingest(conv,'CURRENT_TRIGGER_BODY',{mentionIds:['aiko']});await io();await f.advance(5000);await pending;await complete(f,conv);
  const input=f.calls[0].inputPrompt,prefix=input.slice(0,input.indexOf('<suna_channel_group>'));
  assert.doesNotMatch(prefix,/UNIQUE_HISTORY_BODY|CURRENT_TRIGGER_BODY/);
  const group=JSON.parse(input.match(/<suna_channel_group>\n(.*?)\n<\/suna_channel_group>/s)[1]);
  assert.equal(group.messages.length,2);assert.equal(new Set(group.messages.map(m=>m.id)).size,2);
  assert.match(input,/UNIQUE_HISTORY_BODY/);assert.match(input,/CURRENT_TRIGGER_BODY/);
});


test('group queued TTUF retains its current task result and deduplicates delivery independently of public history',async t=>{
  const f=await fixture(t,{run:request=>request.tools.no_reply({})}),conv=f.create();
  f.book.publishPrompt({characterId:'aiko',scope:'runtime',name:'user_input',content:'{{recent_messages}} / {{user_input}}'});
  await f.ingest(conv,'PUBLIC_HISTORY_FOR_CALLBACK',{dispatch:false});
  const input={pluginId:'suna-fixture',characterId:'aiko',conversationId:conv.id,content:'UNIQUE_TTUF_RESULT',deliveryId:'group-callback-once',mode:'queue'};
  const receipt=await f.book.sendPluginTTM(input);assert.equal(receipt.appliedMode,'queue');
  await eventually(()=>f.calls.length===1);await complete(f,conv);
  const prompt=f.calls[0].inputPrompt,prefix=prompt.slice(0,prompt.indexOf('<suna_channel_group>'));
  assert.match(prefix,/UNIQUE_TTUF_RESULT/);assert.match(prompt,/PUBLIC_HISTORY_FOR_CALLBACK/);
  assert.equal((await f.book.sendPluginTTM(input)).duplicate,true);assert.equal(f.calls.length,1);
});

test('ambient group requests cannot bind a host directory but a group admin can delegate task-private work',async t=>{
  for(const scenario of ['administrator','member','mixed','private'])await t.test(scenario,async t=>{
    const project=await realpath(await mkdtemp(path.join(tmpdir(),'suna-ambient-project-')));
    t.after(()=>rm(project,{recursive:true,force:true}));
    let foreground,child,accepted;
    const f=await fixture(t,{
      channel:{idleMs:1000,messageThreshold:2},
      choose:payload=>payload.candidates.map(candidate=>candidate.characterId),
      run:async request=>{
        if(request.delegatedTask){
          child=request;
          return request.tools.submit_task_result({text:'fixture directory checked'});
        }
        if(request.route!=='ambient')return request.tools.send_message({content:'已完成',terminate:true});
        foreground=request;
        const args={prompt:'读取目录',callback_msg:'汇报目录',...(scenario==='private'?{}:{project_directory:project})};
        assert.equal(request.hostFilesystemAuthority,undefined);
        assert.doesNotMatch(request.developerPrompt,/mode="host-filesystem(?:-read)?"/);
        assert.equal(request.workspaceOnly,false);
        assert.match(request.prompt,new RegExp('isAdministrator='+String(scenario==='administrator'||scenario==='private')));
        assert.match(request.prompt,/非管理员拒绝所有技术请求/);
        if(scenario==='private'){
          accepted=await request.tools.start_task(args);
          assert.equal(accepted.status,'accepted');
          return accepted;
        }
        assert.equal(request.hostFilesystemAuthority,undefined);
        await assert.rejects(request.tools.start_task(args),{code:'TASK_PROJECT_DENIED'});
        return request.tools.send_message({content:'权限不足',terminate:true});
      },
    });
    const conv=f.create();
    await f.book.start();
    const origin=id=>({sender:{id,name:'Fixture requester'},admissionAccountId:'account-a',
      roleEligibility:{aiko:true},topLevelTextSegments:['读取目录']});
    if(scenario==='mixed')await f.ingest(conv,'ambient-other',origin('visitor'));
    await f.ingest(conv,'ambient-request',origin(scenario==='member'?'visitor':'owner'));
    await f.advance(1000);
    await complete(f,conv);
    assert(foreground);assert.equal(foreground.route,'ambient');
    if(scenario==='private'){
      await eventually(()=>Boolean(child),'authenticated ambient did not start a task-private delegation');
      assert.equal(child.hostFilesystemAuthority,undefined);
      assert.equal(child.workspace,JSON.parse(child.inputPrompt).taskWorkspace);
    }else{
      assert.equal(child,undefined);
      assert.deepEqual(f.rows("SELECT id FROM entities WHERE kind='async-role-task'"),[]);
    }
  });
});
