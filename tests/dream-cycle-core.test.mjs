// Temporary SQLite + real production dream_cycle; all model/transport ports are local stubs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';

const outputs={associate_memory:'isolated',memory_dream:{memories:[],relations:[]},persona_dream:null,dream:'# Isolated dream\nA fictional blue garden.',work_memory_convolution:'No previous working memory.'};
const deferred=()=>{let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve};};
const flush=async()=>{for(let i=0;i<25;i++)await Promise.resolve();await new Promise(setImmediate);};
async function until(check){const end=Date.now()+2500;while(Date.now()<end){if(check())return;await flush();}assert.fail('dream operation did not settle');}
async function fixture(t,{at='2026-11-04T19:59:00.000Z',request}={}){
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-dream-cycle-core-')),calls=[],intervals=new Map(),holds=[];let time=at,serial=0,book;
  const options={dataDir,clock:()=>time,runtime:{run:async()=>assert.fail('dream Workers must not enter DSH Agent')},channels:{send:async()=>assert.fail('dream cycle must not send Channel messages')},workerClient:{request:async call=>{calls.push(call);return request?request(call):{result:structuredClone(outputs[call.name])};}},builtinTimers:{setInterval(callback){const id=++serial;intervals.set(id,callback);return id;},clearInterval:id=>intervals.delete(id)}};
  book=createBookService(options);book.setSettings({timeZone:'Asia/Shanghai',toneEnabled:false,background:{enabled:true,diaryEnabled:false}});
  t.after(async()=>{for(const item of holds)item.resolve();await book.close();await rm(dataDir,{recursive:true,force:true});});
  const rows=kind=>{const db=new DatabaseSync(path.join(dataDir,'book.sqlite'),{readOnly:true});try{return db.prepare('SELECT version,payload FROM entities WHERE kind=? ORDER BY rowid').all(kind).map(row=>({...JSON.parse(row.payload),version:row.version}));}finally{db.close();}};
  return {dataDir,calls,rows,create(input){const {background,...fields}=input,person=book.createCharacter(fields);return background===undefined?person:book.updateCharacter(person.id,{background});},get book(){return book},setTime:value=>time=value,async tick(){for(const callback of intervals.values())callback();await flush();},async reopen(){await book.close();book=createBookService(options);return book;},hold(){const item=deferred();holds.push(item);return item;}};
}
const task=(f,id)=>f.rows('worker-task').find(item=>item.id===id);

test('04:00 is a read-only default; explicit custom/closed schedules and raw settings versions survive reopen',async t=>{
  const f=await fixture(t),initial=f.rows('settings')[0],raw=f.rows('settings')[0];
  assert.equal(Object.hasOwn(raw.background,'dreamCron'),false);
  const custom=f.create({name:'custom',background:{dreamCron:'15 6 * * 1',diaryEnabled:false}}),off=f.create({name:'off',background:{dreamCron:''}});
  let snapshot=f.book.snapshot();assert.equal(snapshot.settings.background.dreamCron,'0 4 * * *');assert.equal(snapshot.settings.version,initial.version);assert.equal(snapshot.capabilities.characterDreams,true);
  assert.equal(snapshot.characters.find(person=>person.id==='aiko').backgroundEffective.dreamCron,'0 4 * * *');
  assert.equal(snapshot.characters.find(person=>person.id===custom.id).backgroundEffective.dreamCron,'15 6 * * 1');assert.equal(snapshot.characters.find(person=>person.id===off.id).backgroundEffective.dreamEnabled,false);
  assert.deepEqual(f.rows('settings')[0],raw);await f.reopen();snapshot=f.book.snapshot();assert.equal(snapshot.settings.version,initial.version);assert.deepEqual(f.rows('settings')[0],raw);
  assert.equal(snapshot.characters.find(person=>person.id===off.id).background.dreamCron,'');
});

