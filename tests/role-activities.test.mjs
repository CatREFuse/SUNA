import {directBatchClock} from './fixtures/direct-batch-clock.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createBookService } from '../src/core/book-service.mjs';
import { createRoleActivities } from '../src/core/role-activities.mjs';
import { DEFAULT_MOMENTS, mergeMoments, momentDue, nextMomentAt, MOMENT_TOOL } from '../src/core/role-activity-time.mjs';

const fixturePng=Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check){for(let i=0;i<250;i++){if(check())return;await sleep(8);}assert.fail('Book did not settle');}
const isMoment=r=>r.inputSource?.pluginId==='suna-role-moments';
function rows(directory,kind){
  const db=new DatabaseSync(path.join(directory,'book.sqlite'),{readOnly:true});
  try{return (kind==='runs'?db.prepare('SELECT payload FROM runs ORDER BY rowid').all():db.prepare('SELECT payload FROM entities WHERE kind=? ORDER BY rowid').all(kind)).map(row=>JSON.parse(row.payload));}
  finally{db.close();}
}
async function fixture(t,{directInputTimers}={}){
  const directory=await mkdtemp(path.join(os.tmpdir(),'suna-role-activities-')),requests=[],sends=[];
  let now='2026-11-11T00:59:00.000Z',timer,book,handler=async r=>{
    if(isMoment(r))await r.tools[MOMENT_TOOL]({text:'到图书馆看书',location:'图书馆'});
    else await r.tools.no_reply({});
  };
  function open(){
    book=createBookService({dataDir:directory,directInputTimers,clock:()=>now,builtinTimers:{setInterval(fn){timer=fn;return {}},clearInterval(){}},
      runtime:{run:async request=>{requests.push(request);await handler(request);return {sessionId:'test-shared-context'};}},
      workerClient:{request:async()=>assert.fail('Unexpected Worker provider call')},channels:{send:async input=>{sends.push(input);assert.fail('Unexpected Channel send');},canReply:()=>false}});
    return book;
  }
  open();book.setSettings({timeZone:'Asia/Shanghai',background:{diaryEnabled:false,dreamCron:''},toneEnabled:false});
  t.after(async()=>{await book?.close();await rm(directory,{recursive:true,force:true});});
  return {directory,requests,sends,get book(){return book;},setTime(value){now=value;},setHandler(value){handler=value;},
    tick(){timer();},async restart(){await book.close();open();await book.start();},rows:kind=>rows(directory,kind)};
}

test('default civil slots include prior-day 24:00; spring gaps skip and autumn duplicates use first instant',()=>{
  let now='2026-11-11T00:59:59Z';const expected=['01:00','04:00','07:00','10:00','13:00','16:00'];
  for(const [i,utc] of expected.entries()){
    const next=nextMomentAt(DEFAULT_MOMENTS,now,'Asia/Shanghai');assert.equal(next.slice(11,16),utc);
    const slot=momentDue(DEFAULT_MOMENTS,next,'Asia/Shanghai');
    assert.equal(slot.date,'2026-11-11');assert.equal(slot.minute,540+i*180);now=next;
  }
  assert.equal(nextMomentAt(DEFAULT_MOMENTS,now,'Asia/Shanghai'),'2026-11-12T01:00:00.000Z');
  const dst=mergeMoments(undefined,{startTime:'01:30',endTime:'03:30',intervalMinutes:60});
  assert.equal(nextMomentAt(dst,'2026-03-08T06:31:00Z','America/New_York'),'2026-03-08T07:30:00.000Z');
  assert.ok(momentDue(dst,'2026-11-01T05:30:20Z','America/New_York'));
  assert.equal(momentDue(dst,'2026-11-01T06:30:20Z','America/New_York'),null);
  const midnight=mergeMoments(undefined,{startTime:'00:00',endTime:'24:00',intervalMinutes:1440});
  assert.equal(momentDue(midnight,'2026-11-12T00:00:00Z','UTC').date,'2026-11-11');
});

