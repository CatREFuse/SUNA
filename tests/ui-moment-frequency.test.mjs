import test from 'node:test';
import assert from 'node:assert/strict';
import {componentFixture,settle} from './vue-setup-fixture.mjs';

const settings={enabled:true,startTime:'09:00',endTime:'24:00',intervalMinutes:180,timeZone:'Asia/Shanghai',effectiveEnabled:true,version:4};
const role={id:'aiko',name:'助手',persona:'',version:4,momentSettings:settings,background:{diaryEnabled:false}};
const props={state:{characters:[role],capabilities:{characterActivitiesV1:true},settings:{timeZone:'Asia/Shanghai'}}};
test('role behavior edits stay in the shared draft and require an exact role CAS acknowledgement',async t=>{
  const f=await componentFixture(t,'views/CharactersView.vue',props);
  assert.equal(f.ui.dirty.value,false);assert.equal(f.ui.momentDraft.value.intervalMinutes,'180');
  f.ui.momentDraft.value.startTime='24:00';assert.equal(await f.ui.saveInline(),false);assert.equal(f.calls.length,0);
  f.ui.momentDraft.value.startTime='08:30';f.ui.momentDraft.value.intervalMinutes='75';
  f.ui.detailTab.value='identity';assert.equal(f.ui.dirty.value,true);
  const save=f.ui.saveInline();assert.equal(f.calls[0].body.expectedVersion,4);
  assert.deepEqual(f.calls[0].body.momentSchedule,{enabled:true,startTime:'08:30',endTime:'24:00',intervalMinutes:75});
  assert.equal(f.calls[0].body.background.diaryEnabled,false);
  await settle(f.calls[0],{...role,version:5,background:{...role.background,moments:{...f.calls[0].body.momentSchedule,intervalMinutes:90}}});
  assert.equal(await save,false);assert.equal(f.ui.dirty.value,true);assert.equal(f.ui.momentDraft.value.intervalMinutes,'75');
  const retry=f.ui.saveInline();await settle(f.calls[1],{...role,version:5,background:{...role.background,moments:f.calls[1].body.momentSchedule}});
  assert.equal(await retry,true);assert.equal(f.ui.dirty.value,false);
});
test('unmodified schedule and unsupported old versions never add a frequency mutation',async t=>{
  for(const capabilities of [{characterActivitiesV1:true},{}]){
    const f=await componentFixture(t,'views/CharactersView.vue',{state:{...props.state,capabilities}});
    f.ui.name.value='新名字';const save=f.ui.saveInline();
    assert.ok(!Object.hasOwn(f.calls[0].body,'momentSchedule'));
    await settle(f.calls[0],{...role,version:5});assert.equal(await save,true);
  }
});
