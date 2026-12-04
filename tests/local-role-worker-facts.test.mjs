import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {DatabaseSync,backup} from 'node:sqlite';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {a2aContextMessages,a2aTransportMessages,boundedA2aFacts,withA2aRecentMessages} from '../src/core/local-role-xml.mjs';
import {createLocalRoleRecords,withA2aWorkerFacts} from '../src/core/local-role-records.mjs';
import {createLocalRolePeers} from '../src/core/local-role-peer.mjs';
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const wait=async fn=>{const end=Date.now()+8000;while(!fn()){if(Date.now()>end)throw Error('recipient fixture timeout');await new Promise(r=>setTimeout(r,5));}};
const markers=(book,conv)=>book.snapshot().messages.filter(m=>m.conversationId===conv&&m.source?.type==='local-role-communication');
const serialized=request=>JSON.stringify({prompt:request.prompt,developerPrompt:request.developerPrompt,inputPrompt:request.inputPrompt,messages:request.messages});
async function fixture(t,handle,{end=async()=>({ok:true,settled:true}),prepare=false,clock,workerResponse=()=>({result:{description:'fixture environment'}})}={}){
  const dir=await mkdtemp('/private/tmp/suna-recipient-fixture-'),requests=[],workers=[],ends=[];let book,platformSends=0;
  const runtime={health:async()=>({ok:true,a2aRuntimeId:'fixture-runtime',capabilities:['a2a-sessions-v2','a2a-intrinsic-tools-v1']}),endA2A:async r=>{ends.push(r);return end(r);},run:async r=>{
    requests.push(r);
    if(r.a2a)r.onEvent({type:'runtime-capabilities',capabilities:{a2aRuntimeId:'fixture-runtime',a2aRuntimePid:process.pid}});
    r.onEvent({type:'input-admitted',contextId:r.contextId,sessionId:'kernel_'+r.contextId,messageId:r.runId,inputDigest:createHash('sha256').update(r.inputPrompt).digest('hex'),...(r.a2a?{a2aSource:{kind:'agent-message',senderSessionId:r.a2a.senderSessionId,hasPrincipal:false,hasRpcId:false}}:{})});
    if(prepare&&!r.a2a){const prepared=await r.prepareInput({limits:{text:{maxInputTokens:100000}},measure:async()=>100});Object.assign(r,prepared);}
    await handle(r,book);
    return {sessionId:'kernel_'+r.contextId};
  }};
  book=createBookService({dataDir:dir,runtime,clock,channels:{send:async()=>{platformSends++;assert.fail('projection cannot send externally');}},workerClient:{request:async r=>{workers.push(r);return workerResponse(r,book);}}});
  book.setSettings({background:{enabled:false,diaryEnabled:false},toneEnabled:false});
  const b=book.createCharacter({name:'Recipient B'}),c=book.createCharacter({name:'Recipient C'}),bChat=book.createConversation({participantIds:[b.id]}),cChat=book.createConversation({participantIds:[c.id]});
  t.after(async()=>{await book.close();await rm(dir,{recursive:true,force:true});});
  const rows=kind=>{const db=new DatabaseSync(path.join(dir,'book.sqlite'),{readOnly:true});try{return db.prepare('SELECT payload FROM entities WHERE kind=?').all(kind).map(r=>JSON.parse(r.payload));}finally{db.close();}};
  return {book,dir,b,c,bChat,cChat,requests,workers,ends,rows,platformSends:()=>platformSends};
}
const silent=async r=>{await r.tools.no_reply({});};
const preview=(book,id,characterId)=>book.previewPrompt({conversationId:id,characterId,content:'{{recent_messages}}'}).text;