test('real Book reuses main private context for internal TTUF, persists stable posts and never replays a slot',async t=>{
  const f=await fixture(t);await f.book.sendMessage({conversationId:'welcome',text:'普通对话'});
  const context=f.requests[0].contextId, messageIds=f.book.snapshot().messages.map(m=>m.id);
  await f.book.start();
  f.setTime('2026-11-11T01:00:20.000Z');f.tick();f.tick();
  await until(()=>f.book.listCharacterMoments('aiko').items.length===1);
  const post=f.book.listCharacterMoments('aiko').items[0], call=f.requests.find(isMoment);
  assert.deepEqual(Object.keys(call.tools),[MOMENT_TOOL]);
  assert.equal(call.contextId,context);assert.equal(call.conversation.id,'welcome');
  assert.equal(call.inputSource.kind,'suna-ttuf');assert.equal(call.inputSource.deliveryId,post.id);
  assert.match(call.inputPrompt,/推演当前行程/);
  assert.equal(call.authority.isOwner,false);
  assert.deepEqual(post,{id:post.id,characterId:'aiko',text:'到图书馆看书',location:'图书馆',images:[],scheduledAt:'2026-11-11T01:00:00.000Z',createdAt:'2026-11-11T01:00:20.000Z'});
  assert.deepEqual(f.book.snapshot().messages.map(m=>m.id),messageIds);
  await f.restart();f.tick();
  await sleep(30);assert.equal(f.requests.filter(isMoment).length,1);
  f.setTime('2026-11-11T10:01:00.000Z');f.tick();await sleep(30);
  assert.equal(f.requests.filter(isMoment).length,1,'no past-slot catchup');
  f.setTime('2026-11-11T16:00:20.000Z');f.tick();
  await until(()=>f.book.listCharacterMoments('aiko').items.length===2);
  assert.equal(f.rows('moment-occurrence').at(-1).date,'2026-11-11');
  const first=f.book.listCharacterMoments('aiko',{limit:1});
  const second=f.book.listCharacterMoments('aiko',{limit:1,before:first.nextCursor});
  assert.equal(second.items[0].id,post.id);assert.equal(second.nextCursor,null);assert.deepEqual(f.sends,[]);
});

test('scheduled moment admission preserves the last chat projection until normal input carries the changes',async t=>{
  const f=await fixture(t);
  const send=()=>f.book.sendMessage({conversationId:'welcome',text:'隔离输入'});
  let seed=true;
  f.setHandler(async request=>{
    request.onEvent({type:'input-admitted',contextId:request.contextId,messageId:request.runId,sessionId:'isolated',inputDigest:createHash('sha256').update(request.inputPrompt).digest('hex')});
    if(isMoment(request))return request.tools[MOMENT_TOOL]({text:'隔离动态'});
    if(seed){seed=false;await request.tools.add_work_memory({content:'隔离约定',impression_score:8});}
    return request.tools.no_reply({});
  });
  await send();
  const previous=f.rows('context')[0];
  f.book.updateCharacterState('aiko',{environment:'隔离新环境'});
  await f.book.start();
  f.setTime('2026-11-11T01:00:20.000Z');f.tick();
  await until(()=>f.book.listCharacterMoments('aiko').items.length===1);
  assert.doesNotMatch(f.requests.find(isMoment).inputPrompt,/隔离约定|隔离新环境/);
  const afterMoment=f.rows('context')[0];
  assert.notEqual(afterMoment.admittedMessageId,previous.admittedMessageId);
  assert.equal(afterMoment.stateFingerprint,previous.stateFingerprint);
  assert.equal(afterMoment.memoryFingerprint,previous.memoryFingerprint);
  await send();
  assert.match(f.requests.at(-1).inputPrompt,/<work_memory_updated>[^<]*隔离约定/);
  assert.match(f.requests.at(-1).inputPrompt,/<state_updated>[^<]*隔离新环境/);
  await send();
  assert.doesNotMatch(f.requests.at(-1).inputPrompt,/<state_updated>|<work_memory_updated>/);

  // Older direct contexts may claim delivery even after a later normal admission.
  const db=new DatabaseSync(path.join(f.directory,'book.sqlite'));
  try{db.prepare("UPDATE entities SET payload=json_remove(payload,'$.chatProjectionAdmitted') WHERE kind='context' AND id='aiko:welcome'").run();}
  finally{db.close();}
  await send();
  assert.match(f.requests.at(-1).inputPrompt,/<work_memory_updated>[^<]*隔离约定/);
  await send();
  assert.doesNotMatch(f.requests.at(-1).inputPrompt,/<work_memory_updated>/);
});

