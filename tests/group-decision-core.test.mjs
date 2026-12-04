import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const decisionSources=payload=>{if(!payload.decisionWindow)return payload.sourceMessages;const ids=new Set(payload.candidates.flatMap(candidate=>candidate.sourceIds));return payload.decisionWindow.messages.filter(message=>ids.has(message.id));};
// Preserve existing selection/invalid-selection scenarios while speaking the
// new Channel protocol. Desktop fixtures retain their original response.
function decisionResponse(input,response){
  if(!input.decisionWindow||!Array.isArray(response?.result?.characterIds))return response;
  const selected=response.result.characterIds,candidateIds=new Set(input.candidates.map(candidate=>candidate.characterId));
  return {...response,result:{decisions:[...input.candidates.map(candidate=>({characterId:candidate.characterId,shouldReply:selected.includes(candidate.characterId),reason:'isolated decision',resolvedReferences:[],replySourceId:selected.includes(candidate.characterId)?candidate.sourceIds.at(-1):null})),...selected.filter(id=>!candidateIds.has(id)).map(characterId=>({characterId,shouldReply:true,reason:'isolated invalid candidate',resolvedReferences:[]}))]}};
}
async function until(check){const end=Date.now()+2200;while(Date.now()<end){if(check())return;await wait(5);}assert.fail('condition not reached');}
async function fixture(t,{decide,workerClient,channels={},run,retryCount}={}){
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-group-decision-')),decisions=[],runs=[];
  const client=workerClient??{request:async request=>{assert.equal(request.name,'group_scheduler');const input=JSON.parse(request.messages[1].content);decisions.push({request,input});return decisionResponse(input,decide?await decide(request,input,decisions.length):{result:{characterIds:input.candidates.map(candidate=>candidate.characterId)}});}};
  const book=createBookService({dataDir,workerClient:client,runtime:{run:async request=>{runs.push(request);return run?run(request):request.tools.no_reply({});}},channels});
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:true,idleMs:20,maxWaitMs:60},channelGroupScheduler:{enabled:true,idleMs:20,directDebounceMs:0,followupBatches:0,characterMessages:true,messageThreshold:1000,...(retryCount===undefined?{}:{decisionRetryCount:retryCount})}});
  const other=book.createCharacter({name:'角色乙'});
  let sequence=0;
  const group=(patch={})=>book.createConversation({kind:'group',channel:'onebot',title:'群判断测试',participantIds:['aiko',other.id],replyEnabled:true,scheduler:{enabled:true},channelTarget:{platform:'qq',accountId:'fake',kind:'group',targetId:`group-${++sequence}`},...patch});
  const incoming=(c,id,patch={})=>book.ingestChannelEvent({conversationId:c.id,messageId:id,text:id,sender:{id:'human',name:'访客'},...patch});
  const states=c=>book.snapshot().runs.filter(run=>run.conversationId===c.id);
  const rows=c=>{const db=new DatabaseSync(path.join(dataDir,'book.sqlite'));try{return db.prepare('SELECT * FROM group_dispatch WHERE conversation_id=?').all(c.id);}finally{db.close();}};
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  return {book,group,incoming,states,rows,decisions,runs,other};
}

test('two roles and two ambient messages share one decision; only its candidate subset starts DSH',async t=>{
  const f=await fixture(t,{decide:async()=>({result:{characterIds:['aiko']}})}),c=f.group();
  const one=await f.incoming(c,'one'),two=await f.incoming(c,'two');
  await until(()=>f.states(c).length===2&&f.states(c).every(run=>['silent','skipped'].includes(run.status)));
  assert.equal(f.decisions.length,1);assert.equal(f.runs.length,1);assert.equal(f.runs[0].character.id,'aiko');
  assert.deepEqual(new Set(decisionSources(f.decisions[0].input).map(message=>message.id)),new Set([one.message.id,two.message.id]));
  assert(f.runs[0].inputPrompt.includes('one'));assert(f.runs[0].inputPrompt.includes('two'));
  assert.equal(f.rows(c).filter(row=>row.state==='skipped').length,2);
  await f.incoming(c,'one');await wait(50);assert.equal(f.decisions.length,1);
});