const outputs={associate_memory:'facts',memory_dream:{memories:[],relations:[]},persona_dream:{trait:'steady',habit:'read',dialogue:'unchanged'},dream:'fictional dream',work_memory_convolution:'summary',diary:{emotion:'calm',reasoning:'facts',diary:'saved diary'},env_update:{description:'fixture environment'},emotion_update:{description:'calm',pad:{p:0,a:0,d:0}}};
const workerVars=r=>JSON.parse(r.messages.find(m=>m.content.startsWith('{"sources":')).content);
const factRows=rows=>rows.filter(m=>m.role==='fact');
const factSamples=rows=>rows.flat().filter(m=>m.role==='fact');
function configure(book){book.setSettings({timeZone:'UTC'});for(const name of Object.keys(outputs))book.publishPrompt({scope:'worker',name,content:JSON.stringify({response_format:typeof outputs[name]==='string'?{type:'text'}:{type:'json_object'},messages:[{role:'user',content:'{"sources":{{source_messages}},"dream":{{dream_sampled_messages}},"diary":{{diary_sampled_messages}},"recent":{{recent_messages}}}'}]}),metadata:{enabled:true}});}
async function done(f,accepted){const key=accepted.task_id;await wait(()=>f.rows('worker-task').some(r=>r.id===key&&['completed','failed','cancelled'].includes(r.status)));return f.rows('worker-task').find(r=>r.id===key);}
async function dream(f,id){return done(f,await f.book.runCharacterDream({characterId:f.b.id,taskId:id}));}
async function diary(f,date,id){return done(f,await f.book.runBackground({characterId:f.b.id,conversationId:f.bChat.id,name:'diary_cycle',date,taskId:id}));}
function consumer(f){return f.rows('local-role-fact-consumption').find(r=>r.characterId===f.b.id);}
async function pending(t,{workerResponse,clock}={}){
 const entered=deferred(),release=deferred();t.after(()=>release.resolve());let f,started=false;
 f=await fixture(t,async r=>{if(r.a2a){entered.resolve();await release.promise;await r.tools.end_a2a_session({});}else{if(r.character.id==='aiko'&&!started){started=true;await r.tools.suna_peer_message({requestId:'worker-fact',targetId:f.b.id,content:'WORKER_FACT_SENTINEL'});}if(r.runtimeReviewInstruction?.text?.startsWith('B_USER'))await r.tools.send_message({content:'<dialog>B_REPLY</dialog>',terminate:true});else await silent(r);}},{clock,workerResponse:workerResponse??(r=>({result:structuredClone(outputs[r.name])}))});configure(f.book);
 await f.book.sendMessage({conversationId:'welcome',text:'A_PRIVATE'});await entered.promise;return {...f,release};
}

