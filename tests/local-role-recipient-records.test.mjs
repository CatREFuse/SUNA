import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {DatabaseSync,backup} from 'node:sqlite';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {a2aContextMessages,a2aTransportMessages,boundedA2aFacts,withA2aRecentMessages} from '../src/core/local-role-xml.mjs';
import {createLocalRoleRecords} from '../src/core/local-role-records.mjs';
import {createLocalRolePeers} from '../src/core/local-role-peer.mjs';
const directInputTimers={now:()=>Date.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))};
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const wait=async fn=>{const end=Date.now()+8000;while(!fn()){if(Date.now()>end)throw Error('recipient fixture timeout');await new Promise(r=>setTimeout(r,5));}};
const markers=(book,conv)=>book.snapshot().messages.filter(m=>m.conversationId===conv&&m.source?.type==='local-role-communication');
const serialized=request=>JSON.stringify({prompt:request.prompt,developerPrompt:request.developerPrompt,inputPrompt:request.inputPrompt,messages:request.messages});
async function fixture(t,handle,{end=async()=>({ok:true,settled:true}),prepare=false}={}){
  const dir=await mkdtemp('/private/tmp/suna-recipient-fixture-'),requests=[],workers=[],ends=[];let book,platformSends=0;
  const runtime={health:async()=>({ok:true,a2aRuntimeId:'fixture-runtime',capabilities:['a2a-sessions-v2','a2a-intrinsic-tools-v1']}),endA2A:async r=>{ends.push(r);return end(r);},run:async r=>{
    requests.push(r);
    if(r.a2a)r.onEvent({type:'runtime-capabilities',capabilities:{a2aRuntimeId:'fixture-runtime',a2aRuntimePid:process.pid}});
    r.onEvent({type:'input-admitted',contextId:r.contextId,sessionId:'kernel_'+r.contextId,messageId:r.runId,inputDigest:createHash('sha256').update(r.inputPrompt).digest('hex'),...(r.a2a?{a2aSource:{kind:'agent-message',senderSessionId:r.a2a.senderSessionId,hasPrincipal:false,hasRpcId:false}}:{})});
    if(prepare&&!r.a2a){const prepared=await r.prepareInput({limits:{text:{maxInputTokens:100000}},measure:async()=>100});Object.assign(r,prepared);}
    await handle(r,book);
    return {sessionId:'kernel_'+r.contextId};
  }};
  book=createBookService({directInputTimers,dataDir:dir,runtime,channels:{send:async()=>{platformSends++;assert.fail('projection cannot send externally');}},workerClient:{request:async r=>{workers.push(r);return {result:{description:'fixture environment'}};}}});
  book.setSettings({background:{enabled:false,diaryEnabled:false},toneEnabled:false});
  const b=book.createCharacter({name:'Recipient B'}),c=book.createCharacter({name:'Recipient C'}),bChat=book.createConversation({participantIds:[b.id]}),cChat=book.createConversation({participantIds:[c.id]});
  t.after(async()=>{await book.close();await rm(dir,{recursive:true,force:true});});
  const rows=kind=>{const db=new DatabaseSync(path.join(dir,'book.sqlite'),{readOnly:true});try{return db.prepare('SELECT payload FROM entities WHERE kind=?').all(kind).map(r=>JSON.parse(r.payload));}finally{db.close();}};
  return {book,dir,b,c,bChat,cChat,requests,workers,ends,rows,platformSends:()=>platformSends};
}
const silent=async r=>{await r.tools.no_reply({});};
const preview=(book,id,characterId)=>book.previewPrompt({conversationId:id,characterId,content:'{{recent_messages}}'}).text;