test('role/global policy changes invalidate a pending publication and CAS preserves unrelated settings',async t=>{
  const f=await fixture(t);let release,publishFailure;
  const gate=new Promise(resolve=>release=resolve);
  f.setHandler(async r=>{
    if(!isMoment(r))return r.tools.no_reply({});
    await gate;
    try{await r.tools[MOMENT_TOOL]({text:'must not publish'});}catch(error){publishFailure=error.code;throw error;}
  });
  await f.book.start();f.setTime('2026-11-11T01:00:30.000Z');f.tick();await until(()=>f.requests.some(isMoment));
  const before=f.book.getMomentSettings('aiko');
  assert.throws(()=>f.book.updateMomentSettings('aiko',{enabled:'false',expectedVersion:before.version}),{code:'INVALID_ARGUMENT'});
  assert.throws(()=>f.book.updateMomentSettings('aiko',{startTime:'24:00',expectedVersion:before.version}),{code:'INVALID_ARGUMENT'});
  const changed=f.book.updateMomentSettings('aiko',{enabled:false,startTime:'08:15',intervalMinutes:90,expectedVersion:before.version});
  assert.equal(changed.endTime,'24:00');assert.equal(changed.effectiveEnabled,false);
  assert.throws(()=>f.book.updateMomentSettings('aiko',{enabled:true,expectedVersion:before.version}),{code:'VERSION_CONFLICT'});
  release();await until(()=>publishFailure);assert.equal(publishFailure,'RUN_CANCELLED');assert.equal(f.book.listCharacterMoments('aiko').items.length,0);
  f.book.updateCharacter('aiko',{background:{dreamCron:'5 4 * * *'}});
  assert.equal(f.book.getMomentSettings('aiko').intervalMinutes,90);
  const schedule=f.book.listSchedule('aiko'), dream=schedule.items.find(item=>item.id==='dream');
  const disabled=f.book.setScheduleEnabled('aiko','dream',{enabled:false,expectedVersion:dream.version});
  assert.equal(disabled.cron,'5 4 * * *');assert.equal(disabled.effectiveEnabled,false);
  const diary=f.book.listSchedule('aiko').items.find(item=>item.id==='diary');
  f.book.setScheduleEnabled('aiko','diary',{enabled:false,expectedVersion:diary.version});
  await f.restart();assert.equal(f.book.getMomentSettings('aiko').enabled,false);
  assert.equal(f.book.listSchedule('aiko').items.find(item=>item.id==='dream').enabled,false);
  assert.equal(f.book.listSchedule('aiko').items.find(item=>item.id==='diary').enabled,false);
  f.setTime('2026-11-11T04:00:20.000Z');f.tick();await sleep(30);assert.equal(f.requests.filter(isMoment).length,1);
});

test('only authorized, previously published same-role local images may enter a post; album uses verified hash',async t=>{
  const f=await fixture(t);
  const workspace=path.join(f.directory,'workspaces/aiko');await mkdir(workspace,{recursive:true});await writeFile(path.join(workspace,'pic.gif'),fixturePng);
  let imgId,invalidRef,duplicate,mutationDenied;
  f.setHandler(async r=>{
    if(!isMoment(r)){await r.tools.send_message({content:'<img src="pic.gif" alt="角色素材"/>',terminate:true});return;}
    assert.match(r.inputPrompt,new RegExp(imgId+'#0'));
    try{await r.tools[MOMENT_TOOL]({text:'图片',imageRefs:['/etc/hosts']});}catch(error){invalidRef=error.code;}
    const args={text:'旧照片',imageRefs:[imgId+'#0']};
    const [first,second]=await Promise.all([r.tools[MOMENT_TOOL](args),r.tools[MOMENT_TOOL](args)]);
    duplicate=first.postId===second.postId&&Number(first.duplicate)+Number(second.duplicate)===1;
    try{await r.tools[MOMENT_TOOL]({text:'换正文'});}catch(error){mutationDenied=error.code;}
  });
  await f.book.sendMessage({conversationId:'welcome',text:'角色图'});
  const msg=f.book.snapshot().messages.find(m=>m.sender.type==='character');
  assert.ok(msg?.blocks[0]?.url);imgId=msg.id;
  await f.book.start();f.setTime('2026-11-11T01:00:20.000Z');f.tick();await until(()=>mutationDenied);
  assert.equal(invalidRef,'MOMENT_IMAGE_INVALID');assert.equal(mutationDenied,'MOMENT_ALREADY_PUBLISHED');assert.equal(duplicate,true);
  const post=f.book.listCharacterMoments('aiko').items[0], photo=post.images[0];
  assert.equal(photo.url,msg.blocks[0].url);assert.deepEqual(f.book.listPublishedMomentImages('aiko').items,[{
    characterId:'aiko',postId:post.id,createdAt:post.createdAt,images:[{url:photo.url,sha256:photo.url.slice(13,77)}],
  }]);
  const perms=f.book.getPermissions({characterId:'aiko',conversationId:'welcome'});
  f.book.setPermission({expectedVersion:perms.version,characterId:'aiko',tool:'suna_read_attachment',scope:'role',field:'local',value:'deny'});
  let denied;
  f.setHandler(async r=>{
    assert.doesNotMatch(r.inputPrompt,new RegExp(imgId+'#0'));
    try{await r.tools[MOMENT_TOOL]({text:'deny',imageRefs:[imgId+'#0']});}catch(error){denied=error.code;}
    await r.tools[MOMENT_TOOL]({text:'文字仍可发表'});
  });
  f.setTime('2026-11-11T04:00:20.000Z');f.tick();await until(()=>f.book.listCharacterMoments('aiko').items.length===2);
  assert.equal(denied,'MOMENT_IMAGE_DENIED');assert.equal(f.book.listPublishedMomentImages('aiko',{limit:1}).nextCursor,null);
  const other=f.book.createCharacter({name:'其他角色'});
  assert.deepEqual(f.book.listPublishedMomentImages(other.id).items,[]);
  assert.throws(()=>f.book.listCharacterMoments(other.id,{before:f.book.listCharacterMoments('aiko',{limit:1}).nextCursor}),{code:'INVALID_ARGUMENT'});
});