test('real Book dream and diary consume late facts once across a higher sequence cutoff, cross-day closure and reopen',async t=>{
 let instant='2026-11-08T23:58:00.000Z';const f=await pending(t,{clock:()=>instant});const initial=markers(f.book,f.bChat.id)[0];
 await f.book.sendMessage({conversationId:f.bChat.id,text:'B_USER_ONE'});await f.book.sendMessage({conversationId:f.bChat.id,text:'B_USER_TWO'});
 const before=await dream(f,'dream-before');assert.equal(before.status,'completed',before.error);const pre=workerVars(f.workers.find(r=>r.name==='memory_dream'));assert.equal(factRows(pre.sources).length,0);assert.equal(factSamples(pre.dream).length,0);assert.equal(factSamples(pre.diary).length,0);assert(f.rows('meta').find(r=>r.id==='last-dream:'+f.b.id).cutoffs[f.bChat.id]>initial.sequence);
 instant='2026-11-09T00:02:00.000Z';f.release.resolve();await wait(()=>f.rows('local-role-chain')[0]?.status==='ended');
 const ended=markers(f.book,f.bChat.id)[0];assert.equal(ended.id,initial.id);assert.equal(ended.sequence,initial.sequence);assert.equal(ended.createdAt,initial.createdAt);
 const after=await dream(f,'dream-after');assert.equal(after.status,'completed',after.error);const vars=workerVars(f.workers.filter(r=>r.name==='memory_dream').at(-1));
 assert.equal(factRows(vars.sources).length,1);assert.equal(factSamples(vars.dream).length,1);const fact=factRows(vars.sources)[0],sample=factSamples(vars.dream)[0];assert.equal(fact.id,initial.id);assert.equal(sample.id,initial.id,'evidence binder retains the real fact ID');assert.equal(fact.role,'fact');assert.equal(fact.speaker.type,'agent-communication');assert.equal(fact.source.sourceKind,'agent');assert.equal(fact.availableAt,instant);assert.equal(fact.createdAt,initial.createdAt);assert.doesNotMatch(fact.text,/A_PRIVATE/);assert(vars.dream.length<=20);assert(Buffer.byteLength(JSON.stringify(factRows(vars.sources)))<=32768);
 assert(consumer(f).dream);assert.equal(consumer(f).diary,undefined);
 const next=await dream(f,'dream-next');assert.equal(next.status,'completed',next.error);const nextVars=workerVars(f.workers.filter(r=>r.name==='memory_dream').at(-1));assert.equal(factRows(nextVars.sources).length,0);assert.equal(factSamples(nextVars.dream).length,0);
 const oldDay=await diary(f,'2026-11-08','diary-old-day');assert.equal(oldDay.status,'completed',oldDay.error);let diaryVars=workerVars(f.workers.filter(r=>r.name==='diary').at(-1));assert.equal(factRows(diaryVars.sources).length,0);assert.equal(factSamples(diaryVars.diary).length,0);assert.equal(consumer(f).diary,undefined);
 const closeDay=await diary(f,'2026-11-09','diary-close-day');assert.equal(closeDay.status,'completed',closeDay.error);diaryVars=workerVars(f.workers.filter(r=>r.name==='diary').at(-1));assert.equal(factRows(diaryVars.sources).length,1);assert.equal(factSamples(diaryVars.diary).length,1);assert.equal(factSamples(diaryVars.diary)[0].id,initial.id);assert(consumer(f).dream);assert.equal(consumer(f).diary.date,'2026-11-09');
 await f.book.close();const captured=[];const reopened=createBookService({dataDir:f.dir,clock:()=>instant,workerClient:{request:async r=>{captured.push(r);return {result:structuredClone(outputs[r.name])};}},runtime:{run:async r=>{await r.tools.no_reply({});return {};}}});
 try{const accepted=await reopened.runCharacterDream({characterId:f.b.id,taskId:'dream-reopen'});await wait(()=>f.rows('worker-task').find(r=>r.id===accepted.task_id)?.status==='completed');assert.equal(factRows(workerVars(captured.find(r=>r.name==='memory_dream')).sources).length,0);assert.equal(markers(reopened,f.bChat.id)[0].id,initial.id);}finally{await reopened.close();}
});

for(const mode of ['failure','cancel','persona-cas'])test(mode+' before final dream commit leaves fact unconsumed and allows a fresh successful task',async t=>{
 const modelEntered=deferred(),modelRelease=deferred();t.after(()=>modelRelease.resolve());let first=true,f;
 f=await pending(t,{workerResponse:async(r,book)=>{
  if(first&&r.name===(mode==='persona-cas'?'persona_dream':'memory_dream')){first=false;modelEntered.resolve();if(mode==='failure')throw Error('fixture failure');if(mode==='cancel'){await new Promise(resolve=>r.signal.addEventListener('abort',resolve,{once:true}));throw Error('fixture cancelled');}const person=book.snapshot().characters.find(c=>c.id===f.b.id);book.updateCharacter(f.b.id,{personality:{...person.personality,mutable:{...person.personality.mutable,trait:'CAS changed'}}});}
  return {result:structuredClone(outputs[r.name])};
 }});f.release.resolve();await wait(()=>f.rows('local-role-chain')[0]?.status==='ended');
 const accepted=await f.book.runCharacterDream({characterId:f.b.id,taskId:'bad-'+mode});if(mode==='cancel'){await modelEntered.promise;await f.book.cancelBackground(accepted.task_id);}const bad=await done(f,accepted);assert.equal(bad.status,mode==='cancel'?'cancelled':'failed');assert.equal(consumer(f)?.dream,undefined);assert.equal(f.rows('meta').find(r=>r.id==='last-dream:'+f.b.id),undefined);
 const good=await dream(f,'good-'+mode);assert.equal(good.status,'completed',good.error);assert(consumer(f).dream);const vars=workerVars(f.workers.filter(r=>r.name==='memory_dream').at(-1));assert.equal(factRows(vars.sources).length,1);assert.equal(factSamples(vars.dream).length,1);
});

