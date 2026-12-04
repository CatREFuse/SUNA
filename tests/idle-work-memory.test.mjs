import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createIdleWorkMemory, IDLE_MEMORY_TTM} from '../src/core/idle-work-memory.mjs';
import {createBookService} from '../src/core/book-service.mjs';

function fakeTime(){
  let time=Date.parse('2026-01-01T12:00:00Z'),serial=0;
  const jobs=new Map();
  return {clock:()=>new Date(time).toISOString(),timers:{
    setTimeout(fn,ms){jobs.set(++serial,{fn,at:time+ms});return serial;},
    clearTimeout(id){jobs.delete(id);}
  },async advance(ms){
    await Promise.resolve();
    time+=ms;
    for(const [id,job] of [...jobs])if(job.at<=time){jobs.delete(id);job.fn();}
    await Promise.resolve();
  }};
}

test('idle timers isolate roles and conversations, survive restart, and follow committed speech and memory only',async t=>{
  const db=new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON;CREATE TABLE messages(id TEXT PRIMARY KEY); CREATE TABLE runs(id TEXT PRIMARY KEY,character_id TEXT,conversation_id TEXT);');
  const clock=fakeTime(),delivered=[];
  const make=()=>createIdleWorkMemory({db,...clock,dispatch:row=>delivered.push(row.message_id),onError:assert.fail});
  let scheduler=make();
  t.after(()=>{scheduler.close();db.close();});
  function speak(role,conv,seq,overrides={}){
    const id=role+conv+seq,runId=overrides.runId??'run'+id;
    db.prepare('insert into messages values(?)').run(id);
    db.prepare('insert or ignore into runs(id,character_id,conversation_id) values(?,?,?)').run(runId,role,conv);
    scheduler.received({id,conversationId:conv,sequence:seq,runId,role:'assistant',sender:{type:'character',id:role},status:'delivered',...overrides});
    return runId;
  }
  speak('a','one',1);speak('b','one',1);const early=speak('a','two',1);
  await clock.advance(60000);
  speak('a','one',2);scheduler.wrote('a','two',early,'memory-before-next-bubble');
  speak('a','two',2,{runId:early});
  speak('b','one',2,{role:'user',sender:{type:'human',id:'u'}});
  for(const [seq,source] of ['manual','plugin','system-error'].entries())
    speak('b','one',seq+3,{source:{type:source}});
  speak('b','one',6,{status:'unknown'});
  await clock.advance(59999);assert.deepEqual(delivered,[]);
  scheduler.close();scheduler=make();scheduler.start();scheduler.start();
  await clock.advance(1);assert.deepEqual(delivered,['bone1']);
  await clock.advance(59999);assert.deepEqual(delivered,['bone1']);
  await clock.advance(1);assert.deepEqual(delivered,['bone1','aone2']);
  scheduler.close();scheduler=make();scheduler.start();
  await clock.advance(240000);assert.equal(delivered.length,2);
});

test('service dispatches the exact reminder once after confirmed role output, in its original conversation',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'suna-idle-work-memory-')),time=fakeTime(),calls=[];
  const reminderSeen=Promise.withResolvers();
  let service;
  const runtime={async run(args){
    calls.push(args.runId);
    if(calls.length===1){await args.tools.send_message({content:'合成回复'});}
    else {reminderSeen.resolve(args);await args.tools.add_work_memory({who:'双方',where:'会话',what:'合成验证',feel:'平静'});}
    return {};
  }};
  service=createBookService({dataDir:root,runtime,clock:time.clock,idleMemoryTimers:time.timers});
  t.after(async()=>{await service.close();await rm(root,{recursive:true,force:true});});
  service.setSettings({toneEnabled:false});
  await service.sendMessage({conversationId:'welcome',text:'合成输入'});
  await time.advance(119999);assert.equal(calls.length,1);
  await time.advance(1);const reminder=await reminderSeen.promise;
  assert.deepEqual(Object.keys(reminder.tools),['add_work_memory']);assert.deepEqual(reminder.terminalTools,['add_work_memory']);
  assert.equal(reminder.inputPrompt,IDLE_MEMORY_TTM);assert.equal(reminder.inputSource.kind,'suna-memory-action');
  const db=new DatabaseSync(path.join(root,'book.sqlite'),{readOnly:true});
  try {
    const trigger=JSON.parse(db.prepare("SELECT payload FROM entities WHERE kind='trigger' AND json_extract(payload,'$.source.type')='idle-work-memory'").get().payload);
    assert.equal(trigger.text,IDLE_MEMORY_TTM);assert.equal(trigger.source.originRunId,calls[0]);assert.equal(trigger.conversationId,'welcome');
    assert.equal(trigger.kind,'event-message');assert.equal(trigger.sender.type,'system');
    for(let i=0;i<100&&db.prepare('select status from runs where id=?').get(calls[1])?.status==='running';i++)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(calls.length,2);
    const last=db.prepare('select status from runs where id=?').get(calls[1]);assert.equal(last.status,'completed');
    const record=JSON.parse(db.prepare("select payload from entities where kind='memory' and json_extract(payload,'$.reminderRunId')=?").get(calls[1]).payload);
    assert.equal(record.sourceRunId,calls[0]);assert.equal(record.reminderRunId,calls[1]);assert.ok(record.sourceMessageIds.includes(trigger.source.originMessageId));
    assert.equal(record.sourceChannel.kind,'private');assert.equal(record.sourceChannel.platform,'desktop');
    await time.advance(240000);assert.equal(calls.length,2);
    assert.equal(db.prepare("select count(*) as n from messages where conversation_id='welcome' and json_extract(payload,'$.role')='assistant'").get().n,1);
  }finally{db.close();}
});