test('one-time schedule toggles persist, due execution uses original context, expiration preserves history',async t=>{
  const f=await fixture(t);
  let ids;
  f.setHandler(async r=>{
    if(r.route==='event-message'){await r.tools.no_reply({});return;}
    const result=[];
    for(const [text,runAt] of [['old','2026-11-11T00:59:01Z'],['run','2026-11-11T01:01:00Z'],['off','2026-11-11T01:01:00Z']]){
      const created=await r.tools.cron({mode:'add',content:text,runAt});
      assert.equal(created.success,true,JSON.stringify(created));result.push(created.data.task.id);
    }
    ids=result;await r.tools.no_reply({});
  });
  await f.book.sendMessage({conversationId:'welcome',text:'创建测试日程'});
  assert.equal(ids.length,3);
  const rows=f.book.listSchedule('aiko').items.filter(item=>item.kind==='cron');
  assert.equal(rows.length,3);assert.ok(rows.every(row=>row.scheduleType==='once'));
  const disabled=rows.find(row=>row.id===ids[2]);
  assert.equal(f.book.setScheduleEnabled('aiko',disabled.id,{enabled:false,expectedVersion:disabled.version}).enabled,false);
  assert.throws(()=>f.book.setScheduleEnabled('aiko',disabled.id,{enabled:true,expectedVersion:disabled.version}),{code:'VERSION_CONFLICT'});
  const other=f.book.createCharacter({name:'日程隔离角色'});
  assert.throws(()=>f.book.setScheduleEnabled(other.id,disabled.id,{enabled:true,expectedVersion:disabled.version}),{code:'TASK_NOT_FOUND'});
  f.setTime('2026-11-11T01:01:05.000Z');await f.restart();
  await until(()=>f.rows('runs').filter(run=>run.route==='event-message'&&run.status==='silent').length===1);
  assert.equal(f.book.listSchedule('aiko').items.filter(item=>item.kind==='cron').length,0);
  const history=f.rows('cron-history');assert.deepEqual(history.map(row=>row.status),['expired','accepted','disabled']);
  const taskRun=f.requests.find(r=>r.route==='event-message');assert.equal(taskRun.conversation.id,'welcome');
  assert.match(taskRun.inputPrompt,/run/);
  await f.restart();assert.equal(f.requests.filter(r=>r.route==='event-message').length,1);
});