test('selected roles bind to their real consumed trigger while their latest public reply context may contain a self echo',async t=>{
  const releaseRuns=deferred();t.after(()=>releaseRuns.resolve());
  const f=await fixture(t,{channels:{send:async({message})=>({ok:true,messageId:'fixture-'+message.id,accountId:'fake'})},run:async request=>{
    if(request.messages.at(-1).sender.type==='human'){await request.tools.send_message({text:`reply ${request.character.id}`});await releaseRuns.promise;}
    else return request.tools.no_reply({});
  }}),c=f.group();
  await f.incoming(c,'human');
  // Hold the first batch until both replies are pending. Role queues may then
  // release at different times; per-source uniqueness must hold either way.
  // Deterministic scheduler tests cover coalescing simultaneously ready peers.
  await until(()=>{const pending=f.book.snapshot().pending.filter(job=>job.conversationId===c.id);return f.book.snapshot().messages.filter(message=>message.conversationId===c.id&&message.sender.type==='character').length===2&&pending.length===2&&pending.every(job=>job.waitingForRun);});
  assert.equal(f.decisions.length,1);releaseRuns.resolve();
  await until(()=>f.runs.length>=4&&f.states(c).every(run=>!['queued','running'].includes(run.status)));
  assert.equal(f.runs.length,4);
  const judged=f.decisions.flatMap(decision=>decision.input.candidates.flatMap(candidate=>candidate.sourceIds.map(source=>JSON.stringify([candidate.characterId,source]))));
  assert.equal(judged.length,4);assert.equal(new Set(judged).size,4);
  const all=f.book.snapshot().messages;
  for(const request of f.runs){
    const match=request.inputPrompt.match(/<suna_channel_group>\n([\s\S]*?)\n<\/suna_channel_group>/);assert(match);
    const triggerId=JSON.parse(match[1]).triggerMessageId,trigger=all.find(message=>message.id===triggerId);
    assert(trigger);assert.notEqual(trigger.sender.id,request.character.id,'last visible speaker is context, not trigger authority');
    const run=f.states(c).find(run=>run.characterId===request.character.id&&run.triggerId===triggerId);
    assert(run);assert.equal(run.inputUpperSequence,Math.max(...request.messages.map(message=>message.sequence)));
    assert(run.triggerIds.every(sourceId=>all.find(message=>message.id===sourceId).sequence<=run.inputUpperSequence));
  }
});

test('empty selection consumes only this frozen batch; a new message can start a later decision',async t=>{
  const f=await fixture(t,{decide:async()=>({result:{characterIds:[]}})}),c=f.group();
  await f.incoming(c,'first');await until(()=>f.states(c).length===2);
  assert(f.states(c).every(run=>run.code==='GROUP_DECISION_SILENT'));assert.equal(f.runs.length,0);
  await f.incoming(c,'second');await until(()=>f.decisions.length===2&&f.states(c).length===4);
  assert.equal(decisionSources(f.decisions[1].input).length,1);
});

test('invalid output fails the batch visibly and direct requests still run without another decision',async t=>{
  // This case checks the terminal error state and direct bypass, not retry policy.
  const f=await fixture(t,{retryCount:0,decide:async()=>({result:{characterIds:['invented']}})}),c=f.group();
  await f.incoming(c,'ambient');await until(()=>f.states(c).length===2);
  assert(f.states(c).every(run=>run.status==='failed'&&run.stage==='group_scheduler'&&run.groupDecisionId));assert.equal(f.runs.length,0);
  const view=f.book.snapshot().conversations.find(conv=>conv.id===c.id);assert.equal(view.lastRunStatus,'failed');assert(view.lastError);
  await f.incoming(c,'direct',{mentionIds:['aiko',f.other.id]});assert.equal(f.runs.length,2);assert.equal(f.decisions.length,1);
  assert(f.runs.every(run=>run.route==='direct'));
});