test('recipient record is visible during A2A, excluded from ordinary/preview/prepared/Worker inputs until confirmed close',{timeout:15000},async t=>{
  const entered=deferred(),release=deferred();t.after(()=>release.resolve());let f,started=false;
  f=await fixture(t,async r=>{
    if(r.a2a){entered.resolve();await release.promise;await r.tools.end_a2a_session({});}
    else {if(r.character.id==='aiko'&&!started){started=true;await r.tools.suna_peer_message({requestId:'recipient',targetId:f.b.id,content:'PEER_ONLY_SENTINEL'});}await silent(r);}
  },{prepare:true});
  t.after(()=>release.resolve());
  f.book.publishPrompt({scope:'worker',name:'env_update',content:JSON.stringify({messages:[{role:'user',content:'{{recent_messages}} {{source_messages}} {{dream_sampled_messages}} {{diary_sampled_messages}}'}]})});
  const initial=await f.book.sendMessage({conversationId:'welcome',text:'ORIGIN_PRIVATE_SENTINEL'});assert.equal(initial.runs[0].status,'silent',JSON.stringify(initial.runs));await entered.promise;
  const first=markers(f.book,f.bChat.id)[0];assert(first);assert.equal(first.source.status,'active');assert.equal(first.dispatchEligible,false);assert.equal(first.source.viewerActorId,f.b.id);assert.equal(first.source.events[0].direction,'incoming');assert.doesNotMatch(JSON.stringify(first),/ORIGIN_PRIVATE_SENTINEL/);
  assert.doesNotMatch(preview(f.book,f.bChat.id,f.b.id),/PEER_ONLY_SENTINEL/);
  assert.doesNotMatch(preview(f.book,'welcome','aiko'),/PEER_ONLY_SENTINEL/);
  await f.book.sendMessage({conversationId:f.bChat.id,text:'B_USER_BEFORE'});const before=f.requests.at(-1);assert.doesNotMatch(serialized(before),/PEER_ONLY_SENTINEL|ORIGIN_PRIVATE_SENTINEL/);
  const worker=await f.book.runBackground({characterId:f.b.id,conversationId:f.bChat.id,name:'env_update'});await wait(()=>f.rows('worker-task').some(a=>a.id===worker.task_id&&['completed','failed'].includes(a.status)));
  assert(f.workers.length);assert.doesNotMatch(JSON.stringify(f.workers.at(-1).messages),/PEER_ONLY_SENTINEL|ORIGIN_PRIVATE_SENTINEL/);
  release.resolve();await wait(()=>f.rows('local-role-chain')[0]?.status==='ended');
  const final=markers(f.book,f.bChat.id);assert.equal(final.length,1);assert.equal(final[0].id,first.id);assert.equal(final[0].sequence,first.sequence);assert.equal(final[0].source.closedCount,1);
  await f.book.sendMessage({conversationId:f.bChat.id,text:'B_USER_AFTER'});const after=f.requests.at(-1);assert.match(after.inputPrompt,/PEER_ONLY_SENTINEL/);assert.doesNotMatch(serialized(after),/ORIGIN_PRIVATE_SENTINEL/);assert.equal(after.messages.filter(m=>m.id===first.id).length,1);assert.equal(after.runtimeReviewInstruction.text,'B_USER_AFTER');assert.equal(after.inputSource.kind,'suna-context');
  const afterWorker=await f.book.runBackground({characterId:f.b.id,conversationId:f.bChat.id,name:'env_update'});await wait(()=>f.rows('worker-task').some(a=>a.id===afterWorker.task_id&&['completed','failed'].includes(a.status)));
  assert.match(JSON.stringify(f.workers.at(-1).messages),/PEER_ONLY_SENTINEL/);assert.equal(f.platformSends(),0);
});

test('closing_pending is not consumable; repeated reconciliation closes the same record once',async t=>{
  let f,confirmed=false,started=false;f=await fixture(t,async r=>{if(r.a2a)await r.tools.end_a2a_session({});else{if(!started){started=true;await r.tools.suna_peer_message({requestId:'close-proof',targetId:f.b.id,content:'WAIT_FOR_SETTLED'});}await silent(r);}},{end:async()=>({ok:true,settled:confirmed})});
  await f.book.sendMessage({conversationId:'welcome',text:'start'});await wait(()=>f.rows('local-role-chain')[0]?.status==='closing_pending');const first=markers(f.book,f.bChat.id)[0];assert.equal(first.source.status,'closing_pending');assert.doesNotMatch(preview(f.book,f.bChat.id,f.b.id),/WAIT_FOR_SETTLED/);
  assert.equal(markers(f.book,f.bChat.id)[0].source.closedCount,0);confirmed=true;await f.book.start();await f.book.start();
  const final=markers(f.book,f.bChat.id);assert.equal(final.length,1);assert.equal(final[0].id,first.id);assert.equal(final[0].source.closedCount,1);assert.match(preview(f.book,f.bChat.id,f.b.id),/WAIT_FOR_SETTLED/);assert.equal(f.requests.filter(r=>r.a2a).length,1);
});