test('concurrent diary tasks cannot reserve or sample the same fact twice',async t=>{
 const held=deferred(),release=deferred();t.after(()=>release.resolve());let hold=true;
 const f=await pending(t,{workerResponse:async r=>{if(hold&&r.name==='associate_memory'){hold=false;held.resolve();await release.promise;}return {result:structuredClone(outputs[r.name])};}});f.release.resolve();await wait(()=>f.rows('local-role-chain')[0]?.status==='ended');
 const date=f.rows('local-role-chain')[0].closedAt.slice(0,10),one=await f.book.runBackground({characterId:f.b.id,conversationId:f.bChat.id,name:'diary_cycle',date,taskId:'diary-one'});await held.promise;
 const two=await diary(f,date,'diary-two');assert.equal(two.status,'failed');assert.equal(two.code,'WORKER_BUSY');assert.equal(f.workers.filter(r=>r.telemetryContext?.taskId==='diary-two').length,0);assert.equal(consumer(f).diary,undefined);
 release.resolve();const first=await done(f,one);assert.equal(first.status,'completed',first.error);assert(consumer(f).diary.taskId.startsWith('diary-one:'));assert.equal(f.workers.filter(r=>r.name==='diary').length,1);
});

test('deleting a frozen fact anchor rolls back the final artifact and consumption; no resurrection',async t=>{
 const held=deferred(),release=deferred();t.after(()=>release.resolve());let hold=true;
 const f=await pending(t,{workerResponse:async r=>{if(hold&&r.name==='memory_dream'){hold=false;held.resolve();await release.promise;}return {result:structuredClone(outputs[r.name])};}});f.release.resolve();await wait(()=>f.rows('local-role-chain')[0]?.status==='ended');const first=markers(f.book,f.bChat.id)[0];
 const accepted=await f.book.runCharacterDream({characterId:f.b.id,taskId:'deleted-fact'});await held.promise;const db=new DatabaseSync(path.join(f.dir,'book.sqlite'));db.prepare('DELETE FROM messages WHERE id=?').run(first.id);db.close();release.resolve();const result=await done(f,accepted);assert.equal(result.status,'failed');assert.equal(result.code,'VERSION_CONFLICT');assert.equal(consumer(f)?.dream,undefined);assert.equal(f.rows('meta').find(r=>r.id==='last-dream:'+f.b.id),undefined);assert.equal(f.rows('memory').some(r=>r.source==='dream'),false);assert.equal(markers(f.book,f.bChat.id).length,0);
});

test('a final SQLite write failure rolls back consumption and artifact; reopen/resume commits the frozen fact once without model replay',async t=>{
 const held=deferred(),release=deferred();t.after(()=>release.resolve());let hold=true;
 const f=await pending(t,{workerResponse:async r=>{if(hold&&r.name==='memory_dream'){hold=false;held.resolve();await release.promise;}return {result:structuredClone(outputs[r.name])};}});f.release.resolve();await wait(()=>f.rows('local-role-chain')[0]?.status==='ended');
 const accepted=await f.book.runCharacterDream({characterId:f.b.id,taskId:'commit-recovery'});await held.promise;
 let db=new DatabaseSync(path.join(f.dir,'book.sqlite'));db.exec("CREATE TRIGGER fixture_reject_dream_commit BEFORE INSERT ON worker_commits WHEN NEW.name='dream_work_memory' BEGIN SELECT RAISE(ABORT,'fixture write failure'); END;");db.close();release.resolve();const failed=await done(f,accepted);assert.equal(failed.status,'failed');assert.equal(consumer(f)?.dream,undefined);assert.equal(f.rows('memory').some(r=>r.source==='dream'),false);assert.equal(f.rows('meta').find(r=>r.id==='last-dream:'+f.b.id),undefined);
 db=new DatabaseSync(path.join(f.dir,'book.sqlite'));db.exec('DROP TRIGGER fixture_reject_dream_commit');db.close();await f.book.close();let calls=0;const restored=createBookService({dataDir:f.dir,workerClient:{request:async()=>{calls++;assert.fail('frozen completed steps must not replay');}},runtime:{run:async r=>{await r.tools.no_reply({});return {};}}});
 try{const result=await restored.resumeBackground(accepted.task_id);assert.equal(result.status,'completed',result.error);const again=await restored.resumeBackground(accepted.task_id);assert.equal(again.status,'completed');assert.equal(calls,0);assert.equal(f.rows('memory').filter(r=>r.source==='dream').length,1);assert(consumer(f).dream.taskId.startsWith('commit-recovery:'));}finally{await restored.close();}
});