test('late receipt reconciliation cannot replace a newer speech; another run writing memory does not satisfy this turn',async t=>{
  const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON;CREATE TABLE messages(id TEXT PRIMARY KEY); CREATE TABLE runs(id TEXT PRIMARY KEY,character_id TEXT,conversation_id TEXT);');
  const time=fakeTime(),jobs=[];
  const scheduler=createIdleWorkMemory({db,...time,dispatch:row=>jobs.push(row),onError:assert.fail});
  t.after(()=>{scheduler.close();db.close();});
  for(const i of [1,2]){
    db.prepare('insert into messages values(?)').run('m'+i);
    db.prepare("insert into runs(id,character_id,conversation_id) values(?,'r','c')").run('r'+i);
  }
  const speech=i=>({role:'assistant',sender:{type:'character',id:'r'},status:'delivered',runId:'r'+i,id:'m'+i,conversationId:'c',sequence:i});
  scheduler.received(speech(2));await time.advance(90000);
  scheduler.received(speech(1));scheduler.wrote('r','c','r1','m-old');await time.advance(30000);
  assert.deepEqual(jobs.map(row=>row.message_id),['m2']);
  const source={type:'idle-work-memory',originRunId:'r2',originMessageId:'m2',originSequence:2};
  assert.equal(scheduler.current('r','c',source),true);
  scheduler.wrote('r','c','r2','current-memory');
  assert.equal(scheduler.current('r','c',source),false);
});


test('a human arriving during the memory-only event retains a separate ordinary run and real admission receipt',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'suna-idle-human-boundary-')),time=fakeTime(),entered=Promise.withResolvers(),release=Promise.withResolvers(),calls=[];let steers=0;
 const service=createBookService({dataDir:root,clock:time.clock,idleMemoryTimers:time.timers,directInputTimers:{now:()=>Date.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))},runtime:{deliverUserInput:async()=>{steers++;throw Error('human must not enter memory-only tools');},run:async args=>{
  calls.push(args);args.onEvent({type:'input-admitted',contextId:args.contextId,messageId:'sdk-'+args.runId,sessionId:'fixture',inputDigest:createHash('sha256').update(args.inputPrompt).digest('hex')});
  if(args.inputSource?.kind==='suna-memory-action'){entered.resolve(args);await release.promise;await args.tools.add_work_memory({who:'双方',where:'本地私聊',what:'记住前一轮',feel:'平静'});}
  else await args.tools.send_message({text:calls.length===1?'first output':'fresh human answer'});return {};
 }}});service.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false}});t.after(async()=>{release.resolve();await service.close();await rm(root,{recursive:true,force:true});});
 await service.sendMessage({conversationId:'welcome',text:'first human'});await time.advance(120000);await entered.promise;
 const next=await service.sendMessage({conversationId:'welcome',text:'human during memory',requestId:'during-memory',strategy:'steer'});assert.equal(next.acceptance,'persisted');await new Promise(r=>setTimeout(r,65));assert.equal(steers,0);assert.equal(calls.length,2);
 assert.deepEqual(Object.keys(calls[1].tools),['add_work_memory']);release.resolve();
 for(let i=0;i<200&&calls.length!==3;i++)await new Promise(r=>setTimeout(r,5));assert.equal(calls.length,3);assert.match(calls[2].inputPrompt,/human during memory/);assert.equal(service.getSendReceipt({conversationId:'welcome',requestId:'during-memory'}).directInput.status,'admitted');
});