test('multihop recipient receives only its own incoming/outgoing messages; no initiator private history or third-pair leak',async t=>{
  let f,started=false;f=await fixture(t,async r=>{
    if(!r.a2a){if(!started){started=true;await r.tools.suna_peer_message({requestId:'multi',targetId:f.b.id,content:'AB_VISIBLE'});}await silent(r);}
    else if(r.character.id===f.b.id)await r.tools.suna_peer_message({requestId:'continue',targetId:f.c.id,content:'BC_VISIBLE'});
    else await r.tools.end_a2a_session({});
  });
  await f.book.sendMessage({conversationId:'welcome',text:'A_PRIVATE'});await wait(()=>f.rows('local-role-chain')[0]?.status==='ended');
  assert.deepEqual(markers(f.book,f.bChat.id)[0].source.events.map(e=>[e.content,e.direction]),[['AB_VISIBLE','incoming'],['BC_VISIBLE','outgoing']]);
  assert.deepEqual(markers(f.book,f.cChat.id)[0].source.events.map(e=>[e.content,e.direction]),[['BC_VISIBLE','incoming']]);
  assert.doesNotMatch(preview(f.book,f.cChat.id,f.c.id),/AB_VISIBLE|A_PRIVATE/);assert.match(preview(f.book,f.cChat.id,f.c.id),/BC_VISIBLE/);await wait(()=>f.rows('local-role-reaction')[0]?.status==='silent');assert.deepEqual(f.requests.filter(r=>!r.a2a).map(r=>r.character.id),['aiko',f.b.id]);assert.equal(f.platformSends(),0);
});

test('parallel chains produce distinct stable recipient records; duplicate tool calls do not add records',async t=>{
  let f,started=false;f=await fixture(t,async r=>{if(r.a2a)await r.tools.end_a2a_session({});else{if(!started){started=true;for(const requestId of ['one','two']){const args={requestId,targetId:f.b.id,content:'CHAIN_'+requestId};await r.tools.suna_peer_message(args);assert.equal((await r.tools.suna_peer_message(args)).duplicate,true);}}await silent(r);}});
  await f.book.sendMessage({conversationId:'welcome',text:'two'});await wait(()=>f.rows('local-role-chain').length===2&&f.rows('local-role-chain').every(c=>c.status==='ended'));
  const records=markers(f.book,f.bChat.id);assert.equal(records.length,2);assert.equal(new Set(records.map(m=>m.id)).size,2);assert.equal(f.rows('local-role-record').length,2);await f.book.start();assert.deepEqual(markers(f.book,f.bChat.id).map(m=>m.id),records.map(m=>m.id));
});

test('restart from claimed delivery preserves recipient anchor, marks unknown honestly and never replays A2A',async t=>{
  const entered=deferred(),release=deferred();t.after(()=>release.resolve());let f,started=false;f=await fixture(t,async r=>{if(r.a2a){entered.resolve();await release.promise;await r.tools.end_a2a_session({});}else{if(!started){started=true;await r.tools.suna_peer_message({requestId:'crash',targetId:f.b.id,content:'CRASH_FACT'});}await silent(r);}});t.after(()=>release.resolve());
  await f.book.sendMessage({conversationId:'welcome',text:'start'});await entered.promise;const first=markers(f.book,f.bChat.id)[0],copy=await mkdtemp('/private/tmp/suna-recipient-recover-'),db=new DatabaseSync(path.join(f.dir,'book.sqlite'),{readOnly:true});await backup(db,path.join(copy,'book.sqlite'));db.close();release.resolve();await wait(()=>f.rows('local-role-chain')[0]?.status==='ended');
  let calls=0;const restored=createBookService({directInputTimers,dataDir:copy,runtime:{run:async()=>{calls++;assert.fail('must not replay');},endA2A:async()=>({ok:true,settled:true})}});t.after(async()=>{await restored.close();await rm(copy,{recursive:true,force:true});});
  assert.doesNotMatch(preview(restored,f.bChat.id,f.b.id),/CRASH_FACT/);await restored.start();await restored.start();const records=markers(restored,f.bChat.id);assert.equal(records.length,1);assert.equal(records[0].id,first.id);assert.equal(records[0].sequence,first.sequence);assert.equal(records[0].source.closedCount,1);assert.equal(records[0].source.endReason,'restart');assert.equal(records[0].source.events[0].status,'unknown');assert.match(preview(restored,f.bChat.id,f.b.id),/CRASH_FACT/);assert.equal(calls,0);
});

