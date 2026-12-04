import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createBookService } from '../src/core/book-service.mjs';

async function fixture(t,{reply,review,emotion,channels}={}) {
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-periodic-'));
  const calls=[];
  const runtime={async run({tools}) {
    if(reply)await reply(tools);
    else {
      await tools.send_message({content:'答复一',terminate:false});
      await tools.send_message({content:'答复二'});
    }
    return {};
  }};
  const workerClient={async request(request) {
    calls.push(request.name);
    if(request.name==='emotion_update'&&emotion)return emotion(request);
    if(request.name==='emotion_update')return {result:{description:'平静',pad:{p:0,a:0,d:0}}};
    assert.equal(request.name,'periodic_memory_review');
    const evidence=JSON.parse(request.messages.at(-1).content.split('本次回顾：').at(-1));
    return {result:review?await review(evidence):{action:'record',messageId:evidence[0].id,quote:evidence[0].text}};
  }};
  const open=()=>createBookService({dataDir,runtime,workerClient,channels,testMode:!channels});
  let book=open();
  book.setSettings({toneEnabled:false});
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  return {get book(){return book;},calls,async reopen(){await book.close();book=open();await book.start();}};
}
async function settled(book,status,characterId='aiko'){
  for(let i=0;i<250;i++){
    const task=book.listActivities({characterId}).tasks.find(row=>row.type==='periodic_review');
    if(task&&['failed','completed','cancelled'].includes(task.status)){assert.equal(task.status,status,JSON.stringify(task));return task;}
    await delay(10);
  }
  assert.fail('周期任务未完成');
}
const send=(book,text='普通发言',conversationId='welcome')=>book.sendMessage({conversationId,text});

test('default fifth replied round spans restart, counts bubbles once and keeps roles separate',async t=>{
  const f=await fixture(t);
  assert.equal(f.book.getSettings().memoryUpdateInterval,5);
  const other=f.book.createCharacter({name:'乙'}),conv=f.book.createConversation({participantIds:[other.id]});
  for(let i=0;i<4;i++)await send(f.book);
  await send(f.book,'另一角色的发言',conv.id);
  assert.deepEqual(f.calls,[]);
  await f.reopen();await send(f.book);
  const task=await settled(f.book,'completed');
  assert.deepEqual(f.calls,['periodic_memory_review','emotion_update']);
  assert.equal(f.book.getCharacterMemories({characterId:'aiko'}).items[0].desc.includes('普通发言'),true);
  await f.book.resumeBackground(task.id);
  assert.equal(f.calls.length,2);
});

test('periodic notes reject an oversized entry and resume with a grounded four-field result',async t=>{
  let long=true;
  const f=await fixture(t,{review:([message])=>({action:'record',messageId:message.id,quote:message.text,
    who:message.sender,where:'未知',what:long?' x'.repeat(101):message.text,feel:'未知'})});
  f.book.setSettings({memoryUpdateInterval:1});
  await send(f.book,'需要记下的约定');
  const task=await settled(f.book,'failed');assert.equal(task.code,'WORK_MEMORY_ENTRY_TOO_LONG');
  assert.equal(f.book.getCharacterMemories({characterId:'aiko'}).total,0);
  long=false;assert.equal((await f.book.resumeBackground(task.id)).status,'completed');
  const [entry]=f.book.getCharacterMemories({characterId:'aiko'}).items;
  assert.equal(entry.what,'需要记下的约定');assert.match(entry.where,/^本地私聊/);assert.equal(entry.feel,'未知');
});

test('role override, inheritance, validation and resumable partial receipts',async t=>{
  let invalid=true;
  const f=await fixture(t,{review:rows=>({action:'unchanged',messageId:rows[0].id,quote:invalid?'不存在':rows[0].text})});
  for(const value of [0,1001,1.5,'5',null])assert.throws(()=>f.book.setSettings({memoryUpdateInterval:value}),{code:'INVALID_SETTINGS'});
  f.book.setSettings({memoryUpdateInterval:3});
  f.book.updateCharacter('aiko',{memoryUpdateInterval:1});
  await send(f.book);
  const task=await settled(f.book,'failed');assert.equal(task.code,'INVALID_REVIEW_EVIDENCE');
  invalid=false;
  assert.equal((await f.book.resumeBackground(task.id)).status,'completed');
  assert.equal(f.book.getCharacterMemories({characterId:'aiko'}).total,0);
  f.book.updateCharacter('aiko',{memoryUpdateInterval:null});
  await send(f.book);
  assert.deepEqual(f.calls,['periodic_memory_review','periodic_memory_review','emotion_update']);
});

test('already committed memory and state tools in due round satisfy both obligations',async t=>{
  const f=await fixture(t,{reply:async tools=>{
    await tools.add_work_memory({content:'主动记录'});
    await tools.update_emotion({content:'平静'});
    await tools.send_message({content:'已回复'});
  }});
  f.book.setSettings({memoryUpdateInterval:1});
  await send(f.book);
  await settled(f.book,'completed');
  assert.deepEqual(f.calls,['emotion_update']);
  assert.equal(f.book.getCharacterMemories({characterId:'aiko'}).total,1);
});

