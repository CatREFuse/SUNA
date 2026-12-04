import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture,settle} from './vue-setup-fixture.mjs';
const person=(background,extra={})=>({id:'plana',name:'同行者B',persona:'已有背景',version:4,...(background===undefined?{}:{background}),...extra});
const state=(background,settings={})=>({characters:[person(background)],settings:{timeZone:'Asia/Shanghai',...settings}});
const fixture=(t,background,settings={})=>componentFixture(t,'views/CharactersView.vue',{state:state(background,settings)});

// Uses the actual role editor setup; no service, preferences, task or model is touched.
test('missing dream schedules show 04:00 without writes, while explicit disabled and legacy custom schedules survive',async t=>{
 const f=await fixture(t,undefined);assert.equal(f.ui.dreamScheduleMode.value,'daily');assert.equal(f.ui.dreamTime.value,'04:00');assert.equal(f.ui.formValue().background.dreamCron,'0 4 * * *');assert.equal(f.ui.dreamTimeZone.value,'Asia/Shanghai');assert.equal(f.ui.dirty.value,false);assert.equal(f.calls.length,0);
 for(const [cron,mode,time] of [['','off','04:00'],['15 6 * * 1-5','custom','04:00'],['7 23 * * *','daily','23:07']]){
  f.props.state=state({dreamCron:cron,future:{keep:true}});await nextTick();assert.equal(f.ui.dreamScheduleMode.value,mode);assert.equal(f.ui.dreamTime.value,time);assert.equal(f.ui.formValue().background.dreamCron,cron);assert.equal(f.ui.formValue().background.future.keep,true);assert.equal(f.ui.dirty.value,false);
 }
 assert.equal(f.calls.length,0);
 const global=await fixture(t,undefined,{background:{dreamCron:'30 2 * * *'}});assert.equal(global.ui.dreamTime.value,'02:30');assert.equal(global.ui.formValue().background.dreamCron,'30 2 * * *');
});

test('daily time editing is one shared CAS draft and only canonical HH:mm may be submitted',async t=>{
 const f=await fixture(t,{dreamCron:'0 4 * * *',enabled:false,extra:{limit:7}});f.ui.detailTab.value='reply';f.ui.dreamTime.value='06:35';f.ui.detailTab.value='identity';assert.equal(f.ui.dirty.value,true);assert.equal(f.ui.dreamTime.value,'06:35');
 const saving=f.ui.saveInline();assert.equal(f.calls[0].url,'/characters/plana');assert.equal(f.calls[0].body.expectedVersion,4);assert.deepEqual(f.calls[0].body.background,{dreamCron:'35 6 * * *',enabled:false,extra:{limit:7},diaryEnabled:true});assert.equal(f.calls[0].body.personality,undefined);
 await settle(f.calls[0],person({dreamCron:'35 6 * * *'},{version:5}));assert.equal(await saving,true);assert.equal(f.ui.dirty.value,false);assert.equal(f.ui.version.value,5);
 for(const value of ['6:35','24:00','06:60','', '06:3']){f.ui.dreamTime.value=value;assert.equal(f.ui.dreamScheduleMode.value,'daily');assert.equal(f.ui.dirty.value,true);assert.equal(await f.ui.saveInline(),false);assert.match(f.ui.dreamScheduleError.value,/00:00–23:59/);assert.equal(f.calls.length,1);}
 f.ui.dreamTime.value='00:00';assert.equal(f.ui.formValue().background.dreamCron,'0 0 * * *');
});

test('dream plan modes preserve custom cron until an explicit switch and never silently write',async t=>{
 const f=await fixture(t,{dreamCron:'30 2 * * 1,3,5'});assert.equal(f.ui.dreamScheduleMode.value,'custom');assert.equal(f.ui.dirty.value,false);
 f.ui.dreamScheduleMode.value='custom';assert.equal(f.ui.dreamCron.value,'30 2 * * 1,3,5');assert.equal(f.ui.dirty.value,false);
 f.ui.dreamScheduleMode.value='daily';assert.equal(f.ui.dreamTime.value,'04:00');assert.equal(f.ui.dreamCron.value,'0 4 * * *');assert.equal(f.ui.dirty.value,true);
 f.ui.dreamScheduleMode.value='off';assert.equal(f.ui.formValue().background.dreamCron,'');assert.equal(f.ui.dreamScheduleMode.value,'off');
 f.ui.viewPerson();f.ui.discardAndContinue();assert.equal(f.ui.dreamScheduleMode.value,'custom');assert.equal(f.ui.dreamCron.value,'30 2 * * 1,3,5');assert.equal(f.ui.dirty.value,false);assert.equal(f.calls.length,0);
});