for(const mode of ['failure','cancel'])test(mode+' retains true delivery status and only confirmed closure releases context',async t=>{
  const entered=deferred();let f,started=false;f=await fixture(t,async r=>{if(r.a2a){entered.resolve();if(mode==='failure')throw Error('fixture failure');await new Promise(resolve=>r.signal.addEventListener('abort',resolve,{once:true}));throw r.signal.reason;}else{if(!started){started=true;await r.tools.suna_peer_message({requestId:mode,targetId:f.b.id,content:'TERMINAL_'+mode});}await silent(r);}});
  await f.book.sendMessage({conversationId:'welcome',text:'start'});await entered.promise;if(mode==='cancel')f.book.cancelConversation('welcome');await wait(()=>f.rows('local-role-chain')[0]?.status==='ended');
  const record=markers(f.book,f.bChat.id)[0];assert.equal(record.source.events[0].status,mode==='failure'?'failed':'cancelled');assert.equal(record.source.endReason,mode==='failure'?'error':'cancelled');assert.equal(f.rows('local-role-reaction').length,0);assert.equal(record.source.closedCount,1);assert.match(preview(f.book,f.bChat.id,f.b.id),new RegExp('TERMINAL_'+mode));assert.equal(f.requests.filter(r=>r.a2a).length,1);assert.equal(f.platformSends(),0);
});

test('deleting recipient anchor does not recreate it on late updates or restart',async t=>{
  const entered=deferred(),release=deferred();t.after(()=>release.resolve());let f,started=false;f=await fixture(t,async r=>{if(r.a2a){entered.resolve();await release.promise;await r.tools.end_a2a_session({});}else{if(!started){started=true;await r.tools.suna_peer_message({requestId:'deleted-recipient',targetId:f.b.id,content:'REMOVED_FACT'});}await silent(r);}});t.after(()=>release.resolve());
  await f.book.sendMessage({conversationId:'welcome',text:'start'});await entered.promise;const first=markers(f.book,f.bChat.id)[0],db=new DatabaseSync(path.join(f.dir,'book.sqlite'));db.prepare('DELETE FROM messages WHERE id=?').run(first.id);db.close();release.resolve();await wait(()=>f.rows('local-role-chain')[0]?.status==='ended');await f.book.start();assert.equal(markers(f.book,f.bChat.id).length,0);assert.doesNotMatch(preview(f.book,f.bChat.id,f.b.id),/REMOVED_FACT/);assert.equal(f.rows('local-role-record').length,1);
});

test('all XML/transport entry points exclude unfinished markers without losing ordinary history',()=>{
  const ordinary={id:'ordinary',sequence:1,text:'human original'},marker=status=>({id:status,sequence:2,source:{status,closedCount:status==='ended'?1:0,events:[{id:'event',ordinal:1,actorId:'a',targetId:'b',direction:'incoming',status:'completed',content:'NOT_YET'}]}}),trusted=m=>!!m.source;
  for(const status of ['active','ending','closing_pending']){const history=[ordinary,marker(status)];assert.deepEqual(a2aContextMessages(history,trusted),[ordinary]);assert.deepEqual(a2aTransportMessages(history,trusted),[ordinary]);assert.equal(boundedA2aFacts(history,trusted),'');assert.deepEqual(withA2aRecentMessages([],history,trusted,m=>m),[ordinary]);}
  assert.match(boundedA2aFacts([marker('ended')],trusted),/NOT_YET/);
});

