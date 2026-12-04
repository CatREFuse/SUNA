import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createProactiveScheduler,proactiveScope} from '../src/core/proactive-scheduler.mjs';
import {createBookService} from '../src/core/book-service.mjs';

const step = 60000;
const settle = () => new Promise(done=>setImmediate(done));
const desktop = {characterId:'aiko',conversationId:'main',peerId:'local-owner'};
const channel = {characterId:'aiko',conversationId:'dm',accountId:'bot1',peerId:'owner'};

function fixture(t,{startHour=10,startMinute=0,targets=[desktop],dispatch}={}) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE messages(id TEXT PRIMARY KEY,conversation_id TEXT,sequence INTEGER,payload TEXT); CREATE TABLE runs(id TEXT PRIMARY KEY,conversation_id TEXT,character_id TEXT,trigger_id TEXT,payload TEXT)');
  const date = new Date(2026,10,24,startHour,startMinute).getTime();
  let now = date, sequence = 0;
  const calls = [], schedulers = [];
  function build(){
    const scheduler=createProactiveScheduler({db,clock:()=>new Date(now).toISOString(),scopes:()=>targets,
      scopeFor:(id,conv)=>targets.find(s=>s.characterId===id&&s.conversationId===conv),
      dispatch:async job=>{calls.push(job);await dispatch?.(job);}});
    schedulers.push(scheduler);
    return scheduler;
  }
  function input(scope=desktop,patch={}) {
    const id='msg-'+(++sequence);
    const value={createdAt:new Date(now).toISOString(),role:'user',sender:{type:'human',id:scope.peerId,...(!scope.accountId?{source:'desktop'}:{})},...(scope.accountId?{externalId:id}:{}),...patch};
    db.prepare('INSERT INTO messages VALUES(?,?,?,?)').run(id,scope.conversationId,sequence,JSON.stringify(value));
    return id;
  }
  t.after(async()=>{await Promise.all(schedulers.map(s=>s.close()));db.close();});
  return {build,input,calls,run:(id,scope,triggerId,meta={})=>db.prepare('INSERT INTO runs VALUES(?,?,?,?,?)').run(id,scope.conversationId,scope.characterId,triggerId,JSON.stringify(meta)),set:minutes=>{now=date+minutes*step;}};
}

test('idle milestones repeat daily, survive repeated ticks and use independent scopes',async t=>{
  const f=fixture(t,{targets:[desktop,channel]}), s=f.build();
  f.input();f.set(5);f.input(channel);
  for(const minutes of [10,15,30,35,60,65,180,185,360,365,720,725,1440,1445,2880,2885]){
    f.set(minutes);s.tick();s.tick();await settle();
  }
  for(const scope of [desktop,channel])assert.deepEqual(f.calls.filter(c=>c.conversationId===scope.conversationId).map(c=>c.milestoneMinutes),[10,30,60,180,360,720,1440,2880]);
  assert.equal(f.calls.find(c=>c.conversationId==='dm').accountId,'bot1');
});

test('restart consumes offline deadlines and overlapping schedulers cannot repeat a dispatch',async t=>{
  const f=fixture(t),first=f.build();f.input();f.set(10);first.tick();await settle();await first.close();
  f.set(35);const restored=f.build(),duplicate=f.build();restored.tick();duplicate.tick();await settle();
  assert.deepEqual(f.calls.map(c=>c.milestoneMinutes),[10]);
  f.set(67);restored.tick();duplicate.tick();await settle();
  assert.deepEqual(f.calls.map(c=>c.milestoneMinutes),[10,60]);
});

test('due time and actual delivery time must both be outside the local quiet window',async t=>{
  const f=fixture(t,{startHour:1,startMinute:50}),s=f.build();
  f.input();f.set(10);s.tick();f.set(430);s.tick();await settle();
  assert.equal(f.calls.length,0,'02:00 and most recent 07:50 milestone consumed');
  f.set(720);s.tick();await settle();assert.deepEqual(f.calls.map(c=>c.milestoneMinutes),[720]);

  const other=fixture(t,{startHour:1,startMinute:45}),s2=other.build();
  other.input();other.set(15);s2.tick();await settle();assert.equal(other.calls.length,0,'01:55 due, 02:00 observed');
  const boundary=fixture(t,{startHour:8,startMinute:50}),s3=boundary.build();boundary.input();boundary.set(10);s3.tick();await settle();assert.equal(boundary.calls.length,1);
});