test('a single-role direct mention invalidates the old selection while only unaddressed roles retain pending ambient sources',async t=>{
  const gate=deferred();t.after(()=>gate.resolve({result:{characterIds:['aiko']}}));
  const f=await fixture(t,{decide:async(_request,_input,number)=>number===1?gate.promise:{result:{characterIds:[]}}}),c=f.group();
  const old=await f.incoming(c,'old');await until(()=>f.decisions.length===1);
  const direct=await f.incoming(c,'target-aiko',{mentionIds:['aiko']});
  assert.equal(f.runs.length,1);assert.equal(f.runs[0].route,'direct');assert.deepEqual(direct.runs[0].triggerIds,[direct.message.id]);
  assert(f.runs[0].messages.some(message=>message.id===old.message.id));
  assert.equal(f.rows(c).find(row=>row.character_id==='aiko'&&row.source_id===old.message.id).state,'cancelled');
  await until(()=>f.decisions.length===2&&f.states(c).length===2);
  assert.deepEqual(f.decisions[1].input.candidates.map(role=>role.characterId),[f.other.id]);
  assert.deepEqual(new Set(decisionSources(f.decisions[1].input).map(message=>message.id)),new Set([old.message.id]));
  gate.resolve({result:{characterIds:['aiko',f.other.id]}});await wait(30);assert.equal(f.runs.length,1);
});

test('a later successful silent decision clears a prior decision error without producing fake runtime usage',async t=>{
  // Make the first batch fail once; only a new message may clear that error.
  const f=await fixture(t,{retryCount:0,decide:async(_request,_input,number)=>{if(number===1)throw Object.assign(new Error('model unavailable'),{code:'MODEL_NOT_CONFIGURED'});return {result:{characterIds:[]}};}}),c=f.group();
  await f.incoming(c,'failure');await until(()=>f.states(c).length===2);
  assert(f.book.snapshot().conversations.find(conv=>conv.id===c.id).lastError);
  await f.incoming(c,'silent');await until(()=>f.states(c).length===4);
  const view=f.book.snapshot().conversations.find(conv=>conv.id===c.id);assert.equal(view.lastError,null);assert.equal(view.lastRunStatus,'skipped');
  const telemetry=f.book.getConversationObservability({conversationId:c.id});assert.equal(telemetry.items.filter(record=>record.category==='runtime-loop').length,0);assert.equal(f.runs.length,0);
});

test('no Client connection fails ambient with a real error; explicitly directed roles bypass the gate',async t=>{
  // Isolate unavailable-Client reporting and direct bypass from retry backoff.
  const f=await fixture(t,{retryCount:0,workerClient:{}}),c=f.group();await f.incoming(c,'ambient');
  await until(()=>f.states(c).length===2);assert(f.states(c).every(run=>run.code==='GROUP_DECISION_UNAVAILABLE'));assert.equal(f.runs.length,0);
  await f.incoming(c,'direct',{mentionIds:['aiko',f.other.id]});assert.equal(f.runs.length,2);
});

test('a direct mention interrupts a slow decision without waiting and retires the addressed roles’ pending ambient sources',async t=>{
  const gate=deferred();t.after(()=>gate.resolve({result:{characterIds:['aiko']}}));
  const f=await fixture(t,{decide:async(_request,_input,number)=>number===1?gate.promise:{result:{characterIds:[]}}}),c=f.group();
  const old=await f.incoming(c,'old');await until(()=>f.decisions.length===1);
  const direct=await f.incoming(c,'direct',{mentionIds:['aiko',f.other.id]});
  assert.equal(f.runs.length,2);assert.equal(f.decisions[0].request.signal.aborted,true);
  for(const run of direct.runs)assert.deepEqual(run.triggerIds,[direct.message.id]);
  assert(f.runs.every(request=>request.messages.some(message=>message.id===old.message.id)));
  gate.resolve({result:{characterIds:['aiko']}});await wait(50);
  assert.equal(f.runs.length,2);assert.equal(f.rows(c).length,4);
  assert(f.rows(c).every(row=>row.state===(row.source_id===old.message.id?'cancelled':'silent')));
});