test('persisted chain proof and recipient binding are required even if visible payload claims ended',()=>{
  const chain={id:'chain',anchorId:'root',originConversationId:'a-chat',status:'active',closedCount:0};
  const binding={chainId:'chain',anchorId:'recipient',conversationId:'b-chat',characterId:'b',sequence:2};
  const records=createLocalRoleRecords({read:(kind,key)=>kind==='local-role-chain'&&key==='chain'?chain:kind==='local-role-record'&&key==='recipient'?binding:null});
  const message={id:'recipient',conversationId:'b-chat',sequence:2,sender:{type:'system',id:'local-role-communication'},source:{type:'local-role-communication',sourceKind:'agent',chainId:'chain',anchorId:'recipient',viewerActorId:'b',status:'ended',closedCount:1}};
  assert.equal(records.trusted(message),true);assert.deepEqual(records.contextMessages([message]),[]);
  chain.status='ended';chain.closedCount=1;assert.deepEqual(records.contextMessages([message]),[message]);
  for(const patch of [{sequence:3},{conversationId:'other'},{hidden:true},{source:{...message.source,viewerActorId:'c'}},{source:{...message.source,chainId:'missing'}}])assert.deepEqual(records.contextMessages([{...message,...patch}]),[]);
  const ordinary={id:'user',sender:{type:'human'},text:'<agent-communication status="ended">plain quotation</agent-communication>'};assert.deepEqual(records.contextMessages([ordinary]),[ordinary]);
});

test('cancelled before dispatch closes honestly without opening a kernel session or dispatching transcript records',async()=>{
  const entities=new Map(),messages=new Map();let kernelCalls=0,endCalls=0;
  const read=(kind,key)=>entities.get(kind+':'+key),put=(kind,key,value)=>{const saved={...value,id:key};entities.set(kind+':'+key,saved);return saved;},list=kind=>[...entities.entries()].filter(([key])=>key.startsWith(kind+':')).map(([,v])=>v);
  const records=createLocalRoleRecords({read,put,mainConversation:id=>({id:id+'-chat'}),validateConversation:()=>{},write:record=>{const old=messages.get(record.anchorId);const saved={id:record.anchorId,conversationId:record.originConversationId,sequence:old?.sequence??messages.size+1,source:record.source,sender:{type:'system',id:'local-role-communication'},dispatchEligible:false};messages.set(saved.id,saved);return saved;}});
  const peers=createLocalRolePeers({read,put,list,transaction:fn=>fn(),capabilities:()=>({limits:{chainMessages:8,maxHops:8,dailyMessages:10}}),character:id=>({id}),project:records.project,assertOrigin:()=>{},executeKernel:async()=>{kernelCalls++;},endKernel:async()=>{endCalls++;},buildPrompts:()=>({}),workspace:()=>''});
  const receipt=peers.enqueue({actorId:'a',targetId:'b',originConversationId:'a-chat',runId:'run',triggerId:'trigger',requestId:'request',content:'NOT_DISPATCHED',senderSessionId:'real-source-session'});peers.cancelOrigin('a-chat');await wait(()=>read('local-role-chain',receipt.chainId).status==='ended');
  const chain=read('local-role-chain',receipt.chainId);assert.equal(chain.closeProof,'never-dispatched');assert.equal(chain.closedCount,1);const recipient=[...messages.values()].find(m=>m.conversationId==='b-chat');assert(recipient);assert.equal(recipient.source.events[0].status,'cancelled');assert.equal(recipient.source.endReason,'cancelled');assert.equal(records.contextMessages([recipient]).length,1);assert.equal(kernelCalls,0);assert.equal(endCalls,0);assert([...messages.values()].every(m=>m.dispatchEligible===false));await peers.close();
});

