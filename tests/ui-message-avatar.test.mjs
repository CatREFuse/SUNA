import test from 'node:test';import assert from 'node:assert/strict';import {nextTick} from 'vue';
import * as Vue from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';import {localSenderAvatar} from '../src/ui/message-avatar.mjs';
const avatar='/api/conversations/conv_123/messages/msg_456/avatar';
test('sender images accept only message-scoped local avatar proxies',()=>{
 assert.equal(localSenderAvatar(avatar),avatar);
 for(const url of ['https://example.com/a.png','//example.com/a.png','file:///tmp/a.png','data:image/png;base64,a',avatar+'?x',avatar+'#x','/api/snapshot','/api/conversations/../messages/123/avatar',undefined])assert.equal(localSenderAvatar(url),'');
});
test('role marks follow injected actual activity while explicit state retains priority',async t=>{
 const activity=Vue.reactive({role:'working',other:'waiting'});
 const {ui,props}=await componentFixture(t,'components/CharacterAvatar.vue',{person:{id:'role',name:'角色'}},{modules:{vue:{...Vue,inject:(key,fallback)=>key==='grok-character-state'?id=>activity[id]:fallback},'../message-avatar.mjs':{localSenderAvatar}}});
 assert.equal(ui.resolvedMarkState.value,'working');
 activity.role='idle';await nextTick();assert.equal(ui.resolvedMarkState.value,'idle');
 props.markState='speaking';await nextTick();assert.equal(ui.resolvedMarkState.value,'speaking');
 activity.role='working';await nextTick();assert.equal(ui.resolvedMarkState.value,'speaking');
 props.markState=undefined;props.person={id:'other',name:'其他角色'};await nextTick();assert.equal(ui.resolvedMarkState.value,'waiting');
 props.person={id:'unknown',name:'无活动角色'};await nextTick();assert.equal(ui.resolvedMarkState.value,'idle');
});
test('role marks default to idle when no activity provider exists',async t=>{
 const {ui}=await componentFixture(t,'components/CharacterAvatar.vue',{person:{id:'role',name:'角色'}},{modules:{'../message-avatar.mjs':{localSenderAvatar}}});
 assert.equal(ui.resolvedMarkState.value,'idle');
});
test('role avatars take precedence and a failed sender avatar resets for a new sender',async t=>{
 const {ui,props}=await componentFixture(t,'components/CharacterAvatar.vue',{imageUrl:avatar,fallback:'群成员'},{modules:{'../message-avatar.mjs':{localSenderAvatar}}});
 assert.equal(ui.url.value,avatar);ui.failed.value=true;props.imageUrl='/api/conversations/conv_123/messages/next/avatar';await nextTick();assert.equal(ui.failed.value,false);
 props.person={id:'role',name:'角色',avatarUrl:'/characters/aiko.png'};await nextTick();assert.equal(ui.url.value,'/characters/aiko.png');
 props.person=undefined;props.imageUrl='https://example.com/a.png';await nextTick();assert.equal(ui.url.value,'');
});
