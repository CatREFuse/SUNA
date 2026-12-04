import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture,settle} from './vue-setup-fixture.mjs';
import {mergeGroupScheduler,mergeChannelGroupScheduler,resolveChannelGroupScheduler} from '../src/core/group-scheduler.mjs';

const conversation=(patch={})=>{const value={id:'channel-a',kind:'group',channel:'onebot',participantIds:['aiko'],version:4,scheduler:{enabled:true},...patch};return {...value,schedulerEffective:resolveChannelGroupScheduler({},value.scheduler)}};
const mount=(t,value=conversation(),options={})=>componentFixture(t,'components/GroupSchedulerControls.vue',{conversation:value,characters:[{id:'aiko',name:'助手',replyToTrigger:true}],active:true,supported:true}, {modules:{'../../core/group-scheduler.mjs':{mergeGroupScheduler,mergeChannelGroupScheduler}},globals:{AbortController,setTimeout,clearTimeout},...options});

test('Channel five timing fields and quote share one versioned save with exact integer millisecond conversion',async t=>{
 const {ui,calls}=await mount(t);
 assert.deepEqual(Array.from(ui.channelFields,field=>field.key),['historyLimit','directDebounceMs','followupBatches','idleMs','messageThreshold']);
 assert.equal(ui.shownValue(ui.fields.value[0]),'64');assert.equal(ui.shownValue(ui.fields.value[1]),'5');assert.equal(ui.entry.value.quote,'inherit');
 Object.assign(ui.entry.value.draft,{historyLimit:'128',directDebounceMs:'1.125',followupBatches:'0',idleMs:'180',messageThreshold:'20'});ui.setQuote('off');
 const saving=ui.save();assert.deepEqual(calls[0].body,{expectedVersion:4,scheduler:{historyLimit:128,directDebounceMs:1125,followupBatches:0,idleMs:180000,messageThreshold:20},replyToTrigger:false});
 assert.equal(await ui.save(),false);assert.equal(ui.entry.value.saving,true);
 await settle(calls[0],conversation({version:5,scheduler:{enabled:true,...calls[0].body.scheduler},replyToTrigger:false}));assert.equal(await saving,true);assert.equal(ui.dirty.value,false);assert.equal(ui.entry.value.quote,'off');
});

test('restoring numeric and quote overrides sends null without fabricating the inherited value',async t=>{
 const {ui,calls}=await mount(t,conversation({scheduler:{enabled:true,historyLimit:20},replyToTrigger:false}));
 ui.restore('historyLimit');ui.setQuote('inherit');assert.equal(ui.inherited(ui.fields.value[0]),'保存后继承');assert.equal(ui.shownValue(ui.fields.value[0]),'');
 const saving=ui.save();assert.deepEqual(calls[0].body,{scheduler:{historyLimit:null},replyToTrigger:null,expectedVersion:4});
 await settle(calls[0],conversation({version:5}));assert.equal(await saving,true);assert.equal(ui.shownValue(ui.fields.value[0]),'64');assert.equal(ui.entry.value.quote,'inherit');
});

test('new fields use server limits, allow zero debounce/listening and reject fractions or values beyond the contract',async t=>{
 const {ui,calls}=await mount(t);
 for(const [key,value] of [['historyLimit','1001'],['directDebounceMs','60.001'],['followupBatches','0.5'],['idleMs','0.009'],['messageThreshold','0']]){
  ui.discard();ui.entry.value.draft[key]=value;assert.equal(await ui.save(),false,`${key}=${value}`);assert.equal(calls.length,0);assert.equal(ui.entry.value.draft[key],value);
 }
 ui.discard();ui.entry.value.draft.directDebounceMs='0';ui.entry.value.draft.followupBatches='0';const saving=ui.save();assert.deepEqual(calls[0].body.scheduler,{directDebounceMs:0,followupBatches:0});await settle(calls[0],conversation({version:5,scheduler:{enabled:true,directDebounceMs:0,followupBatches:0}}));assert.equal(await saving,true);
});

test('Channel missing capability or a complete effective DTO cannot submit new settings',async t=>{
 const {ui,props,calls}=await mount(t);props.supported=false;await nextTick();ui.setQuote('off');assert.equal(ui.supported.value,false);assert.equal(await ui.save(),false);
 props.supported=true;props.conversation={...conversation(),schedulerEffective:{idleMs:1500}};await nextTick();assert.equal(ui.supported.value,false);assert.equal(await ui.save(),false);assert.equal(calls.length,0);
});

test('quote and timing drafts survive new snapshots and require explicit rebase with untouched fields from latest',async t=>{
 const {ui,props,calls}=await mount(t);ui.entry.value.draft.historyLimit='99';ui.setQuote('off');
 props.conversation=conversation({version:8,scheduler:{enabled:false,historyLimit:32,messageThreshold:25}});await nextTick();assert.equal(await ui.save(),false);assert.equal(calls.length,0);
 assert.equal(ui.rebase(),true);assert.equal(ui.entry.value.draft.historyLimit,'99');assert.equal(ui.entry.value.draft.messageThreshold,'25');assert.equal(ui.entry.value.quote,'off');
 const saving=ui.save();assert.deepEqual(calls[0].body,{scheduler:{historyLimit:99},replyToTrigger:false,expectedVersion:8});await settle(calls[0],conversation({version:9,scheduler:{enabled:false,historyLimit:99,messageThreshold:25},replyToTrigger:false}));assert.equal(await saving,true);
});

test('uncertain save keeps input and cannot retry before reread and explicit rebase, even at the same version',async t=>{
 const {ui,calls}=await mount(t);ui.setQuote('off');const saving=ui.save();calls[0].reject(new Error('网络中断'));assert.equal(await saving,false);assert.equal(ui.entry.value.quote,'off');assert.equal(ui.entry.value.reloadRequired,true);assert.equal(await ui.save(),false);
 const reading=ui.reload();assert.equal(calls[1].url,'/snapshot');await settle(calls[1],{conversations:[conversation()]});assert.equal(await reading,true);assert.equal(await ui.save(),false);assert.equal(ui.rebase(),true);assert.equal(ui.entry.value.quote,'off');
 const retry=ui.save();assert.equal(calls[2].body.expectedVersion,4);await settle(calls[2],conversation({version:5,replyToTrigger:false}));assert.equal(await retry,true);
});

test('an incomplete save receipt is rejected and cannot erase the pending quote choice',async t=>{
 const {ui,calls}=await mount(t);ui.setQuote('off');const saving=ui.save();await settle(calls[0],conversation({version:5}));assert.equal(await saving,false);assert.equal(ui.dirty.value,true);assert.equal(ui.entry.value.quote,'off');assert.equal(ui.entry.value.reloadRequired,true);
});