test('confirmed relay schedules one attributed recipient reaction with real intrinsic mutation and no owner authority',async t=>{
  let f;
  f=await fixture(t,async r=>{
    if(r.a2a){
      await r.tools.suna_memory({mode:'add',requestId:'during-peer',content:'Recorded before close'});
      await r.tools.end_a2a_session({});
    }else if(r.character.id==='aiko'){
      const args={requestId:'once',targetId:f.b.id,content:'仅补充，无需重复启动'};
      await r.tools.suna_peer_message(args);
      assert.equal((await r.tools.suna_peer_message(args)).duplicate,true);
      await silent(r);
    }else{
      assert.equal(r.conversation.id,f.bChat.id);
      assert.equal(r.inputSource.kind,'suna-ttuf');
      assert.equal(r.inputSource.pluginId,'suna-a2a-reaction');
      assert.equal(r.authority.isOwner,false);
      assert.equal(r.runtimeReviewInstruction,undefined);
      for(const name of ['suna_peer_message','start_task','screenshot','update_emoji'])assert.equal(r.tools[name],undefined);
      assert.match(r.inputPrompt,/仅补充，无需重复启动/);
      assert.match(r.inputPrompt,/agent_end/);
      assert.match(r.inputPrompt,/有成功回执的角色操作：suna_memory/);
      assert.doesNotMatch(r.inputPrompt,/ORIGIN_PRIVATE/);
      await r.tools.suna_memory({mode:'add',requestId:'during-reaction',content:'Supplement received'},{authorityRestricted:true});
      await r.tools.send_message({content:'<dialog>已收到补充。</dialog>',terminate:true},{authorityRestricted:true});
    }
  });
  await f.book.sendMessage({conversationId:'welcome',text:'ORIGIN_PRIVATE'});
  await wait(()=>f.rows('local-role-reaction').some(row=>row.status!=='pending'));
  const [reaction]=f.rows('local-role-reaction');
  assert.equal(reaction.status,'completed',JSON.stringify(reaction));
  assert.equal(f.requests.filter(r=>r.inputSource?.pluginId==='suna-a2a-reaction').length,1);
  assert.equal(f.book.snapshot().messages.filter(m=>m.conversationId===f.bChat.id&&m.text==='已收到补充。').length,1);
  assert(f.book.getCharacterMemories({characterId:f.b.id}).items.some(m=>m.desc==='Supplement received'));
  await f.book.close();
  let calls=0;
  const restored=createBookService({directInputTimers,dataDir:f.dir,runtime:{run:async()=>{calls++;}}});
  try{await restored.start();assert.equal(calls,0);}finally{await restored.close();}
});

test('a cancelled or crash-interrupted main reaction cannot send or restart itself',async t=>{
  const entered=deferred();let f;
  f=await fixture(t,async r=>{
    if(r.a2a)return r.tools.end_a2a_session({});
    if(r.character.id==='aiko'){
      await r.tools.suna_peer_message({requestId:'interrupt',targetId:f.b.id,content:'补充'});
      return silent(r);
    }
    entered.resolve();await new Promise(resolve=>r.signal.addEventListener('abort',resolve,{once:true}));throw r.signal.reason;
  });
  await f.book.sendMessage({conversationId:'welcome',text:'relay'});await entered.promise;
  const copy=await mkdtemp('/private/tmp/suna-reaction-restart-'),db=new DatabaseSync(path.join(f.dir,'book.sqlite'),{readOnly:true});
  try{await backup(db,path.join(copy,'book.sqlite'));}finally{db.close();}
  f.book.cancelConversation(f.bChat.id);
  await wait(()=>f.rows('local-role-reaction')[0]?.status==='cancelled');
  let replays=0;const restored=createBookService({directInputTimers,dataDir:copy,runtime:{run:async()=>{replays++;}}});
  try{
    await restored.start();await restored.close();
    const saved=new DatabaseSync(path.join(copy,'book.sqlite'),{readOnly:true});
    try{assert.equal(JSON.parse(saved.prepare("SELECT payload FROM entities WHERE kind='local-role-reaction'").get().payload).status,'interrupted');}finally{saved.close();}
    assert.equal(replays,0);
  }finally{await restored.close();await rm(copy,{recursive:true,force:true});}
});