test('fact source and each sampled variable keep independent bounded non-human entries and stable evidence IDs',()=>{
 const chains=new Map(),messages=Array.from({length:12},(_,i)=>{const chain={id:'chain'+i,anchorId:'anchor'+i,originConversationId:'b-chat',rootActorId:'b',status:'ended',closedCount:1,closedAt:'2026-11-09T00:00:00.000Z'};chains.set(chain.id,chain);return {id:chain.anchorId,conversationId:'b-chat',sequence:i+1,createdAt:'2026-11-08T23:00:00.000Z',sender:{type:'system',id:'local-role-communication'},source:{type:'local-role-communication',sourceKind:'agent',anchorId:chain.anchorId,chainId:chain.id,status:'ended',closedCount:1,events:[{id:'event'+i,ordinal:1,actorId:'b',targetId:'a',direction:'outgoing',status:'completed',content:'PEER_TEXT'.repeat(100000)}]}};});
 const records=createLocalRoleRecords({read:(kind,key)=>kind==='local-role-chain'?chains.get(key):null}),facts=records.workerFacts(messages,{characterId:'b',consumer:'dream'});assert.equal(facts.length,4);assert(Buffer.byteLength(JSON.stringify(facts))<=32768);assert(facts.every(f=>f.role==='fact'&&f.speaker.type==='agent-communication'&&!f.sender));
 const ordinary=Array.from({length:20},(_,i)=>[{id:'u'+i,role:'user',text:'ordinary'}]);const projection={sourceMessages:[],variables:{dream_sampled_messages:ordinary,diary_sampled_messages:ordinary}};
 withA2aWorkerFacts(projection,{sourceFacts:facts,dreamFacts:facts,diaryFacts:facts});assert.equal(projection.sourceMessages.length,4);
 for(const key of ['dream_sampled_messages','diary_sampled_messages']){const entries=projection.variables[key];assert.equal(entries.length,20);const samples=factSamples(entries);assert.equal(samples.length,4);assert.equal(new Set(samples.map(m=>m.id)).size,4);assert(Buffer.byteLength(JSON.stringify(samples))<=32768);assert.deepEqual(samples.map(m=>m.id),facts.map(m=>m.id));}
});

for(const {dated,zone,instant} of [{dated:false,zone:'UTC',instant:'2026-11-09T00:10:00.000Z'},{dated:true,zone:'UTC',instant:'2026-11-09T00:10:00.000Z'},{dated:false,zone:'Asia/Shanghai',instant:'2026-11-08T16:10:00.000Z'}])test('standalone diary '+(dated?'with explicit date':'without date')+' '+zone+' reads ended facts without cycle consumption or invalid claim',async t=>{
 const f=await pending(t,{clock:()=>instant});f.book.setSettings({timeZone:zone});f.release.resolve();await wait(()=>f.rows('local-role-chain')[0]?.status==='ended');
 const date=dated?'2026-11-10':'2026-11-09',accepted=await f.book.runBackground({characterId:f.b.id,conversationId:f.bChat.id,name:'diary',taskId:'standalone-'+dated,...(dated?{date}:{})}),result=await done(f,accepted);
 assert.equal(result.status,'completed',result.error);assert(f.rows('diary').some(r=>r.date===date));const vars=workerVars(f.workers.find(r=>r.name==='diary'));assert.equal(factRows(vars.sources).length,1);assert.equal(factSamples(vars.diary).length,1);assert.equal(factSamples(vars.diary)[0].role,'fact');assert.equal(consumer(f),undefined,'standalone diary is a read-only fact consumer, separate from cycle claims');
 const cycle=await diary(f,date,'cycle-after-standalone');assert.equal(cycle.status,'completed',cycle.error);assert(consumer(f).diary);assert.equal(factSamples(workerVars(f.workers.filter(r=>r.name==='diary').at(-1)).diary).length,1);
});