test('new ambient traffic preserves the inflight decision window while selected replies keep that same history boundary and freeze later arrivals',async t=>{
  const gate=deferred(),runtimeGate=deferred(),runtimeEntered=deferred();let entered=false;t.after(()=>{gate.resolve({result:{characterIds:['aiko']}});runtimeGate.resolve();});
  const f=await fixture(t,{decide:async(_request,input,number)=>number===1?gate.promise:{result:{characterIds:input.candidates.map(candidate=>candidate.characterId)}},run:async request=>{if(!entered){entered=true;runtimeEntered.resolve(request);await runtimeGate.promise;}return request.tools.no_reply({});}}),c=f.group();
  await f.incoming(c,'frozen');await until(()=>f.decisions.length===1);
  for(let i=0;i<6;i++){await f.incoming(c,`new-${i}`);await wait(12);}
  assert.equal(f.decisions.length,1);assert.equal(f.decisions[0].request.signal.aborted,false);
  assert.doesNotMatch(f.decisions[0].request.messages[1].content,/new-0|new-5/,'the worker decision keeps its own pre-arrival watermark');
  gate.resolve({result:{characterIds:['aiko']}});
  const active=await runtimeEntered.promise;
  assert.doesNotMatch(active.inputPrompt,/new-[0-5]/);
  assert(active.messages.every(message=>message.sequence<=f.decisions[0].input.decisionWindow.upperSequence));
  await f.incoming(c,'after-current-runtime-dispatch',{dispatch:false});
  assert.doesNotMatch(active.inputPrompt,/after-current-runtime-dispatch/);assert.equal(active.messages.some(message=>message.text==='after-current-runtime-dispatch'),false);
  runtimeGate.resolve();
  await until(()=>f.runs.length===3&&f.decisions.length===2);
  assert(f.runs[0].inputPrompt.includes('frozen'));assert(f.runs.slice(1).every(request=>request.inputPrompt.includes('new-0')));
  assert.equal(decisionSources(f.decisions[0].input).length,1);assert.equal(decisionSources(f.decisions[1].input).length,6);
});

test('two groups decide independently while one uncooperative Client is blocked',async t=>{
  const gate=deferred();t.after(()=>gate.resolve({result:{characterIds:[]}}));let slow;
  const f=await fixture(t,{decide:async(_request,input)=>input.conversationId===slow?gate.promise:{result:{characterIds:['aiko']}}}),a=f.group(),b=f.group();slow=a.id;
  await f.incoming(a,'slow');await until(()=>f.decisions.length===1);await f.incoming(b,'fast');
  await until(()=>f.runs.length===1);assert.equal(f.runs[0].conversation.id,b.id);assert.equal(f.decisions.length,2);
  f.book.cancelConversation(a.id);gate.resolve({result:{characterIds:['aiko']}});await wait(30);assert.equal(f.runs.length,1);
});

test('turning ambient off aborts the gate and a late positive answer never revives consumed sources',async t=>{
  const gate=deferred();t.after(()=>gate.resolve({result:{characterIds:['aiko']}}));
  const f=await fixture(t,{decide:async()=>gate.promise}),c=f.group();await f.incoming(c,'old');await until(()=>f.decisions.length===1);
  f.book.updateConversation(c.id,{scheduler:{enabled:false}});assert.equal(f.decisions[0].request.signal.aborted,true);
  f.book.updateConversation(c.id,{scheduler:{enabled:true}});gate.resolve({result:{characterIds:['aiko']}});await wait(50);
  assert.equal(f.runs.length,0);assert.equal(f.decisions.length,1);assert(f.rows(c).every(row=>row.state==='cancelled'));
});