test('role output and internal events preserve the anchor; genuine new input interrupts and resets it',async t=>{
  let finish;
  const f=fixture(t,{dispatch:()=>new Promise(done=>{finish=done;})}),s=f.build();
  const anchor=f.input();f.set(10);s.tick();await settle();
  const job=f.calls[0];assert.equal(job.activityMessageId,anchor);
  f.input(desktop,{role:'assistant',sender:{type:'character',id:'aiko'}});s.recheck('main');
  f.input(desktop,{role:'system',sender:{type:'system'}});s.recheck('main');
  assert.equal(job.isCurrent(),true);
  f.set(12);const second=f.input();s.recheck('main');assert.equal(job.signal.aborted,true);
  finish();await settle();f.set(22);s.tick();await settle();assert.equal(f.calls[1].activityMessageId,second);
  s.cancel('main');assert.equal(f.calls[1].signal.aborted,true);finish();
});

test('delivered replies to the scoped human reset the timer; failed, proactive, and callback messages do not',async t=>{
  const f=fixture(t,{targets:[channel]}),s=f.build(),anchor=f.input(channel);
  f.run('ordinary',channel,anchor);f.run('proactive',channel,anchor,{proactive:true});
  const reply={role:'assistant',sender:{id:'aiko',type:'character'},status:'delivered',runId:'ordinary'};
  f.set(4);const ordinary=f.input(channel,reply);f.set(6);
  for(const patch of [{status:'sending'},{status:'failed'},{source:{type:'system-error'}},{runId:'proactive'},{runId:'internal-no-human-trigger'}]) f.input(channel,{...reply,...patch});
  f.set(10);s.tick();await settle();assert.equal(f.calls.length,0);
  f.set(14);s.tick();await settle();assert.equal(f.calls[0].activityMessageId,ordinary);
});

test('role opt-in and current main/private administrator binding are required',()=>{
  const role={id:'aiko',proactiveMessagesEnabled:true},main={id:'main',kind:'direct',channel:'desktop',participantIds:['aiko']};
  const dm={...main,id:'dm',channel:'onebot',channelTarget:{kind:'private',externalTargetId:'owner',accountId:'bot1'}};
  const ports={mainConversation:()=>main,permissionStatus:()=>({accountId:'bot1',characterId:'aiko',ready:true,administratorUid:'owner'}),canReply:()=>true};
  assert.deepEqual(proactiveScope(role,main,ports),desktop);assert.deepEqual(proactiveScope(role,dm,ports),channel);
  for(const conv of [{...main,id:'old'},{...dm,kind:'group'},{...dm,replyEnabled:false},{...dm,channelTarget:{...dm.channelTarget,externalTargetId:'stranger'}},{...dm,channelTarget:{...dm.channelTarget,accountId:'other'}}])assert.equal(proactiveScope(role,conv,ports),null);
  assert.equal(proactiveScope({id:'aiko'},main,ports),null);
  assert.equal(proactiveScope(role,dm,{...ports,canReply:()=>false}),null);
});

test('legacy roles project opt-out; setting is validated, versioned and persisted; isolated books omit the scheduler',async t=>{
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-proactive-settings-'));
  let book=createBookService({dataDir});
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  const role=book.snapshot().characters.find(r=>r.id==='aiko');
  assert.equal(role.proactiveMessagesEnabled,false);
  assert.throws(()=>book.updateCharacter(role.id,{proactiveMessagesEnabled:1}),{code:'INVALID_ARGUMENT'});
  const result=book.updateCharacter(role.id,{proactiveMessagesEnabled:true,expectedVersion:role.version});
  assert.equal(result.proactiveMessagesEnabled,true);
  assert.throws(()=>book.updateCharacter(role.id,{proactiveMessagesEnabled:false,expectedVersion:role.version}),{code:'VERSION_CONFLICT'});
  await book.close();book=createBookService({dataDir,testMode:true,proactiveMessages:true});
  assert.equal(book.snapshot().characters.find(r=>r.id===role.id).proactiveMessagesEnabled,true);
  const db=new DatabaseSync(path.join(dataDir,'book.sqlite'));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='proactive_claims'").get().n,0);db.close();
});
