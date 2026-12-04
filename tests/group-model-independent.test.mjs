import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';

const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const gate=()=>{let resolve;const promise=new Promise(done=>resolve=done);return {resolve,promise};};
async function until(check,label){const end=Date.now()+2000;while(Date.now()<end){if(check())return;await pause(5);}assert.fail(label);}
const decisionSources=input=>{const ids=new Set(input.candidates.flatMap(candidate=>candidate.sourceIds));return input.decisionWindow.messages.filter(message=>ids.has(message.id));};
async function setup(t,decide,{channels={},decisionRetryCount=3}={}){
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'group-independent-')),requests=[],runs=[];
  const workerClient={request:async request=>{
    assert.equal(request.name,'group_scheduler');assert.equal(request.tools,undefined);
    const input=JSON.parse(request.messages[1].content);requests.push({request,input});
    const {result:{characterIds},...response}=await decide(input,requests.length,request);
    return {...response,result:{decisions:characterIds.some(id=>!input.candidates.some(candidate=>candidate.characterId===id))?[]:input.candidates.map(candidate=>({characterId:candidate.characterId,shouldReply:characterIds.includes(candidate.characterId),reason:'isolated decision',resolvedReferences:[],replySourceId:null}))}};
  }};
  const book=createBookService({dataDir,workerClient,channels,runtime:{run:async request=>{runs.push(request);return request.tools.no_reply({reason:'isolated fixture'});}}});
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false},channelGroupScheduler:{enabled:true,idleMs:25,directDebounceMs:0,followupBatches:0,messageThreshold:5,decisionRetryCount}});
  const other=book.createCharacter({name:'Independent fixture'});
  const conv=book.createConversation({kind:'group',channel:'onebot',participantIds:['aiko',other.id],replyEnabled:true,scheduler:{enabled:true},channelTarget:{platform:'qq',kind:'group',accountId:'isolated',targetId:'isolated-group'}});
  const send=(messageId,patch={})=>book.ingestChannelEvent({conversationId:conv.id,messageId,text:messageId,sender:{id:'fixture-human',name:'Fixture'},...patch});
  const rows=()=>{const db=new DatabaseSync(path.join(dataDir,'book.sqlite'),{readOnly:true});try{return db.prepare('SELECT * FROM group_dispatch WHERE conversation_id=?').all(conv.id);}finally{db.close();}};
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  return {book,conv,other,send,rows,requests,runs};
}

test('independent: three candidates share one decision and terminal sources never reenter on duplicates',async t=>{
  const f=await setup(t,async input=>({result:{characterIds:[input.candidates[0].characterId]}}));
  const third=f.book.createCharacter({name:'Third fixture'});f.book.addParticipants(f.conv.id,[third.id]);
  const first=await f.send('shared-one');await f.send('shared-two');
  await until(()=>f.rows().length===6&&f.rows().every(row=>['silent','skipped'].includes(row.state)),'all three candidates must consume both sources');
  assert.equal(f.requests.length,1);assert.equal(f.requests[0].input.candidates.length,3);assert.equal(f.runs.length,1);
  assert.equal(f.rows().filter(row=>row.source_id===first.message.id).length,3);
  await f.send('shared-one');await f.send('shared-two');await pause(90);
  assert.equal(f.requests.length,1);assert.equal(f.runs.length,1);
});

test('independent: frozen batch progresses while new ambient messages continue arriving',async t=>{
  const first=gate();t.after(()=>first.resolve({result:{characterIds:[]}}));
  const f=await setup(t,async(input,n)=>n===1?first.promise:{result:{characterIds:[]}});
  const initial=await f.send('frozen');await until(()=>f.requests.length===1,'initial decision');
  let producing=true;
  const stream=(async()=>{for(let i=0;i<35;i++){await f.send(`continuous-${i}`);await pause(8);}producing=false;})();
  await pause(40);assert.equal(f.requests[0].request.signal.aborted,false);
  first.resolve({result:{characterIds:['aiko']}});
  await until(()=>f.runs.length===1&&f.requests.length>=2,'must advance without waiting for traffic to end');
  assert.equal(producing,true);assert.equal(f.runs[0].messages.some(m=>m.id===initial.message.id),true);
  assert.equal(decisionSources(f.requests[0].input).length,1);
  assert.equal(f.requests.slice(1).some(r=>decisionSources(r.input).some(m=>m.id===initial.message.id)),false);
  await stream;
});