test('manual role API creates only that role direct and runs every dream stage even with automatic scheduling disabled',async t=>{
  const f=await fixture(t);f.book.setSettings({background:{enabled:false,dreamCron:''}});
  const person=f.create({name:'No chat role',background:{enabled:false,dreamCron:'',diaryEnabled:false}});
  const before=f.book.snapshot(),accepted=await f.book.runCharacterDream({characterId:person.id,taskId:'dream-ui:'+person.id+':isolated'});
  assert.equal(accepted.status,'accepted');assert.equal(accepted.type,'dream_cycle');assert.equal(accepted.characterId,person.id);assert.equal(accepted.duplicate,false);
  await until(()=>task(f,accepted.task_id)?.status==='completed');
  assert.deepEqual(f.calls.map(call=>call.name),['associate_memory','memory_dream','persona_dream','dream']);assert.deepEqual(f.calls.map(call=>call.timeoutMs),[180000,180000,180000,180000]);
  const snapshot=f.book.snapshot(),conv=snapshot.conversations.find(item=>item.id===accepted.conversationId);
  assert.equal(conv.channel,'desktop');assert.equal(conv.kind,'direct');assert.deepEqual(conv.participantIds,[person.id]);assert.equal(snapshot.conversations.length,before.conversations.length+1);assert.equal(snapshot.messages.length,before.messages.length);
  assert.equal(f.book.getCharacterDreams({characterId:person.id}).total,1);assert.equal(snapshot.background.dreams[0].fiction,true);assert.equal(snapshot.background.tasks.find(item=>item.id===accepted.task_id).status,'completed');
  const duplicate=await f.book.runCharacterDream({characterId:person.id,taskId:'dream-ui:'+person.id+':isolated'});assert.equal(duplicate.duplicate,true);assert.equal(duplicate.task_id,accepted.task_id);assert.equal(f.calls.length,4);
});

test('manual calls coalesce an existing background dream for the same role and retain its real original conversation',async t=>{
  let held;const entered=deferred();const f=await fixture(t,{request:async call=>{if(call.name==='associate_memory'){entered.resolve();await held.promise;}return {result:structuredClone(outputs[call.name])};}});held=f.hold();
  const group=f.book.createConversation({title:'existing dream source',kind:'group',channel:'desktop',participantIds:['aiko']});
  const original=await f.book.runBackground({characterId:'aiko',conversationId:group.id,name:'dream_cycle',taskId:'prior-dream'});await entered.promise;
  const results=await Promise.all([f.book.runCharacterDream({characterId:'aiko',taskId:'new-manual-a'}),f.book.runCharacterDream({characterId:'aiko',taskId:'new-manual-b'})]);
  assert.ok(results.every(item=>item.duplicate&&item.task_id===original.task_id&&item.conversationId===group.id));assert.equal(f.rows('worker-task').filter(item=>item.type==='dream_cycle').length,1);
  const peer=f.create({name:'peer'}),before=f.book.snapshot().conversations.length;
  await assert.rejects(f.book.runCharacterDream({characterId:peer.id,taskId:'prior-dream'}),{code:'TASK_ID_CONFLICT'});assert.equal(f.book.snapshot().conversations.length,before);
  held.resolve();await until(()=>task(f,original.task_id)?.status==='completed');
});

test('unknown role, invalid nonce and caller-supplied conversation cannot fall back to another role',async t=>{
  const f=await fixture(t),before=f.book.snapshot().conversations.length;
  for(const input of [{},{characterId:'missing'},{characterId:'aiko',taskId:''},{characterId:'aiko',taskId:'bad nonce'},{characterId:'aiko',taskId:'x'.repeat(201)},{characterId:'aiko',conversationId:'welcome'}])await assert.rejects(f.book.runCharacterDream(input));
  assert.equal(f.calls.length,0);assert.equal(f.rows('worker-task').length,0);assert.equal(f.book.snapshot().conversations.length,before);
});

test('daily cursor is 04:00 in settings timezone, includes no-chat roles and dispatches once despite repeated ticks and restart',async t=>{
  const f=await fixture(t),peer=f.create({name:'Never chatted',background:{diaryEnabled:false}});
  await f.book.start();let schedules=f.rows('meta').filter(item=>item.id.startsWith('dream-schedule:'));assert.equal(schedules.length,2);assert.ok(schedules.every(item=>item.next_run_at==='2026-11-04T20:00:00.000Z'));
  assert.equal(f.calls.length,0);f.setTime('2026-11-04T20:00:10.000Z');await Promise.all([f.tick(),f.tick(),f.tick()]);
  await until(()=>f.rows('worker-task').filter(item=>item.type==='dream_cycle'&&item.status==='completed').length===2);
  assert.deepEqual(new Set(f.rows('worker-task').map(item=>item.args.characterId)),new Set(['aiko',peer.id]));assert.equal(f.calls.length,8);
  await f.tick();assert.equal(f.calls.length,8);await f.reopen();await f.book.start();await f.tick();assert.equal(f.calls.length,8);
  schedules=f.rows('meta').filter(item=>item.id.startsWith('dream-schedule:'));assert.ok(schedules.every(item=>item.next_run_at==='2026-11-05T20:00:00.000Z'));assert.ok(schedules.every(item=>item.last_task_id));
  const roleConv=f.book.snapshot().conversations.find(conv=>conv.id===f.rows('worker-task').find(item=>item.args.characterId===peer.id).args.conversationId);assert.deepEqual(roleConv.participantIds,[peer.id]);assert.equal(f.book.snapshot().messages.length,0);
});

