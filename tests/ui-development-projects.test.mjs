import assert from 'node:assert/strict';
import test from 'node:test';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';

const original={id:'project-a',label:'Website',directory:'/workspace/website'};
const picked={id:'picked-1',label:'Other',directory:'/workspace/other'};
const state=(characterId,version,projects=[])=>({ok:true,value:{characterId,version,projects}});
const characterId='aiko';

test('role project draft is saved by reference and conflict preserves the removal until explicit reload',async t=>{
  const calls=[];
  let current=state(characterId,1,[original]);
  const developmentProjects=async request=>{
    calls.push(request);
    if(request.action==='read')return structuredClone(current);
    if(request.action==='choose')return {ok:true,value:picked};
    if(request.expectedVersion!==current.value.version)return {ok:false,status:409};
    current=state(characterId,2,[original,{...picked,id:'new-grant'}]);
    return current;
  };
  const f=await componentFixture(t,'components/DevelopmentProjects.vue',{characterId,active:true},{window:{sandbook:{developmentProjects}}});
  await new Promise(setImmediate);
  await f.ui.choose();
  assert.equal(f.ui.dirty.value,true);
  assert.deepEqual(Array.from(f.ui.editor.value.draft,entry=>entry.directory),[original.directory,picked.directory]);
  await f.ui.save();
  assert.deepEqual(Array.from(calls.at(-1).projectIds),[original.id,picked.id]);
  assert.equal(calls.at(-1).expectedVersion,1);
  assert.equal(f.ui.dirty.value,false);
  await f.ui.remove(original.id);
  current=state(characterId,5,[original]);
  await f.ui.save();
  assert.equal(f.ui.editor.value.needsReload,true);
  assert.equal(f.ui.dirty.value,true);
  assert.deepEqual(Array.from(f.ui.editor.value.draft,entry=>entry.id),['new-grant']);
  await f.ui.readProjects();
  assert.equal(f.ui.dirty.value,false);
  assert.equal(f.ui.editor.value.saved.version,5);
});

test('picker cancellation or a late result for a previous role cannot grant a directory to the new role',async t=>{
  const selection=Promise.withResolvers();
  let attempts=0;
  const developmentProjects=async request=>request.action==='read'?state(request.characterId,1):
    ++attempts===1?{ok:true,value:null}:selection.promise;
  const f=await componentFixture(t,'components/DevelopmentProjects.vue',{characterId,active:true},{window:{sandbook:{developmentProjects}}});
  await new Promise(setImmediate);
  await f.ui.choose();assert.equal(f.ui.dirty.value,false);
  const beforeSwitch=f.ui.choose();
  f.props.characterId='plana';await nextTick();
  selection.resolve({ok:true,value:picked});await beforeSwitch;
  assert.equal(f.ui.editor.value.saved.characterId,'plana');assert.equal(f.ui.editor.value.draft.length,0);
  f.props.characterId=characterId;await nextTick();
  assert.equal(f.ui.editor.value.draft.length,0);
});