test('migrated events keep exact legacy IDs for moment admission and Cron history',async t=>{
  const f=await fixture(t);
  const digest=value=>createHash('sha256').update(value).digest('hex');
  const now='2026-11-11T01:00:20.000Z',started='2026-11-11T00:58:00.000Z';
  f.setTime(now);
  await f.book.start();
  await until(()=>f.book.listCharacterMoments('aiko').items.length===1);
  const occurrence=f.rows('moment-occurrence')[0];
  const person=f.book.snapshot().characters.find(row=>row.id==='aiko');
  const conversation=f.book.snapshot().conversations.find(row=>row.id==='welcome');
  const taskId='legacy-cron-occurrence',oldTriggerId=`ttm_${digest(taskId)}`;
  const db=new DatabaseSync(path.join(f.directory,'book.sqlite'));
  try{
    const access=createRoleActivities({db,clock:()=>now,read:(kind,id)=>kind==='moment-occurrence'&&id===occurrence.id?{...occurrence,status:'accepted'}:null,
      character:()=>person,effectiveBackground:()=>person.backgroundEffective,primary:()=>conversation});
    const momentTrigger={id:`ttm_${digest(occurrence.id)}`,kind:'event-message',source:{type:'role-moments',internal:true,pluginId:'suna-role-moments',deliveryId:occurrence.id}};
    assert.equal(access.occurrenceFor(momentTrigger,person,conversation)?.id,occurrence.id);
    assert.equal(access.occurrenceFor({...momentTrigger,id:`em_${digest(occurrence.id)}`},person,conversation)?.id,occurrence.id);
    assert.equal(access.occurrenceFor({...momentTrigger,id:oldTriggerId},person,conversation),null);
    assert.equal(access.occurrenceFor({...momentTrigger,source:{...momentTrigger.source,internal:false}},person,conversation),null);
    db.prepare('INSERT INTO entities(kind,id,version,payload) VALUES(?,?,1,?)').run('trigger',oldTriggerId,JSON.stringify({id:oldTriggerId,kind:'event-message',source:{type:'cron',internal:true},conversationId:'welcome'}));
    db.prepare('INSERT INTO entities(kind,id,version,payload) VALUES(?,?,1,?)').run('cron','legacy-cron',JSON.stringify({id:'legacy-cron',version:1,characterId:'aiko',conversationId:'welcome',
      content:'历史重复任务',cron:'0 12 * * *',enable:true,last_event_id:taskId,next_run_at:'2026-11-11T04:00:00.000Z'}));
    const run={id:'legacy-cron-run',triggerId:oldTriggerId,route:'event-message',startedAt:started,status:'completed',conversationId:'welcome',characterId:'aiko'};
    db.prepare('INSERT INTO runs(id,conversation_id,character_id,trigger_id,status,payload) VALUES(?,?,?,?,?,?)').run(run.id,run.conversationId,run.characterId,run.triggerId,run.status,JSON.stringify(run));
  }finally{db.close();}
  await f.restart();
  f.tick();
  const recovered=f.book.listSchedule('aiko').items.find(row=>row.id==='legacy-cron');
  assert.equal(recovered.lastRunAt,started);
  assert.equal(f.rows('runs').filter(row=>row.triggerId===oldTriggerId||row.triggerId===`em_${digest(taskId)}`).length,1);
  assert.equal(f.requests.filter(isMoment).length,1);
});

test('a busy moment slot is skipped once; next slot does not displace a main private reply',async t=>{
  const batch=directBatchClock(),f=await fixture(t,{directInputTimers:batch.timers});
  let release;
  const gate=new Promise(resolve=>release=resolve);
  f.setHandler(async r=>{if(isMoment(r))return r.tools[MOMENT_TOOL]({text:'只发表下个时点'});await gate;return r.tools.no_reply({});});
  await f.book.start();
  const running=f.book.sendMessage({conversationId:'welcome',text:'正常对话占用'});
  try{
    await batch.advanceNext();
    await until(()=>f.requests.length===1);
    f.setTime('2026-11-11T01:00:05.000Z');f.tick();
    await until(()=>f.rows('moment-occurrence').some(entry=>entry.reason==='busy'));
  } finally {release();}
  await running;
  f.tick();await sleep(25);assert.equal(f.requests.filter(isMoment).length,0);
  f.setTime('2026-11-11T04:00:05.000Z');f.tick();
  await until(()=>f.book.listCharacterMoments('aiko').items.length===1);
  assert.equal(f.requests.filter(isMoment).length,1);
});

test('global disable and a role without a primary conversation never schedule a moment',async t=>{
  const f=await fixture(t), other=f.book.createCharacter({name:'无主私聊角色'});
  const original=f.book.snapshot().conversations.map(item=>item.id);
  f.book.setSettings({background:{enabled:false}});
  await f.book.start();f.setTime('2026-11-11T01:00:05.000Z');f.tick();await sleep(25);
  assert.equal(f.requests.filter(isMoment).length,0);
  f.book.setSettings({background:{enabled:true}});
  f.setTime('2026-11-11T04:00:05.000Z');f.tick();
  await until(()=>f.book.listCharacterMoments('aiko').items.length===1);
  assert.deepEqual(f.book.snapshot().conversations.map(item=>item.id),original);
  if(!original.some(id=>f.book.snapshot().conversations.find(c=>c.id===id)?.participantIds.includes(other.id))){
    assert.equal(f.rows('moment-occurrence').find(entry=>entry.characterId===other.id)?.reason,'no-primary');
    assert.deepEqual(f.book.listCharacterMoments(other.id).items,[]);
  }
});