test('first startup inside the 04:00 minute runs today once instead of skipping an unchatted role until tomorrow',async t=>{
  const f=await fixture(t,{at:'2026-11-04T20:00:35.000Z'});await f.book.start();await until(()=>f.rows('worker-task').some(item=>item.status==='completed'));
  assert.equal(f.calls.length,4);await f.tick();assert.equal(f.calls.length,4);assert.equal(f.rows('meta').find(item=>item.id==='dream-schedule:aiko').last_due_at,'2026-11-04T20:00:00.000Z');
});

test('global and role automatic switches, explicit empty cron and changed timezone keep their distinct scheduling semantics',async t=>{
  const f=await fixture(t),off=f.create({name:'role off',background:{enabled:false,dreamCron:'0 4 * * *'}}),empty=f.create({name:'cron off',background:{dreamCron:''}}),custom=f.create({name:'custom time',background:{dreamCron:'0 6 * * *'}});
  await f.book.start();assert.equal(f.rows('meta').some(item=>item.id==='dream-schedule:'+off.id),false);assert.equal(f.rows('meta').some(item=>item.id==='dream-schedule:'+empty.id),false);
  assert.equal(f.rows('meta').find(item=>item.id==='dream-schedule:'+custom.id).next_run_at,'2026-11-04T22:00:00.000Z');
  f.book.setSettings({background:{enabled:false}});await f.tick();assert.ok(f.rows('meta').filter(item=>item.id.startsWith('dream-schedule:')).every(item=>item.disabled&&item.next_run_at===null));
  f.setTime('2026-11-04T21:00:00.000Z');await f.tick();assert.equal(f.calls.length,0);
  f.book.setSettings({background:{enabled:true},timeZone:'UTC'});await f.tick();assert.equal(f.rows('meta').find(item=>item.id==='dream-schedule:aiko').next_run_at,'2026-11-05T04:00:00.000Z');
  assert.equal(f.book.snapshot().characters.find(person=>person.id===off.id).backgroundEffective.dreamEnabled,false);assert.equal(f.book.snapshot().characters.find(person=>person.id===empty.id).backgroundEffective.dreamCron,'');assert.equal(f.book.snapshot().settings.background.diaryEnabled,false);
});

test('legacy timezone-less cursors recalculate safely and a terminal duplicate is never reported as running',async t=>{
  const f=await fixture(t,{at:'2026-11-04T20:00:10.000Z',request:async()=>{throw Object.assign(new Error('isolated failure'),{code:'MODEL_NOT_CONFIGURED'});}});
  await f.book.start();await until(()=>f.rows('worker-task').some(item=>item.status==='failed'));
  f.book.updateCharacter('aiko',{background:{dreamCron:''}});await f.tick();f.book.updateCharacter('aiko',{background:{dreamCron:'0 4 * * *'}});await f.tick();
  const scheduled=f.rows('meta').find(item=>item.id==='dream-schedule:aiko');assert.equal(scheduled.last_dispatch_status,'duplicate');assert.equal(scheduled.last_task_status,'failed');assert.equal(scheduled.error_code,'MODEL_NOT_CONFIGURED');assert.equal(f.calls.length,1);
  await f.book.close();const db=new DatabaseSync(path.join(f.dataDir,'book.sqlite'));const raw=db.prepare("SELECT payload FROM entities WHERE kind='meta' AND id='dream-schedule:aiko'").get();const old=JSON.parse(raw.payload);delete old.timeZone;old.next_run_at='2026-11-04T20:00:00.000Z';old.disabled=false;db.prepare("UPDATE entities SET payload=? WHERE kind='meta' AND id='dream-schedule:aiko'").run(JSON.stringify(old));db.close();
  await f.reopen();f.book.setSettings({timeZone:'UTC'});await f.book.start();assert.equal(f.calls.length,1);assert.equal(f.rows('meta').find(item=>item.id==='dream-schedule:aiko').next_run_at,'2026-11-05T04:00:00.000Z');
});
