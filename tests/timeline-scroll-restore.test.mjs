import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {FollowController} from '../src/ui/grok-motion.mjs';
import {componentFixture} from './vue-setup-fixture.mjs';
import * as association from '../src/ui/round-message-association.mjs';
import * as projection from '../src/ui/channel-scheduler-projection.mjs';
import * as localRoleUi from '../src/ui/local-role-ui.mjs';
const tick=async()=>{await nextTick();await nextTick();};
function environment(t){
 const names=['window','document','matchMedia','ResizeObserver','requestAnimationFrame','cancelAnimationFrame'];
 const previous=Object.fromEntries(names.map(name=>[name,globalThis[name]])),frames=new Map(),cleanups=[];let frameId=0;
 globalThis.window=new EventTarget();globalThis.document=new EventTarget();globalThis.document.hidden=false;globalThis.matchMedia=()=>({matches:false});
 globalThis.requestAnimationFrame=callback=>{frames.set(++frameId,callback);return frameId};globalThis.cancelAnimationFrame=id=>frames.delete(id);
 globalThis.ResizeObserver=class{constructor(callback){this.callback=callback;this.observed=[]}observe(node){this.observed.push(node)}disconnect(){}};
 t.after(()=>{for(const clean of cleanups)clean();for(const [name,value]of Object.entries(previous))if(value===undefined)delete globalThis[name];else globalThis[name]=value});
 return {frames,cleanups};
}
function viewport(){
 const element=new EventTarget(),writes=[];let top=0;
 Object.assign(element,{scrollHeight:1000,clientHeight:200,getBoundingClientRect:()=>({top:0,bottom:element.clientHeight})});
 Object.defineProperty(element,'scrollTop',{get:()=>top,set:value=>{top=Math.max(0,Math.min(element.scrollHeight-element.clientHeight,value));writes.push(top)}});
 const rows=Array.from({length:20},(_,index)=>({dataset:{message:'row-'+index},getBoundingClientRect:()=>({top:index*100-element.scrollTop,bottom:index*100+100-element.scrollTop})}));
 const content={querySelectorAll:()=>rows};element.querySelectorAll=()=>[];
 return {element,content,writes};
}
function finish(controller){let now=controller.motion?.last??0;for(let count=0;controller.motion&&count<500;count++)controller.tick(now+=16);}

