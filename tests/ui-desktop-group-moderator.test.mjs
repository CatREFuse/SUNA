import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';
import {resolveDesktopGroupScheduler} from '../src/core/desktop-group-moderator-policy.mjs';
const state=(version=1,raw={},other={})=>({id:'group',kind:'group',channel:'desktop',participantIds:['aiko','b'],scheduler:{enabled:true},version,desktopGroupScheduler:raw,desktopGroupSchedulerEffective:resolveDesktopGroupScheduler(raw),...other});
const mount=(t,conv=state(),props={},options={})=>componentFixture(t,'components/DesktopGroupModeratorControls.vue',{conversation:conv,supported:true,active:true,...props},{...options,globals:{AbortController,setTimeout,clearTimeout,...options.globals}});
async function settle(call,result,error){if(error)call.reject(error);else call.resolve(result);await nextTick();await nextTick();}

test('existing mode is default and saving moderator sends only its mode and conversation CAS',async t=>{
 const {ui,calls}=await mount(t);assert.equal(ui.entry.value.draft.mode,'existing');assert.equal(ui.dirty.value,false);ui.update('mode','moderated');const pending=ui.save();assert.deepEqual(calls[0].body,{desktopGroupScheduler:{mode:'moderated'},expectedVersion:1});await settle(calls[0],state(2,{mode:'moderated'}));assert.equal(await pending,true);assert.equal(ui.entry.value.draft.mode,'moderated');assert.equal(ui.dirty.value,false);
});
test('selector timeout converts seconds exactly; invalid values block saves',async t=>{
 const {ui,calls}=await mount(t,state(1,{mode:'moderated'}));for(const n of ['','0','121','1e2','1.0001']){ui.update('decisionTimeoutMs',n);assert.equal(await ui.save(),false);}assert.equal(calls.length,0);ui.update('decisionTimeoutMs','1.25');const pending=ui.save();assert.equal(calls[0].body.desktopGroupScheduler.decisionTimeoutMs,1250);await settle(calls[0],state(2,{mode:'moderated',decisionTimeoutMs:1250}));assert.equal(await pending,true);
});
test('switching conversations keeps independent unsubmitted drafts',async t=>{
 const {ui,props}=await mount(t);ui.update('mode','moderated');props.conversation=state(1,{}, {id:'other'});await nextTick();assert.equal(ui.entry.value.draft.mode,'existing');ui.update('decisionPrompt','other draft');props.conversation=state();await nextTick();assert.equal(ui.entry.value.draft.mode,'moderated');assert.equal(ui.dirty.value,true);
});
test('newer snapshots require explicit rebase and preserve changed fields',async t=>{
 const {ui,props,calls}=await mount(t);ui.update('mode','moderated');props.conversation=state(2,{decisionTimeoutMs:2000});await nextTick();assert.equal(await ui.save(),false);assert.equal(calls.length,0);ui.keepDraft();assert.equal(ui.entry.value.draft.mode,'moderated');assert.equal(ui.entry.value.draft.decisionTimeoutMs,'2');const pending=ui.save();assert.equal(calls[0].body.expectedVersion,2);await settle(calls[0],state(3,{mode:'moderated',decisionTimeoutMs:2000}));assert.equal(await pending,true);
});
test('reset is a staged null until confirmed server inheritance is returned',async t=>{
 const {ui,calls}=await mount(t,state(2,{mode:'moderated',decisionPrompt:'custom'}));ui.restore();assert.equal(calls.length,0);assert.equal(ui.entry.value.reset,true);const pending=ui.save();assert.equal(calls[0].body.desktopGroupScheduler,null);await settle(calls[0],state(3,{}));assert.equal(await pending,true);assert.equal(ui.entry.value.draft.mode,'existing');
});
test('an uncertain save keeps the draft and cannot be automatically resubmitted',async t=>{
 const {ui,calls,events}=await mount(t);ui.update('mode','moderated');const pending=ui.save();await settle(calls[0],undefined,new Error('network failed'));assert.equal(await pending,false);assert.equal(ui.dirty.value,true);assert.equal(ui.entry.value.reloadRequired,true);assert.equal(await ui.save(),false);assert.equal(calls.length,1);assert.equal(events.filter(e=>e[0]==='notice').length,0);
});
test('missing capability, Channel and direct scopes cannot save the new field',async t=>{
 for(const [conv,props]of [[state(),{supported:false}],[state(1,{}, {channel:'onebot'}),{}],[state(1,{}, {kind:'direct'}),{}]]){const {ui,calls}=await mount(t,conv,props);ui.update('mode','moderated');assert.equal(await ui.save(),false);assert.equal(calls.length,0);}
});
test('a matching raw field without the effective server DTO is not a save confirmation',async t=>{
 const {ui,calls}=await mount(t);ui.update('mode','moderated');const pending=ui.save();await settle(calls[0],state(2,{mode:'moderated'},{desktopGroupSchedulerEffective:undefined}));assert.equal(await pending,false);assert.equal(ui.dirty.value,true);assert.equal(ui.entry.value.reloadRequired,true);
});

test('a late save after switching groups cannot show a success notice in the unrelated group',async t=>{
 const {ui,props,calls,events}=await mount(t);ui.update('mode','moderated');const pending=ui.save();props.conversation=state(1,{}, {id:'other'});await nextTick();await settle(calls[0],state(2,{mode:'moderated'}));assert.equal(await pending,true);assert.equal(ui.entry.value.latest.id,'other');assert.equal(events.filter(e=>e[0]==='notice').length,0);props.conversation=state();await nextTick();assert.equal(ui.entry.value.draft.mode,'moderated');
});
