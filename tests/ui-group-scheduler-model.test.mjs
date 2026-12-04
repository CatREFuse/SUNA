import test from 'node:test';
import assert from 'node:assert/strict';
import {componentFixture,settle} from './vue-setup-fixture.mjs';
const pick=(providerId='api',modelId='first',reasoningEffort='high')=>({providerId,modelId,reasoningEffort});
const plain=value=>JSON.parse(JSON.stringify(value));
const registry=()=>({version:1,providers:[{id:'api',kind:'api-key',name:'Client API',models:[{id:'first',reasoningEfforts:['low','high']},{id:'second'}]},{id:'dsh',kind:'dsh',name:'DSH',available:true,models:[{id:'oauth',workerSupported:false},{id:'key',workerSupported:true,reasoningEfforts:['medium']}]},{id:'unused',kind:'api-key',name:'Scheduler only',models:[{id:'only'}]}],assignments:{conversation:pick(),tone:pick(),worker:pick(),workerOverrides:{}}});
async function fixture(t,next=registry()){const f=await componentFixture(t,'components/ModelSettings.vue',{active:false,page:'scheduling'},{window:{crypto:{randomUUID:()=> 'fixture-new'}},globals:{URL}});const loading=f.ui.load();await settle(f.calls[0],next);await loading;return f;}

test('legacy assignments normalize scheduler inheritance without making a draft dirty',async t=>{
 const {ui}=await fixture(t);assert.equal(ui.getSelection('groupScheduler'),null);assert.equal(ui.assignments.value.groupScheduler,null);assert.equal(ui.assignmentDirty.value,false);assert.ok(ui.globalRows.some(row=>row.id==='groupScheduler'&&row.label==='群聊调度器'&&row.icon==='people'));
});
test('scheduler override copies Worker default independently and saves top-level assignment and effort',async t=>{
 const {ui,calls}=await fixture(t);ui.enableOverride('groupScheduler');assert.deepEqual(plain(ui.getSelection('groupScheduler')),pick());ui.changeEffort('worker','low');assert.equal(ui.getSelection('groupScheduler').reasoningEffort,'high');
 ui.changeProvider('groupScheduler','dsh');assert.deepEqual(plain(ui.getSelection('groupScheduler')),pick('dsh','key',''));ui.changeEffort('groupScheduler','medium');
 const saving=ui.saveAssignments();assert.deepEqual(calls[1].body.assignments.groupScheduler,pick('dsh','key','medium'));assert.equal('groupScheduler' in calls[1].body.assignments.workerOverrides,false);assert.equal(calls[1].body.expectedVersion,1);
 const next=registry();next.version=2;next.assignments=plain(ui.assignments.value);await settle(calls[1],next);assert.equal(await saving,true);assert.equal(ui.assignmentDirty.value,false);
});
test('restore scheduler inheritance sends explicit null and discard returns latest saved override',async t=>{
 const saved=registry();saved.assignments.groupScheduler=pick('dsh','key','medium');const {ui,calls}=await fixture(t,saved);ui.setSelection('groupScheduler',null);assert.equal(ui.assignmentDirty.value,true);ui.discardAssignments();assert.deepEqual(plain(ui.getSelection('groupScheduler')),pick('dsh','key','medium'));
 ui.setSelection('groupScheduler',null);const saving=ui.saveAssignments();assert.equal(calls[1].body.assignments.groupScheduler,null);const next=registry();next.version=2;next.assignments.groupScheduler=null;await settle(calls[1],next);await saving;assert.equal(ui.assignmentDirty.value,false);
});
test('scheduler CAS failure and reload preserve draft but advance expected version only after fresh read',async t=>{
 const {ui,calls}=await fixture(t);ui.enableOverride('groupScheduler');ui.changeEffort('groupScheduler','low');const draft=plain(ui.assignments.value);const saving=ui.saveAssignments();calls[1].reject(Error('配置版本已改变'));assert.equal(await saving,false);assert.deepEqual(plain(ui.assignments.value),draft);assert.match(ui.error.value,/配置版本/);
 const reload=ui.reload();const fresh=registry();fresh.version=8;await settle(calls[2],fresh);await reload;assert.deepEqual(plain(ui.assignments.value),draft);assert.equal(ui.assignmentDirty.value,true);const retry=ui.saveAssignments();assert.equal(calls[3].body.expectedVersion,8);calls[3].reject(Error('offline'));await retry;assert.deepEqual(plain(ui.assignments.value),draft);
});
test('scheduler prevents worker-ineligible and unavailable provider selections',async t=>{
 const saved=registry();const {ui}=await fixture(t,saved);ui.enableOverride('groupScheduler');ui.changeProvider('groupScheduler','dsh');assert.equal(ui.getSelection('groupScheduler').modelId,'key');assert.equal(ui.modelOptions('groupScheduler').find(option=>option.value==='oauth').disabled,true);ui.changeModel('groupScheduler','oauth');assert.equal(ui.getSelection('groupScheduler').modelId,'key');
 saved.providers[1].models=[{id:'oauth',workerSupported:false}];ui.applyState(saved,true);assert.equal(ui.providerOptions('groupScheduler').find(option=>option.value==='dsh').disabled,true);ui.changeProvider('groupScheduler','dsh');assert.equal(ui.getSelection('groupScheduler'),null);
 saved.providers[1].available=false;saved.assignments.groupScheduler=pick('dsh','oauth');ui.applyState(saved,true);assert.equal(ui.providerOptions('groupScheduler').find(option=>option.value==='dsh').disabled,true);
});
test('Provider used only by scheduler remains protected until saved assignment releases it',async t=>{
 const saved=registry();saved.assignments.groupScheduler=pick('unused','only');const {ui,calls}=await fixture(t,saved);ui.selectProvider('unused');assert.equal(ui.providerReferenced('unused'),true);ui.setSelection('groupScheduler',null);assert.equal(ui.providerReferenced('unused'),false);assert.equal(ui.savedProviderReferenced('unused'),true);const before=calls.length;await ui.deleteProvider();assert.equal(calls.length,before);assert.match(ui.feedback.providers,/已用于模型调度/);
 const saving=ui.saveAssignments();const next=registry();next.version=2;next.assignments.groupScheduler=null;await settle(calls[1],next);await saving;assert.equal(ui.savedProviderReferenced('unused'),false);await ui.deleteProvider();assert.equal(ui.deleteConfirm.value,'unused');assert.equal(calls.length,2);
});