test('observer cannot follow before restoration or while a timeline is suspended',t=>{
 const {frames,cleanups}=environment(t),{element,content,writes}=viewport();
 const follow=new FollowController(element,content,{active:false,initialized:false,autoFollow:false});cleanups.push(()=>follow.destroy());
 follow.resize.callback();follow.follow();assert.equal(writes.length,0);assert.equal(frames.size,0);
 follow.setActive(true);follow.resize.callback();assert.equal(writes.length,0,'visible but not initialized is still guarded');
 follow.restore(275);assert.equal(element.scrollTop,275);assert.equal(follow.motion,null);assert.equal(frames.size,0);
 follow.setActive(false);element.scrollHeight=1500;follow.resize.callback();follow.immediate();follow.contentChanged();follow.follow();
 assert.equal(element.scrollTop,275);assert.equal(frames.size,0);
 follow.setActive(true);follow.restore(275);follow.resize.callback();assert.equal(element.scrollTop,275);assert.equal(frames.size,0);
});
test('activation and layout do not animate to bottom; only new content or an explicit request can follow',t=>{
 const {frames,cleanups}=environment(t),{element,content}=viewport();
 const follow=new FollowController(element,content,{autoFollow:false,initialized:false});cleanups.push(()=>follow.destroy());
 follow.restore();assert.equal(element.scrollTop,800);assert.equal(frames.size,0);follow.onResize();assert.equal(frames.size,0);
 follow.contentChanged();element.scrollHeight=1100;follow.onResize();assert.equal(follow.motion.target,900);finish(follow);assert.equal(element.scrollTop,900);
 element.scrollTop=250;element.dispatchEvent(new Event('scroll'));assert.equal(follow.pinned,false);
 element.scrollHeight=1300;follow.contentChanged();assert.equal(element.scrollTop,250);assert.equal(follow.motion,null,'new messages preserve historical reading');
 follow.pinned=true;follow.contentChanged();finish(follow);assert.equal(element.scrollTop,1100,'explicit send/jump may request latest');
});
async function timelineFixture(t){
 const env=environment(t),dom=viewport();
 const message=id=>({id,conversationId:'a',sender:{id:'role',type:'character',name:'角色'},text:id,status:'delivered',createdAt:'2026-11-05T00:00:00Z'});
 const f=await componentFixture(t,'components/MessageTimeline.vue',{conversation:{id:'a',channel:'desktop',kind:'direct',participantIds:['role']},messages:[message('row-0')],characters:[],activeRuns:[],pending:[],active:true},{modules:{'../local-role-ui.mjs':localRoleUi,'../round-message-association.mjs':association,'../channel-scheduler-projection.mjs':projection},globals:{setTimeout,clearTimeout}});
 await tick();f.ui.element.value=dom.element;f.ui.content.value=dom.content;
 const follow=new FollowController(dom.element,dom.content,{active:false,initialized:false,autoFollow:false,onLayout:()=>f.ui.restoreVisible()});
 f.ui.follow=follow;f.ui.renderedConversationId='a';f.ui.restoreVisible();env.cleanups.push(()=>{follow.destroy();f.ui.follow=undefined});
 return {...f,...env,...dom,follow,message};
}
test('A to B to A restores exact independent offsets without any spring frames',async t=>{
 const f=await timelineFixture(t);assert.equal(f.element.scrollTop,800,'first entry starts at the latest offset synchronously');
 f.element.scrollTop=275;f.follow.onScroll();f.ui.timelineScrolled(new Event('scroll'));
 f.props.conversation={...f.props.conversation,id:'b'};f.props.messages=[f.message('b-row')];await tick();
 assert.equal(f.ui.positions.get('a').top,275);assert.equal(f.element.scrollTop,800);
 f.element.scrollTop=640;f.follow.onScroll();f.ui.timelineScrolled(new Event('scroll'));
 f.props.conversation={...f.props.conversation,id:'a'};f.props.messages=[f.message('row-0')];await tick();
 assert.equal(f.element.scrollTop,275);assert.equal(f.ui.positions.get('b').top,640);assert.equal(f.frames.size,0);
 f.follow.resize.callback();assert.equal(f.element.scrollTop,275,'observer after entry keeps the restored offset');
 f.props.conversation={...f.props.conversation,id:'b'};f.props.messages=[f.message('b-row')];await tick();assert.equal(f.element.scrollTop,640);assert.equal(f.frames.size,0);
});
test('hidden layout and incoming activity cannot overwrite a remembered historical offset',async t=>{
 const f=await timelineFixture(t);f.element.scrollTop=311;f.follow.onScroll();
 f.props.active=false;await tick();assert.equal(f.ui.positions.get('a').top,311);
 f.element.clientHeight=0;f.element.scrollTop=0;f.element.scrollHeight=1400;
 f.props.messages=[...f.props.messages,f.message('row-1')];f.props.activeRuns=[{characterId:'role',conversationId:'a'}];await tick();f.follow.resize.callback();
 assert.equal(f.ui.positions.get('a').top,311);assert.equal(f.frames.size,0);
 f.props.active=true;await tick();assert.equal(f.ui.restorationPending,true,'unmeasurable panes defer the write');
 f.element.clientHeight=200;f.follow.resize.callback();assert.equal(f.element.scrollTop,311);assert.equal(f.ui.restorationPending,false);assert.equal(f.frames.size,0);
 f.props.activeRuns=[{characterId:'role',conversationId:'a',runId:'next-phase'}];await tick();assert.equal(f.element.scrollTop,311);assert.equal(f.frames.size,0);
});
test('a rapid unpainted intermediate selection cannot save the old DOM under the intermediate id',async t=>{
 const f=await timelineFixture(t);f.element.scrollTop=255;f.follow.onScroll();
 f.props.conversation={...f.props.conversation,id:'b'};f.props.conversation={...f.props.conversation,id:'c'};await tick();
 assert.equal(f.ui.positions.get('a').top,255);assert.equal(f.ui.positions.has('b'),false);assert.equal(f.ui.renderedConversationId,'c');assert.equal(f.frames.size,0);
 f.props.conversation={...f.props.conversation,id:'a'};await tick();assert.equal(f.element.scrollTop,255);
});

test('viewport-only composer resizing preserves the reading offset without starting follow',t=>{
 const {frames,cleanups}=environment(t),{element,content}=viewport();
 const follow=new FollowController(element,content,{autoFollow:false,initialized:false});cleanups.push(()=>follow.destroy());
 assert.deepEqual(follow.resize.observed,[content,element]);
 follow.restore(375);element.clientHeight=120;follow.resize.callback();
 assert.equal(element.scrollTop,375);assert.equal(frames.size,0);assert.equal(follow.pinned,false);
 element.clientHeight=200;follow.resize.callback();assert.equal(element.scrollTop,375);assert.equal(follow.pinned,false);assert.equal(frames.size,0);
});

test('pinned layout keeps loading bars and delayed media visible without an activation spring',t=>{
 const {frames,cleanups}=environment(t),{element,content}=viewport();
 const follow=new FollowController(element,content,{autoFollow:false,initialized:false});cleanups.push(()=>follow.destroy());follow.restore();
 element.scrollHeight+=72;follow.resize.callback();assert.equal(element.scrollTop,872);assert.equal(follow.pinned,true);assert.equal(frames.size,0);
 element.clientHeight=120;follow.resize.callback();assert.equal(element.scrollTop,952);assert.equal(follow.pinned,true);assert.equal(frames.size,0);
});
test('asynchronous programmatic scroll events cannot erase bottom intent while media grows',t=>{
 const {cleanups}=environment(t),{element,content}=viewport();
 const follow=new FollowController(element,content,{autoFollow:false,initialized:false});cleanups.push(()=>follow.destroy());follow.restore();
 element.scrollHeight=1300;follow.onScroll();assert.equal(follow.pinned,true,'the scroll event from restore is not a user scroll');follow.resize.callback();assert.equal(element.scrollTop,1100);
 element.scrollTop=400;follow.onScroll();assert.equal(follow.pinned,false,'a different reading position remains authoritative');
});