test('policy changes and membership additions invalidate an old selection and restore pending sources',async t=>{
  const gate=deferred();t.after(()=>gate.resolve({result:{characterIds:['aiko']}}));
  const f=await fixture(t,{decide:async(_request,_input,number)=>number===1?gate.promise:{result:{characterIds:[]}}}),c=f.group();await f.incoming(c,'old');await until(()=>f.decisions.length===1);
  f.book.updateConversation(c.id,{scheduler:{cooldownMs:5}});assert.equal(f.decisions[0].request.signal.aborted,true);
  const third=f.book.createCharacter({name:'第三角色'});f.book.addParticipants(c.id,[third.id]);
  gate.resolve({result:{characterIds:['aiko']}});await until(()=>f.decisions.length===2&&f.states(c).length===2);
  assert.equal(f.runs.length,0);assert(f.states(c).every(run=>run.code==='GROUP_DECISION_SILENT'));
});

test('an expired candidate lease cannot start DSH and valid candidates requeue without adopting the stale result',async t=>{
  let permitted=true;const gate=deferred();t.after(()=>gate.resolve({result:{characterIds:['aiko']}}));
  const f=await fixture(t,{channels:{canReply:({character})=>character.id!=='aiko'||permitted},decide:async(_request,input,number)=>number===1?gate.promise:{result:{characterIds:input.candidates.map(candidate=>candidate.characterId)}}}),c=f.group();
  await f.incoming(c,'old');await until(()=>f.decisions.length===1);permitted=false;gate.resolve({result:{characterIds:['aiko']}});
  await until(()=>f.runs.length===1);assert.equal(f.runs[0].character.id,f.other.id);assert.equal(f.decisions.length,2);assert(f.rows(c).some(row=>row.character_id==='aiko'&&row.state==='cancelled'));
});

test('published global scheduler Worker reaches Book Channel batches; drafts stay inactive',async t=>{
 const f=await fixture(t,{decide:async()=>({result:{characterIds:[]}})}),row=f.book.snapshot().prompts.find(p=>p.scope==='worker'&&p.name==='group_scheduler');const content=JSON.stringify({messages:[{role:'system',content:'PUBLISHED_SCHEDULER_SENTINEL'}],response_format:{type:'json_object'}});const draft=f.book.savePromptDraft({scope:'worker',name:'group_scheduler',content,expectedVersion:row.version});const c=f.group();await f.incoming(c,'before publish');await until(()=>f.decisions.length===1);assert(!JSON.stringify(f.decisions[0]).includes('PUBLISHED_SCHEDULER_SENTINEL'));f.book.publishPrompt({scope:'worker',name:'group_scheduler',content,expectedRevision:row.revision,expectedVersion:draft.version});await f.incoming(c,'after publish');await until(()=>f.decisions.length===2);assert(JSON.stringify(f.decisions[1]).includes('PUBLISHED_SCHEDULER_SENTINEL'));
});
for(const publish of [false,true])test(`scheduler ${publish?'publication invalidates':'draft preserves'} an in-flight published judgment`,async t=>{
 const gate=deferred();t.after(()=>gate.resolve());let count=0;const f=await fixture(t,{decide:async()=>{count++;if(count===1){await gate.promise;return {result:{characterIds:['aiko']}}}return {result:{characterIds:[]}}}}),c=f.group();await f.incoming(c,'held judgment');await until(()=>f.decisions.length===1);
 const row=f.book.snapshot().prompts.find(p=>p.scope==='worker'&&p.name==='group_scheduler'),content=JSON.stringify({messages:[{role:'system',content:'NEXT_PUBLISHED_GUIDANCE'}],response_format:{type:'json_object'}}),draft=f.book.savePromptDraft({scope:'worker',name:'group_scheduler',content,expectedVersion:row.version});if(publish)f.book.publishPrompt({scope:'worker',name:'group_scheduler',content,expectedRevision:row.revision,expectedVersion:draft.version});gate.resolve();if(publish){await until(()=>f.decisions.length===2);assert.equal(f.runs.length,0)}else{await until(()=>f.runs.length===1);assert.equal(f.decisions.length,1)}
});