test('state failure after recorded memory resumes only uncommitted work',async t=>{
  let fail=true;
  const f=await fixture(t,{emotion:()=>{
    if(fail)throw Object.assign(new Error('隔离测试中断'),{code:'FIXTURE_FAILURE'});
    return {result:{description:'平静',pad:{p:0,a:0,d:0}}};
  }});
  f.book.setSettings({memoryUpdateInterval:1});await send(f.book);
  const task=await settled(f.book,'failed');
  assert.equal(f.book.getCharacterMemories({characterId:'aiko'}).total,1);
  await f.reopen();fail=false;
  const result=await f.book.resumeBackground(task.id);
  assert.equal(result.status,'completed');
  assert.deepEqual(f.calls,['periodic_memory_review','emotion_update','emotion_update']);
  assert.equal(f.book.getCharacterMemories({characterId:'aiko'}).total,1);
});

test('permission revocation during review prevents the write and preserves a recoverable job',async t=>{
  let resolveEntered,release;
  const entered=new Promise(resolve=>{resolveEntered=resolve;});
  const wait=new Promise(resolve=>{release=resolve;});
  const f=await fixture(t,{review:async rows=>{resolveEntered();await wait;return {action:'record',messageId:rows[0].id,quote:rows[0].text};}});
  f.book.setSettings({memoryUpdateInterval:1});await send(f.book);await entered;
  const permission=policy=>f.book.setPermission({expectedVersion:f.book.getPermissions().version,characterId:'aiko',tool:'add_work_memory',scope:'role',field:'local',value:policy});
  permission('deny');release();
  const task=await settled(f.book,'cancelled');assert.equal(task.code,'RUN_CANCELLED');
  assert.equal(f.book.getCharacterMemories({characterId:'aiko'}).total,0);
  permission('allow');
  assert.equal((await f.book.resumeBackground(task.id)).status,'completed');
  assert.equal(f.book.getCharacterMemories({characterId:'aiko'}).total,1);
});

test('independent desktop group, Channel group and Channel private cadence; silent and duplicate events do not count',async t=>{
  let silent=false;
  const f=await fixture(t,{channels:{permissionStatus:()=>({ready:true,accountId:'fixture'}),send:async()=>({ok:true})},
    reply:async tools=>silent?tools.no_reply({}):tools.send_message({content:'答复'})});
  const b=f.book;
  b.setSettings({memoryUpdateInterval:2,groupScheduler:{enabled:false}});
  b.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'qq',accountId:'fixture',userId:'100'}]});
  const local=b.createConversation({kind:'group',participantIds:['aiko']});
  const channel=kind=>b.createConversation({kind,participantIds:['aiko'],channel:'onebot',replyEnabled:true,
    channelTarget:{platform:'qq',accountId:'fixture',targetId:'fixture-'+kind,kind:kind==='group'?'group':'private'}});
  const group=channel('group'),direct=channel('direct');
  const ingest=(conv,id)=>b.ingestChannelEvent({conversationId:conv.id,messageId:id,text:id,
    sender:{id:'visitor',name:'访客'},mentionIds:['aiko']});
  silent=true;await ingest(group,'silent');silent=false;
  await ingest(group,'g1');await ingest(group,'g1');await ingest(direct,'d1');
  await b.sendMessage({conversationId:local.id,text:'l1',mentionIds:['aiko']});
  assert.deepEqual(f.calls,[]);
  await ingest(group,'g2');await ingest(direct,'d2');
  await b.sendMessage({conversationId:local.id,text:'l2',mentionIds:['aiko']});
  for(let i=0;i<100;i++){
    const tasks=b.listActivities().tasks.filter(t=>t.type==='periodic_review');
    if(tasks.length===3&&tasks.every(t=>t.status==='completed')){
      assert.deepEqual(new Set(tasks.map(t=>t.conversationId)),new Set([local.id,direct.id,group.id]));return;
    }
    await delay(10);
  }
  assert.fail(JSON.stringify(b.listActivities().tasks));
});

test('internal TTM may reply but leaves the ordinary-round counter untouched',async t=>{
  let replies=0;
  const f=await fixture(t,{channels:{},reply:async tools=>{await tools.send_message({content:'已收到'});replies++;}});
  f.book.setSettings({memoryUpdateInterval:2});
  await f.book.sendPluginTTM({pluginId:'suna-fixture',characterId:'aiko',conversationId:'welcome',
    deliveryId:'internal-fixture',content:'内部任务',mode:'queue'});
  for(let i=0;i<100&&replies===0;i++)await delay(10);
  assert.equal(replies,1);
  await send(f.book);assert.deepEqual(f.calls,[]);
  await send(f.book);await settled(f.book,'completed');
});

test('shutdown and reopen recover a partial periodic job without duplicating its memory',async t=>{
  let first=true,begin;
  const started=new Promise(resolve=>{begin=resolve;});
  const f=await fixture(t,{emotion:async({signal})=>{
    if(first){first=false;begin();await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));signal.throwIfAborted();}
    return {result:{description:'平静',pad:{p:0,a:0,d:0}}};
  }});
  f.book.setSettings({memoryUpdateInterval:1});await send(f.book);await started;
  await f.reopen();
  await settled(f.book,'completed');
  assert.deepEqual(f.calls,['periodic_memory_review','emotion_update','emotion_update']);
  assert.equal(f.book.getCharacterMemories({characterId:'aiko'}).total,1);
});