test('failed or mismatched dream schedule acknowledgements retain the draft and do not emit saved',async t=>{
 for(const receipt of [person({dreamCron:'0 4 * * *'},{version:5}),person({dreamCron:'15 7 * * *'},{version:4}),person({dreamCron:'15 7 * * *'},{version:5,id:'other'}),{version:5}]){
  const f=await fixture(t,{dreamCron:'0 4 * * *'});f.ui.dreamTime.value='07:15';const saving=f.ui.saveInline();await settle(f.calls[0],receipt);assert.equal(await saving,false);assert.equal(f.ui.version.value,4);assert.equal(f.ui.dreamTime.value,'07:15');assert.equal(f.ui.dirty.value,true);assert.equal(f.events.some(([name])=>name==='notice'),false);assert.match(f.events.find(([name])=>name==='error')[1].message,/未确认梦境计划/);
 }
 const f=await fixture(t,{dreamCron:'0 4 * * *'});f.ui.dreamTime.value='08:20';const saving=f.ui.saveInline();f.calls[0].reject(Object.assign(new Error('版本冲突'),{code:'VERSION_CONFLICT'}));assert.equal(await saving,false);assert.equal(f.ui.dreamTime.value,'08:20');assert.equal(f.ui.version.value,4);assert.equal(f.ui.dirty.value,true);
 f.props.state=state({dreamCron:'5 9 * * *'});f.props.state.characters[0].version=6;await nextTick();assert.equal(f.ui.dreamTime.value,'08:20');assert.equal(f.ui.version.value,4);assert.equal(f.calls.length,1);
});

const dreamListing=(id,tasks=[],items=[])=>({characterId:id,items,total:items.length,offset:0,limit:30,tasks,taskTotal:tasks.length});
const task=(id,status='queued',characterId='plana')=>({id,type:'dream_cycle',characterId,status,createdAt:'2026-11-04T00:00:00Z'});
const receipt=(id,extra={})=>({status:'accepted',task_id:id,duplicate:false,characterId:'plana',conversationId:'private-plana',type:'dream_cycle',...extra});
const dreamFixture=(t,props={})=>{let count=0;return componentFixture(t,'components/CharacterResources.vue',{characterId:'plana',kind:'dreams',active:true,dreamsSupported:true,...props},{window:{crypto:{randomUUID:()=>`test-${++count}`}}});};
const flush=async()=>{await Promise.resolve();await nextTick();};

test('manual dream controls do not invoke unsupported, hidden or non-dream pages',async t=>{
 for(const props of [{dreamsSupported:false},{active:false},{kind:'memories'}]){
  const f=await dreamFixture(t,props);assert.equal(await f.ui.runDream(),false);assert.equal(f.calls.some(call=>call.body!==undefined),false);assert.equal(f.events.length,0);
  if(props.dreamsSupported===false)assert.match(f.ui.dreamRunFeedback.value,/不支持主动梦境/);
 }
});

test('manual dream submits once, accepts an existing task ID, and advances only from real task reads',async t=>{
 const f=await dreamFixture(t);await settle(f.calls[0],dreamListing('plana'));
 const running=f.ui.runDream();assert.equal(f.ui.dreamPending.value,true);assert.equal(await f.ui.runDream(),false);assert.equal(f.calls.length,2);assert.equal(f.calls[1].url,'/characters/plana/dreams/run');assert.deepEqual(f.calls[1].body,{taskId:'dream-ui:test-1'});
 await settle(f.calls[1],receipt('existing-task',{duplicate:true}));assert.equal(f.ui.dreamSubmission.value.phase,'accepted');assert.equal(f.ui.dreamSubmission.value.taskId,'existing-task');assert.equal(f.ui.dreamRunFeedback.value,'梦境任务已受理');assert.equal(f.calls[2].url,'/characters/plana/dreams?offset=0&limit=30');assert.equal(await f.ui.runDream(),false);
 await settle(f.calls[2],dreamListing('plana',[task('existing-task','running')]));assert.equal(await running,true);assert.equal(f.ui.dreamRunFeedback.value,'梦境任务执行中');assert.equal(f.ui.dreamPending.value,true);assert.deepEqual(f.events,[['notice','梦境任务已受理']]);
 const refreshing=f.ui.refreshDreamTask();await settle(f.calls[3],dreamListing('plana',[task('existing-task','completed')]));await refreshing;assert.equal(f.ui.dreamRunFeedback.value,'梦境任务已完成');assert.equal(f.ui.dreamPending.value,false);
 const next=f.ui.runDream();assert.deepEqual(f.calls[4].body,{taskId:'dream-ui:test-2'});await settle(f.calls[4],receipt('new-task'));await settle(f.calls[5],dreamListing('plana',[task('new-task','failed')]));assert.equal(await next,true);assert.equal(f.ui.dreamRunFeedback.value,'梦境任务失败');assert.equal(f.ui.dreamPending.value,false);
});

