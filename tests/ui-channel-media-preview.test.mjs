import test from 'node:test';import assert from 'node:assert/strict';import {nextTick} from 'vue';
import {componentFixture,settle} from './vue-setup-fixture.mjs';import * as content from '../src/ui/message-content.mjs';
const image='/media-local/'+'a'.repeat(64)+'.png',video='/media-local/'+'b'.repeat(64)+'.mp4';
const old={id:'old',conversationId:'group',text:'之前 [CQ:video,file=test,url=https://invalid.example/private] 之后'};
async function fixture(t,props={}){const observers=[];class Observer{constructor(cb){this.cb=cb;observers.push(this)}observe(){this.connected=true}disconnect(){this.connected=false}trigger(visible){this.cb([{isIntersecting:visible}])}}
 const result=await componentFixture(t,'components/MessageContent.vue',{message:{...old},channel:true,active:true,...props},{modules:{'../message-content.mjs':content,'../message-markdown.mjs':{renderMessageText:s=>s}},globals:{IntersectionObserver:Observer}});result.ui.host.value={};result.ui.observeMedia();return {...result,observers};}
test('legacy media fetches only when visible and keeps partial success with a safe retry',async t=>{
 const {ui,calls,observers}=await fixture(t);assert.equal(calls.length,0);assert.equal(ui.blocks.value[0].text,'之前 [视频] 之后');assert.equal(ui.blocks.value[0].text.includes('https:'),false);
 observers.at(-1).trigger(false);assert.equal(calls.length,0);observers.at(-1).trigger(true);assert.equal(calls.length,1);assert.equal(calls[0].url,'/conversations/group/media');assert.deepEqual(calls[0].body,{messageIds:['old']});
 await settle(calls[0],{messages:[{...old,blocks:[{type:'image',url:image,alt:''},{type:'unavailable',text:'视频无法加载',mediaType:'video'}]}]});assert.equal(ui.recovery.value,'failed');assert.equal(ui.blocks.value[0].type,'image');assert.equal(ui.blocks.value[1].text,'视频无法加载');
 const retry=ui.recoverMedia();await settle(calls[1],{messages:[{...old,blocks:[{type:'video',url:video}]}]});await retry;assert.equal(ui.recovery.value,'done');assert.equal(ui.blocks.value[0].type,'video');
});
test('late history conversion cannot replace the next message and leaving chat closes video',async t=>{
 const {ui,calls,props,observers}=await fixture(t);observers.at(-1).trigger(true);props.message={id:'next',conversationId:'other',text:'新的消息'};await nextTick();await settle(calls[0],{messages:[{...old,blocks:[{type:'video',url:video}]}]});assert.equal(ui.recovered.value,null);assert.equal(ui.blocks.value[0].text,'新的消息');
 ui.expanded.value={type:'video',url:video,alt:''};props.active=false;await nextTick();assert.equal(ui.expanded.value,null);
});
test('desktop CQ text and new persisted media never start historical recovery',async t=>{
 for(const props of [{channel:false},{message:{...old,taskId:'manual-send'}},{message:{...old,source:{type:'manual'}}},{message:{...old,blocks:[{type:'video',url:video}]}}]){const {calls,observers}=await fixture(t,props);assert.equal(calls.length,0);assert.equal(observers.length,0);}
});

test('failed media without CQ is retried only by an explicit action, with real errors and no duplicate requests',async t=>{
 const message={id:'failed',conversationId:'group',text:'视频无法加载',blocks:[{type:'unavailable',text:'视频无法加载',mediaType:'video'}]};
 const {ui,calls,observers}=await fixture(t,{message});assert.equal(ui.legacy.value,false);assert.equal(ui.retryable.value,true);assert.equal(observers.length,0);assert.equal(calls.length,0);
 const pending=ui.recoverMedia();await ui.recoverMedia();assert.equal(calls.length,1);assert.deepEqual(calls[0].body,{messageIds:['failed']});calls[0].reject(new Error('媒体链接已失效'));await pending;assert.equal(ui.recoveryError.value,'媒体链接已失效');assert.equal(ui.retryable.value,true);assert.equal(calls.length,1);
 const retry=ui.recoverMedia();await settle(calls[1],{messages:[{...message,blocks:[{type:'video',url:video}]}]});await retry;assert.equal(ui.retryable.value,false);assert.equal(ui.recovery.value,'done');
});
test('retry preserves successful attachments even if their replacement fails, and partial success survives snapshot refresh',async t=>{
 const message={id:'partial',conversationId:'group',text:'图片和视频',blocks:[{type:'image',url:image,alt:'已加载'},{type:'unavailable',text:'视频无法加载',mediaType:'video'}]};
 const {ui,calls,props}=await fixture(t,{message});assert.equal(ui.retryable.value,true);
 const pending=ui.recoverMedia();await settle(calls[0],{messages:[{...message,blocks:[{type:'unavailable',text:'图片无法加载',mediaType:'image'},{type:'video',url:video}]}]});await pending;
 assert.deepEqual(Array.from(ui.blocks.value,b=>b.type),['image','video']);assert.equal(ui.blocks.value[0].url,image);assert.equal(ui.retryable.value,false);
 props.message={...message,blocks:[...message.blocks]};await nextTick();assert.deepEqual(Array.from(ui.blocks.value,b=>b.type),['image','video']);assert.equal(calls.length,1);
});
test('manual or task messages cannot request platform recovery for failed attachments',async t=>{
 for(const extra of [{taskId:'outgoing'},{source:{type:'manual'}}]){const {ui,calls}=await fixture(t,{message:{id:'failed',conversationId:'group',text:'图片无法加载',blocks:[{type:'unavailable',text:'图片无法加载',mediaType:'image'}],...extra}});assert.equal(ui.retryable.value,false);await ui.recoverMedia();assert.equal(calls.length,0);}
});
