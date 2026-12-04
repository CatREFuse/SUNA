import test from 'node:test';import assert from 'node:assert/strict';import {nextTick} from 'vue';
import {componentFixture,settle} from './vue-setup-fixture.mjs';import {mergeGroupScheduler,mergeChannelGroupScheduler} from '../src/core/group-scheduler.mjs';
const effective={idleMs:1500,maxWaitMs:10000,cooldownMs:0,maxAutoTurns:4};
const conv=(patch={})=>({id:'qq-group',kind:'group',channel:'desktop',version:4,scheduler:{enabled:true},schedulerEffective:{...effective},...patch});
async function fixture(t,conversation=conv()){return componentFixture(t,'components/GroupSchedulerControls.vue',{conversation,active:true},{modules:{'../../core/group-scheduler.mjs':{mergeGroupScheduler,mergeChannelGroupScheduler}},globals:{AbortController,setTimeout,clearTimeout}})}
test('group scheduler converts seconds to integer milliseconds, preserves zero turns and saves only changed fields with CAS',async t=>{
 const {ui,calls}=await fixture(t);ui.entry.value.draft.idleMs='1.25';ui.entry.value.draft.maxAutoTurns='0';const saving=ui.save();assert.deepEqual(calls[0].body,{scheduler:{idleMs:1250,maxAutoTurns:0},expectedVersion:4});assert.equal(ui.entry.value.saving,true);assert.equal(await ui.save(),false);
 await settle(calls[0],conv({version:5,scheduler:{enabled:true,idleMs:1250,maxAutoTurns:0},schedulerEffective:{...effective,idleMs:1250,maxAutoTurns:0}}));assert.equal(await saving,true);assert.equal(ui.dirty.value,false);assert.equal(ui.entry.value.version,5);
});
test('invalid fractional turns, out-of-range milliseconds and shorter explicit maximum are rejected without writes',async t=>{
 const {ui,calls}=await fixture(t);ui.entry.value.draft.maxAutoTurns='1.5';assert.equal(await ui.save(),false);assert.match(ui.entry.value.error,/整数/);assert.equal(ui.entry.value.draft.maxAutoTurns,'1.5');
 ui.entry.value.draft.maxAutoTurns='';ui.entry.value.draft.idleMs='0.001';assert.equal(await ui.save(),false);assert.match(ui.entry.value.error,/0.01–60 秒/);
 ui.entry.value.draft.idleMs='12';ui.entry.value.draft.maxWaitMs='10';assert.equal(await ui.save(),false);assert.match(ui.entry.value.error,/最长等候/);assert.equal(calls.length,0);
});
test('restoring one override submits null and never invents its inherited value before confirmation',async t=>{
 const {ui,calls}=await fixture(t,conv({scheduler:{enabled:true,idleMs:5000,cooldownMs:2000},schedulerEffective:{...effective,idleMs:5000,cooldownMs:2000}}));ui.restore('idleMs');assert.equal(ui.inherited(ui.fields.value[0]),'保存后继承');const saving=ui.save();assert.deepEqual(calls[0].body.scheduler,{idleMs:null});
 await settle(calls[0],conv({version:5,scheduler:{enabled:true,cooldownMs:2000},schedulerEffective:{...effective,cooldownMs:2000}}));assert.equal(await saving,true);assert.equal(ui.inherited(ui.fields.value[0]),'继承：1.5');assert.equal(ui.entry.value.draft.cooldownMs,'2');
});
test('conversation switching preserves separate drafts and late saves do not replace the newly selected group',async t=>{
 const {ui,calls,props,events}=await fixture(t);ui.entry.value.draft.idleMs='3';const saving=ui.save();props.conversation=conv({id:'other',version:8});await nextTick();ui.entry.value.draft.cooldownMs='240';
 await settle(calls[0],conv({version:5,scheduler:{enabled:true,idleMs:3000}}));assert.equal(await saving,true);assert.equal(ui.entry.value.latest.id,'other');assert.equal(ui.entry.value.draft.cooldownMs,'240');assert.equal(events.some(e=>e[0]==='notice'),false);
 props.conversation=conv();await nextTick();assert.equal(ui.entry.value.draft.idleMs,'3');assert.equal(ui.entry.value.version,5);
});
test('conflicts retain captured version and input; discard uses latest snapshot; private conversations never save',async t=>{
 const {ui,calls,props}=await fixture(t);ui.entry.value.draft.cooldownMs='5';const saving=ui.save();assert.equal(calls[0].body.expectedVersion,4);calls[0].reject(new Error('Version conflict'));assert.equal(await saving,false);assert.equal(ui.entry.value.draft.cooldownMs,'5');assert.equal(ui.dirty.value,true);
 props.conversation=conv({version:7,scheduler:{enabled:true,cooldownMs:1000}});await nextTick();ui.discard();assert.equal(ui.entry.value.draft.cooldownMs,'1');assert.equal(ui.entry.value.version,7);props.conversation=conv({id:'private',kind:'direct'});await nextTick();ui.entry.value.draft.idleMs='2';assert.equal(await ui.save(),false);assert.equal(calls.length,1);
});

test('a late save receipt does not roll back a newer confirmed conversation snapshot',async t=>{
 const {ui,calls,props}=await fixture(t);ui.entry.value.draft.idleMs='3';const saving=ui.save();props.conversation=conv({version:7,scheduler:{enabled:true,idleMs:4000},schedulerEffective:{...effective,idleMs:4000}});await nextTick();
 await settle(calls[0],conv({version:5,scheduler:{enabled:true,idleMs:3000}}));assert.equal(await saving,true);assert.equal(ui.entry.value.latest.version,7);assert.equal(ui.entry.value.version,7);assert.equal(ui.entry.value.draft.idleMs,'4');assert.equal(ui.dirty.value,false);
});

test('explicit version update keeps only locally edited fields and requires a separate save',async t=>{
 const {ui,calls,props}=await fixture(t);ui.entry.value.draft.idleMs='3';props.conversation=conv({version:8,scheduler:{enabled:false,idleMs:2000,cooldownMs:4000},schedulerEffective:{...effective,idleMs:2000,cooldownMs:4000}});await nextTick();assert.equal(ui.newerVersion.value,true);assert.equal(await ui.save(),false);assert.equal(calls.length,0);
 assert.equal(ui.rebase(),true);assert.equal(ui.entry.value.draft.idleMs,'3');assert.equal(ui.entry.value.draft.cooldownMs,'4');assert.equal(ui.entry.value.version,8);assert.equal(calls.length,0);const saving=ui.save();assert.deepEqual(calls[0].body,{scheduler:{idleMs:3000},expectedVersion:8});await settle(calls[0],conv({version:9,scheduler:{enabled:false,idleMs:3000,cooldownMs:4000}}));assert.equal(await saving,true);
});
