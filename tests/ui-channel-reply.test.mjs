import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {parse,compileTemplate} from '@vue/compiler-sfc';
import {nextTick} from 'vue';
import {componentFixture,settle} from './vue-setup-fixture.mjs';
const conversation=(id='a',extra={})=>({id,title:id,channel:'qq',kind:'group',participantIds:[],version:4,replyEnabled:false,scheduler:{enabled:false},...extra});
const fixture=(t,extra={})=>componentFixture(t,'components/ChannelReplyControls.vue',{conversation:conversation(),schedulerEnabled:true,active:true,...extra});
test('reply change stays at persisted value until PATCH succeeds and carries current version',async t=>{
 const {ui,calls,events}=await fixture(t);const saved=ui.save('replyEnabled',true);
 assert.equal(ui.replyEnabled.value,false);assert.equal(ui.saving.value,true);
 assert.equal(await ui.save('replyEnabled',true),false);assert.equal(calls.length,1);
 assert.equal(calls[0].url,'/conversations/a');assert.equal(calls[0].method,'PATCH');assert.deepEqual(calls[0].body,{replyEnabled:true,expectedVersion:4});
 await settle(calls[0],conversation('a',{version:5,replyEnabled:true}));assert.equal(await saved,true);assert.equal(ui.replyEnabled.value,true);assert.equal(ui.saving.value,false);assert.deepEqual(events.map(e=>e[0]),['refresh','notice']);
 const second=ui.save('scheduler',true);assert.deepEqual(calls[1].body,{scheduler:{enabled:true},expectedVersion:5});await settle(calls[1],conversation('a',{version:6,replyEnabled:true,scheduler:{enabled:true}}));assert.equal(await second,true);
});
test('late A response cannot alter B and an older snapshot cannot roll back confirmed value',async t=>{
 const {ui,props,calls,events}=await fixture(t);const saved=ui.save('replyEnabled',true);props.conversation=conversation('b');await nextTick();
 assert.equal(ui.saving.value,false);await settle(calls[0],conversation('a',{version:5,replyEnabled:true}));assert.equal(await saved,true);assert.equal(ui.current.value.id,'b');assert.equal(ui.replyEnabled.value,false);assert.equal(events.some(e=>e[0]==='notice'),false);
 props.conversation=conversation('a');await nextTick();assert.equal(ui.replyEnabled.value,true);
 props.conversation=conversation('a',{version:6,replyEnabled:false});await nextTick();assert.equal(ui.replyEnabled.value,false);
});
test('failure preserves saved values, exposes real error and requests refresh without success',async t=>{
 const {ui,calls,events}=await fixture(t);const saved=ui.save('replyEnabled',true);calls[0].reject(new Error('版本冲突，请刷新'));assert.equal(await saved,false);
 assert.equal(ui.replyEnabled.value,false);assert.match(ui.operation.value.error,/版本冲突/);assert.equal(ui.saving.value,false);assert.deepEqual(events.map(e=>e[0]),['refresh','error']);
});
test('late A error stays with A and does not leak into B',async t=>{
 const {ui,props,calls,events}=await fixture(t);const saved=ui.save('replyEnabled',true);props.conversation=conversation('b');await nextTick();calls[0].reject(new Error('A 网络失败'));await saved;
 assert.equal(ui.operation.value,undefined);assert.deepEqual(events.map(e=>e[0]),['refresh']);props.conversation=conversation('a');await nextTick();assert.match(ui.operation.value.error,/A 网络失败/);
});
test('proactive gate preserves configured value while reply or global scheduler is off',async t=>{
 const {ui,props,calls}=await fixture(t,{conversation:conversation('a',{scheduler:{enabled:true}})});assert.equal(ui.current.value.scheduler.enabled,true);assert.equal(ui.proactiveDisabled.value,true);assert.equal(await ui.save('scheduler',false),false);assert.equal(calls.length,0);
 props.conversation=conversation('a',{replyEnabled:true,scheduler:{enabled:true}});props.schedulerEnabled=false;await nextTick();assert.equal(ui.proactiveDisabled.value,true);assert.equal(await ui.save('scheduler',false),false);assert.equal(ui.current.value.scheduler.enabled,true);
 props.schedulerEnabled=true;await nextTick();assert.equal(ui.proactiveDisabled.value,false);
});
test('direct, desktop and inactive views refuse invalid proactive or write operations',async t=>{
 const {ui,props,calls}=await fixture(t,{conversation:conversation('a',{kind:'direct',replyEnabled:true})});assert.equal(await ui.save('scheduler',true),false);
 props.active=false;await nextTick();assert.equal(await ui.save('replyEnabled',false),false);props.active=true;props.conversation=conversation('desktop',{channel:'desktop'});await nextTick();assert.equal(await ui.save('replyEnabled',true),false);assert.equal(calls.length,0);
});
test('SFC template compiles custom switches and restricts proactive control to group channels',async()=>{
 const source=await fs.readFile(new URL('../src/ui/components/ChannelReplyControls.vue',import.meta.url),'utf8');const {descriptor}=parse(source);const result=compileTemplate({source:descriptor.template.content,filename:'ChannelReplyControls.vue',id:'reply-test'});assert.deepEqual(result.errors,[]);assert.match(source,/import ToggleSwitch/);assert.match(source,/v-if="conversation.kind==='group'"/);assert.match(source,/aria-label="允许回复"/);assert.match(source,/aria-label="主动回复"/);assert.match(source,/群聊调度未启用/);assert.doesNotMatch(source,/<input|<select/);
});
test('scheduler PATCH raw legacy response preserves effective inherited reply permission',async t=>{
 const {ui,calls}=await fixture(t,{conversation:conversation('a',{replyEnabled:true,replySource:'account'})});const saved=ui.save('scheduler',true);const raw=conversation('a',{version:5,scheduler:{enabled:true}});delete raw.replyEnabled;await settle(calls[0],raw);assert.equal(await saved,true);assert.equal(ui.replyEnabled.value,true);assert.equal(ui.current.value.scheduler.enabled,true);
});
test('returning to A while its save is pending keeps A disabled without blocking B',async t=>{
 const {ui,props,calls}=await fixture(t);const pendingA=ui.save('replyEnabled',true);props.conversation=conversation('b');await nextTick();assert.equal(ui.saving.value,false);const pendingB=ui.save('replyEnabled',true);props.conversation=conversation('a');await nextTick();assert.equal(ui.saving.value,true);assert.equal(await ui.save('replyEnabled',true),false);assert.equal(calls.length,2);await settle(calls[1],conversation('b',{version:5,replyEnabled:true}));await pendingB;assert.equal(ui.replyEnabled.value,false);await settle(calls[0],conversation('a',{version:5,replyEnabled:true}));await pendingA;assert.equal(ui.replyEnabled.value,true);
});
