import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture,settle} from './vue-setup-fixture.mjs';

const role={id:'aiko',name:'助手',persona:'',version:4};
const settings={memoryUpdateInterval:5,version:10};
test('global interval keeps the draft through invalid input, concurrent settings updates and mismatched acknowledgements',async t=>{
  const f=await componentFixture(t,'components/BehaviorSettings.vue',{settings});
  assert.equal(f.ui.draft.value,'5');
  for(const invalid of ['0','1001','-2','1.5','']){
    f.ui.draft.value=invalid;assert.equal(await f.ui.save(),false);
  }
  assert.equal(f.calls.length,0);
  f.ui.draft.value='12';f.props.settings={memoryUpdateInterval:7,version:11};await nextTick();
  const save=f.ui.save();assert.deepEqual(f.calls[0].body,{expectedVersion:10,memoryUpdateInterval:12});
  await settle(f.calls[0],{version:11,memoryUpdateInterval:12});
  assert.equal(await save,false);assert.equal(f.ui.draft.value,'12');
  const reload=f.ui.reload();await settle(f.calls[1],f.props.settings);await reload;
  assert.equal(f.ui.draft.value,'7');assert.equal(f.ui.dirty.value,false);
  f.ui.draft.value='1000';const retry=f.ui.save();
  assert.equal(f.calls[2].body.expectedVersion,11);
  await settle(f.calls[2],{version:12,memoryUpdateInterval:1000});
  assert.equal(await retry,true);assert.equal(f.ui.dirty.value,false);
});

test('local transcription language persists with version confirmation and excludes unchanged fields',async t=>{
  const f=await componentFixture(t,'components/BehaviorSettings.vue',{settings:{...settings,localAsrLanguage:'zh'}});
  assert.equal(f.ui.languageDraft.value,'zh');
  f.ui.languageDraft.value='ja';
  const first=f.ui.save();
  assert.deepEqual(f.calls[0].body,{expectedVersion:10,localAsrLanguage:'ja'});
  await settle(f.calls[0],{...settings,version:11,localAsrLanguage:'en'});
  assert.equal(await first,false);
  assert.equal(f.ui.languageDraft.value,'ja');
  const retry=f.ui.save();
  await settle(f.calls[1],{...settings,version:11,localAsrLanguage:'ja'});
  assert.equal(await retry,true);
  assert.equal(f.ui.dirty.value,false);
});

test('role interval follows global changes until explicitly overridden and restores inheritance using null',async t=>{
  const f=await componentFixture(t,'views/CharactersView.vue',{state:{characters:[role],settings}});
  assert.equal(f.ui.intervalMode.value,'inherit');
  f.props.state.settings={...settings,memoryUpdateInterval:9};await nextTick();
  assert.equal(f.ui.dirty.value,false);f.ui.intervalMode.value='custom';assert.equal(f.ui.intervalDraft.value,'9');
  f.ui.intervalDraft.value='0';assert.equal(await f.ui.saveInline(),false);assert.equal(f.calls.length,0);
  f.ui.intervalDraft.value='8';const save=f.ui.saveInline();
  assert.equal(f.calls[0].body.memoryUpdateInterval,8);assert.equal(f.calls[0].body.expectedVersion,4);
  await settle(f.calls[0],{...role,version:5,memoryUpdateInterval:7});
  assert.equal(await save,false);assert.equal(f.ui.intervalDraft.value,'8');assert.equal(f.ui.dirty.value,true);
  const retry=f.ui.saveInline();await settle(f.calls[1],{...role,version:5,memoryUpdateInterval:8});assert.equal(await retry,true);
  f.ui.intervalMode.value='inherit';const reset=f.ui.saveInline();
  assert.equal(f.calls[2].body.memoryUpdateInterval,null);assert.equal(f.calls[2].body.expectedVersion,5);
  await settle(f.calls[2],{...role,version:6});assert.equal(await reset,true);assert.equal(f.ui.dirty.value,false);
  f.ui.name.value='新名字';const identity=f.ui.saveInline();assert.equal(Object.hasOwn(f.calls[3].body,'memoryUpdateInterval'),false);
  await settle(f.calls[3],{...role,version:7});assert.equal(await identity,true);
});
