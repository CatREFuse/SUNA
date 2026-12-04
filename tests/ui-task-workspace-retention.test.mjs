import test from 'node:test';import assert from 'node:assert/strict';import {nextTick} from 'vue';
import {componentFixture,settle} from './vue-setup-fixture.mjs';
const settings={memoryUpdateInterval:5,localAsrLanguage:'zh',taskWorkspaceRetentionHours:24,version:10};
const fixture=(t,value=settings)=>componentFixture(t,'components/BehaviorSettings.vue',{settings:{...value}});
test('retention uses a versioned settings patch, and zero is an explicitly saved value',async t=>{
 const f=await fixture(t);assert.equal(f.ui.retentionSupported.value,true);assert.equal(f.ui.retentionDraft.value,'24');f.ui.retentionDraft.value='0';const saving=f.ui.save();assert.deepEqual(f.calls[0].body,{taskWorkspaceRetentionHours:0,expectedVersion:10});assert.equal(f.calls[0].method,'PATCH');await settle(f.calls[0],{...settings,version:11,taskWorkspaceRetentionHours:0});assert.equal(await saving,true);assert.equal(f.ui.retentionDraft.value,'0');assert.equal(f.ui.dirty.value,false);
});
test('invalid and unsafe durations do not send a mutation or lose the draft',async t=>{
 const f=await fixture(t);for(const input of ['','-1','1.5','1e3','Infinity','abc','9007199254740992']){f.ui.retentionDraft.value=input;assert.equal(await f.ui.save(),false);assert.equal(f.ui.retentionDraft.value,input);}assert.equal(f.calls.length,0);f.ui.retentionDraft.value='048';const saving=f.ui.save();assert.equal(f.calls[0].body.taskWorkspaceRetentionHours,48);await settle(f.calls[0],{...settings,version:11,taskWorkspaceRetentionHours:48});assert.equal(await saving,true);assert.equal(f.ui.retentionDraft.value,'48');
});
test('failed and mismatched acknowledgements preserve edits and do not silently adopt newer settings',async t=>{
 const f=await fixture(t);f.ui.retentionDraft.value='48';const failed=f.ui.save();f.calls[0].reject(new Error('版本冲突'));assert.equal(await failed,false);assert.equal(f.ui.retentionDraft.value,'48');assert.equal(f.ui.version.value,10);
 f.props.settings={...settings,version:11,taskWorkspaceRetentionHours:72};await nextTick();assert.equal(f.ui.retentionDraft.value,'48');const mismatched=f.ui.save();await settle(f.calls[1],{...settings,version:11,taskWorkspaceRetentionHours:24});assert.equal(await mismatched,false);assert.equal(f.ui.retentionDraft.value,'48');assert.equal(f.ui.version.value,10);
 const reload=f.ui.reload();await settle(f.calls[2],f.props.settings);await reload;assert.equal(f.ui.retentionDraft.value,'72');assert.equal(f.ui.version.value,11);assert.equal(f.ui.dirty.value,false);
});
test('an old or malformed backend never gains the field through a UI default',async t=>{
 for(const value of [undefined,null,-1,1.5,'24',Infinity]){const f=await fixture(t,{memoryUpdateInterval:5,version:10,...(value!==undefined?{taskWorkspaceRetentionHours:value}:{})});assert.equal(f.ui.retentionSupported.value,false);assert.equal(f.ui.retentionDraft.value,'');f.ui.draft.value='6';const saving=f.ui.save();assert.equal(Object.hasOwn(f.calls[0].body,'taskWorkspaceRetentionHours'),false);await settle(f.calls[0],{memoryUpdateInterval:6,version:11});assert.equal(await saving,true);}
});
test('duration and existing behavior fields share one CAS save without touching unchanged settings',async t=>{
 const f=await fixture(t);f.ui.retentionDraft.value='72';f.ui.languageDraft.value='ja';f.ui.draft.value='8';const saving=f.ui.save();assert.deepEqual(f.calls[0].body,{memoryUpdateInterval:8,localAsrLanguage:'ja',taskWorkspaceRetentionHours:72,expectedVersion:10});await settle(f.calls[0],{...settings,memoryUpdateInterval:8,localAsrLanguage:'ja',taskWorkspaceRetentionHours:72,version:11});assert.equal(await saving,true);assert.equal(f.ui.dirty.value,false);f.ui.draft.value='9';const intervalOnly=f.ui.save();assert.deepEqual(f.calls[1].body,{memoryUpdateInterval:9,expectedVersion:11});await settle(f.calls[1],{...settings,memoryUpdateInterval:9,localAsrLanguage:'ja',taskWorkspaceRetentionHours:72,version:12});assert.equal(await intervalOnly,true);
});
test('capability loss during editing cannot save the unknown field and a failed reload retains edits',async t=>{
 const f=await fixture(t);f.ui.retentionDraft.value='48';f.props.settings={memoryUpdateInterval:5,version:11};await nextTick();assert.equal(f.ui.retentionSupported.value,false);assert.equal(await f.ui.save(),false);assert.equal(f.calls.length,0);assert.equal(f.ui.retentionDraft.value,'48');
 f.props.settings={...settings,version:11};await nextTick();const reload=f.ui.reload();await settle(f.calls[0],{...settings,version:12,taskWorkspaceRetentionHours:-1});await reload;assert.equal(f.ui.retentionDraft.value,'48');assert.equal(f.ui.dirty.value,true);
});


test('an incomplete settings acknowledgement cannot silently remove supported retention settings',async t=>{
 const f=await fixture(t);f.ui.draft.value='6';const saving=f.ui.save();await settle(f.calls[0],{memoryUpdateInterval:6,localAsrLanguage:'zh',version:11});assert.equal(await saving,false);assert.equal(f.ui.draft.value,'6');assert.equal(f.ui.retentionDraft.value,'24');assert.equal(f.ui.version.value,10);assert.equal(f.ui.dirty.value,true);
});