test('independent: direct claim preempts one role while remaining candidate keeps old source exactly once',async t=>{
  const first=gate();t.after(()=>first.resolve({result:{characterIds:['aiko']}}));
  const f=await setup(t,async(input,n)=>n===1?first.promise:{result:{characterIds:[]}});
  const old=await f.send('before-direct');await until(()=>f.requests.length===1,'blocked decision');
  const direct=await f.send('direct-aiko',{mentionIds:['aiko']});
  assert.equal(f.runs.length,1);assert.equal(f.runs[0].route,'direct');assert.equal(f.requests[0].request.signal.aborted,true);
  assert.deepEqual(direct.runs[0].triggerIds,[direct.message.id]);
  assert(f.runs[0].messages.some(message=>message.id===old.message.id));
  first.resolve({result:{characterIds:['aiko']}});
  await until(()=>f.rows().every(row=>['silent','skipped','cancelled'].includes(row.state)),'remaining candidate consumes old sources');
  assert.equal(f.runs.length,1);assert.equal(f.requests.length,2);
  assert.equal(f.requests[1].input.candidates.some(c=>c.characterId==='aiko'),false);
  const oldRows=f.rows().filter(row=>row.source_id===old.message.id);
  assert.equal(oldRows.length,2);assert.equal(new Set(oldRows.map(row=>row.character_id)).size,2);
  assert.equal(oldRows.find(row=>row.character_id==='aiko').state,'cancelled');
  assert.equal(oldRows.find(row=>row.character_id===f.other.id).state,'skipped');
});

for(const invalid of [false,true])test(`independent: ${invalid?'invalid':'empty'} result is terminal and absent from the next batch`,async t=>{
  const f=await setup(t,async(input,n)=>({result:{characterIds:invalid&&n===1?['not-a-candidate']:[]}}),{decisionRetryCount:0});
  const first=await f.send('terminal');await until(()=>f.rows().length===2&&f.rows().every(row=>['failed','skipped'].includes(row.state)),'terminal decision');
  assert.equal(f.runs.length,0);assert.equal(f.requests.length,1);
  if(invalid){const c=f.book.snapshot().conversations.find(c=>c.id===f.conv.id);assert.equal(c.lastRunStatus,'failed');assert.ok(c.lastError);}
  await f.send('terminal');await pause(85);assert.equal(f.requests.length,1);
  await f.send('fresh');await until(()=>f.requests.length===2&&f.rows().length===4,'next batch');
  assert.equal(decisionSources(f.requests[1].input).some(m=>m.id===first.message.id),false);
  assert.equal(f.runs.length,0);
});

test('independent: disabling then reenabling ambient never resurrects a late decision',async t=>{
  const first=gate();t.after(()=>first.resolve({result:{characterIds:['aiko']}}));
  const f=await setup(t,async(input,n)=>n===1?first.promise:{result:{characterIds:[]}});
  const old=await f.send('before-disable');await until(()=>f.requests.length===1,'decision started');
  f.book.updateConversation(f.conv.id,{scheduler:{enabled:false}});
  f.book.updateConversation(f.conv.id,{scheduler:{enabled:true}});
  first.resolve({result:{characterIds:['aiko']}});await pause(85);
  assert.equal(f.runs.length,0);assert.equal(f.requests.length,1);
  assert.ok(f.rows().filter(row=>row.source_id===old.message.id).every(row=>row.state==='cancelled'));
  await f.send('after-reenable');await until(()=>f.requests.length===2,'new source may decide');
  assert.equal(decisionSources(f.requests[1].input).some(m=>m.id===old.message.id),false);
});

test('independent: old account lease cannot be upgraded by a positive late decision',async t=>{
  let revision=1;const first=gate();t.after(()=>first.resolve({result:{characterIds:['aiko']}}));
  const f=await setup(t,async(input,n)=>n===1?first.promise:{result:{characterIds:[]}}, {channels:{replyLease:()=>({revision}),canReply:({replyLease})=>replyLease===undefined||replyLease.revision===revision}});
  const old=await f.send('old-lease');await until(()=>f.requests.length===1,'old lease decision');
  revision=2;first.resolve({result:{characterIds:['aiko']}});await pause(85);
  assert.equal(f.runs.length,0);assert.equal(f.requests.length,1);
  assert.ok(f.rows().filter(row=>row.source_id===old.message.id).every(row=>row.state==='cancelled'));
  await f.send('new-lease');await until(()=>f.requests.length===2,'new lease admits only new source');
  assert.equal(decisionSources(f.requests[1].input).some(m=>m.id===old.message.id),false);
});