test('unknown manual writes keep their nonce for an explicit retry and never claim accepted',async t=>{
 const f=await dreamFixture(t);await settle(f.calls[0],dreamListing('plana'));
 const failed=f.ui.runDream();f.calls[1].reject(new Error('网络中断'));assert.equal(await failed,false);assert.equal(f.ui.dreamSubmission.value.phase,'uncertain');assert.match(f.ui.dreamRunFeedback.value,/未确认/);assert.equal(f.events.length,0);
 const retry=f.ui.runDream();assert.deepEqual(f.calls[2].body,f.calls[1].body);await settle(f.calls[2],receipt('same-task',{characterId:'other'}));assert.equal(await retry,false);assert.equal(f.ui.dreamSubmission.value.phase,'uncertain');assert.equal(f.calls.length,3);assert.equal(f.events.length,0);
 const read=f.ui.refreshDreamTask();await settle(f.calls[3],dreamListing('plana',[task('dream-ui:test-1','completed')]));await read;assert.equal(f.ui.dreamSubmission.value.phase,'accepted');assert.equal(f.ui.dreamRunFeedback.value,'梦境任务已完成');assert.equal(f.calls.filter(call=>call.body!==undefined).length,2);
});

test('late dream acknowledgements and task reads remain bound to the original role',async t=>{
 const f=await dreamFixture(t);await settle(f.calls[0],dreamListing('plana'));
 const run=f.ui.runDream();f.props.characterId='other';await flush();await settle(f.calls[2],dreamListing('other',[],[{id:'other-dream',content:'other role'}]));
 await settle(f.calls[1],receipt('plana-task'));await settle(f.calls[3],dreamListing('plana',[task('plana-task','completed')],[{id:'plana-dream',content:'must remain isolated'}]));assert.equal(await run,true);assert.equal(f.ui.dreamSubmission.value,undefined);assert.equal(f.ui.result.value.items[0].id,'other-dream');assert.equal(f.events.length,0);
 f.props.characterId='plana';await flush();assert.equal(f.ui.dreamSubmission.value.taskId,'plana-task');await settle(f.calls[4],dreamListing('plana',[task('plana-task','completed')]));assert.equal(f.ui.dreamRunFeedback.value,'梦境任务已完成');assert.equal(f.calls.filter(call=>call.body!==undefined).length,1);
});

test('accepted writes stay accepted when status refresh fails, and a wrong-role read cannot mark completion',async t=>{
 const f=await dreamFixture(t);await settle(f.calls[0],dreamListing('plana'));
 const run=f.ui.runDream();await settle(f.calls[1],receipt('plana-task'));f.calls[2].reject(new Error('读取失败'));assert.equal(await run,true);assert.equal(f.ui.dreamSubmission.value.phase,'accepted');assert.equal(f.ui.dreamPending.value,true);assert.match(f.ui.dreamSubmission.value.error,/读取任务状态失败/);assert.equal(f.events.length,1);
 const read=f.ui.refreshDreamTask();await settle(f.calls[3],dreamListing('other',[task('plana-task','completed','other')]));await read;assert.equal(f.ui.dreamSubmission.value.task,undefined);assert.equal(f.ui.dreamPending.value,true);assert.match(f.ui.dreamSubmission.value.error,/未确认当前角色/);
 assert.equal(f.calls.filter(call=>call.body!==undefined).length,1);
});

test('effective dream defaults are read-only and unrelated role edits do not persist inherited schedules',async t=>{
 const value=state(undefined);value.characters[0].backgroundEffective={enabled:true,diaryEnabled:true,dreamCron:'25 5 * * *',dreamEnabled:true,timeZone:'Asia/Tokyo'};
 const f=await componentFixture(t,'views/CharactersView.vue',{state:value});assert.equal(f.ui.dreamTime.value,'05:25');assert.equal(f.ui.dreamTimeZone.value,'Asia/Tokyo');assert.equal(f.ui.dirty.value,false);
 f.ui.name.value='新名字';const save=f.ui.saveInline();assert.equal(Object.hasOwn(f.calls[0].body.background,'dreamCron'),false);await settle(f.calls[0],{version:5});assert.equal(await save,true);assert.equal(f.ui.dirty.value,false);
});

test('disabled automatic work is shown explicitly without silently enabling role or global work',async t=>{
 for(const [background,settings] of [[{enabled:false,dreamCron:'0 4 * * *'},{}],[{enabled:true,dreamCron:'0 4 * * *'},{background:{enabled:false}}]]){
  const f=await fixture(t,background,settings);assert.equal(f.ui.dreamAutoDisabled.value,true);f.ui.dreamTime.value='05:30';assert.equal(f.ui.dreamAutoDisabled.value,true);assert.equal(f.ui.formValue().background.enabled,background.enabled);assert.equal(f.calls.length,0);f.ui.dreamScheduleMode.value='off';assert.equal(f.ui.dreamAutoDisabled.value,false);
 }
});

test('older queued reads cannot downgrade an already confirmed terminal dream task',async t=>{
 const f=await dreamFixture(t);await settle(f.calls[0],dreamListing('plana'));
 const run=f.ui.runDream();await settle(f.calls[1],receipt('plana-task'));await settle(f.calls[2],dreamListing('plana',[task('plana-task','completed')]));await run;
 const read=f.ui.refreshDreamTask();await settle(f.calls[3],dreamListing('plana',[task('plana-task','running')]));await read;assert.equal(f.ui.dreamSubmission.value.task.status,'completed');assert.equal(f.ui.dreamPending.value,false);
});
