import * as outgoingStatus from '../src/ui/outgoing-message-status.mjs';
import * as replyMotion from '../src/ui/reply-motion.mjs';
import * as directInputState from '../src/ui/direct-input-state.mjs';
import * as sendMotion from '../src/ui/send-motion-tokens.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import * as Vue from 'vue';
import {parse,compileScript} from '@vue/compiler-sfc';
import ts from 'typescript';
import * as conversationState from '../src/ui/conversation-state.mjs';
import * as grokMotion from '../src/ui/grok-motion.mjs';
import * as association from '../src/ui/round-message-association.mjs';
import * as projection from '../src/ui/channel-scheduler-projection.mjs';
import * as localRoleUi from '../src/ui/local-role-ui.mjs';

const source=await readFile(new URL('../src/ui/components/MessageTimeline.vue',import.meta.url),'utf8');
const descriptor=parse(source).descriptor;
const compiled=ts.transpileModule(compileScript(descriptor,{id:'timeline-activation'}).content,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
const tick=async()=>{await Vue.nextTick();await Vue.nextTick();};
const message=(id,conversationId='A')=>({id,conversationId,text:id,status:'delivered',createdAt:'2026-11-05T00:00:00Z',sender:{id:'role',name:'角色',type:'character'}});

/** Real SFC setup/onMounted plus real FollowController; only geometry/paint scheduling are isolated. */
async function fixture(t,{active=false,measured=false,id='A'}={}){
 const names=['window','document','ResizeObserver','requestAnimationFrame','cancelAnimationFrame','matchMedia'];
 const original=Object.fromEntries(names.map(name=>[name,globalThis[name]])),frames=new Map(),observers=[];let nextFrame=0;
 globalThis.window=new EventTarget();globalThis.document=new EventTarget();globalThis.document.hidden=false;globalThis.matchMedia=()=>({matches:false});
 globalThis.requestAnimationFrame=callback=>{frames.set(++nextFrame,callback);return nextFrame};globalThis.cancelAnimationFrame=token=>frames.delete(token);
 globalThis.ResizeObserver=class{constructor(callback){this.callback=callback;this.observed=[];observers.push(this)}observe(node){this.observed.push(node)}disconnect(){this.disconnected=true}};
 const props=Vue.reactive({conversation:{id,channel:'desktop',kind:'direct',participantIds:['role']},messages:Array.from({length:20},(_,index)=>message(`row-${index}`,id)),characters:[],activeRuns:[],pending:[],active});
 const element=new EventTarget(),writes=[];let top=0,height=measured?300:0,historyHeight=2000,ui,disposed=false;
 Object.assign(element,{isConnected:true,getBoundingClientRect:()=>({top:0,bottom:height}),querySelectorAll:()=>[]});
 Object.defineProperties(element,{clientHeight:{get:()=>height},scrollHeight:{get:()=>height?historyHeight:0},scrollTop:{get:()=>top,set:value=>{top=Math.max(0,Math.min(value,Math.max(0,element.scrollHeight-height)));writes.push({id:props.conversation.id,top})}}});
 const rows=Array.from({length:30},(_,index)=>({dataset:{message:`row-${index}`},getBoundingClientRect:()=>({top:index*100-top,bottom:index*100+100-top})}));
 const content={querySelectorAll:()=>rows},module={exports:{}};
 vm.runInNewContext(compiled,{module,exports:module.exports,require(name){if(name==='vue')return Vue;if(name==='../reply-motion.mjs')return replyMotion;if(name==='../outgoing-message-status.mjs')return outgoingStatus;if(name==='../direct-input-state.mjs')return directInputState;if(name==='../send-motion-tokens.mjs')return sendMotion;if(name==='../conversation-state.mjs')return conversationState;if(name==='../grok-motion.mjs')return grokMotion;if(name==='../round-message-association.mjs')return association;if(name==='../channel-scheduler-projection.mjs')return projection;if(name==='../local-role-ui.mjs')return localRoleUi;if(name.endsWith('.vue'))return {default:{}};throw Error(`Unexpected timeline dependency: ${name}`)},document:globalThis.document,window:globalThis.window,navigator:{clipboard:{writeText:async()=>{}}},setTimeout,clearTimeout,requestAnimationFrame:globalThis.requestAnimationFrame,cancelAnimationFrame:globalThis.cancelAnimationFrame},{filename:'MessageTimeline.activation.cjs'});
 const component=module.exports.default;
 // Install refs before onMounted, so the source itself constructs/subscribes its FollowController.
 const wrapped={...component,setup(properties,context){ui=component.setup(properties,context);ui.element.value=element;ui.content.value=content;return()=>null}};
 const renderer=Vue.createRenderer({createElement:tag=>({tag,children:[]}),createText:text=>({text}),createComment:text=>({text}),insert(child,parent){(parent.children??=[]).push(child)},remove(){},setText(){},setElementText(){},parentNode(){return null},nextSibling(){return null},patchProp(){}});
 const app=renderer.createApp({setup:()=>()=>Vue.h(wrapped,props)});app.mount({children:[]});
 const forwardScroll=event=>ui.timelineScrolled(event);element.addEventListener('scroll',forwardScroll);
 function unmount(){if(disposed)return;disposed=true;element.isConnected=false;app.unmount();element.removeEventListener('scroll',forwardScroll)}
 t.after(()=>{unmount();for(const [name,value]of Object.entries(original))if(value===undefined)delete globalThis[name];else globalThis[name]=value});
 await tick();assert.equal(observers.length,1,'actual onMounted owns one controller observer');assert.deepEqual(observers[0].observed,[content,element]);
 return {ui,props,element,content,writes,frames,observer:observers[0],unmount,setMeasured(value){height=value?300:0},setHistoryHeight(value){historyHeight=value},read(top){element.scrollTop=top;element.dispatchEvent(new Event('scroll'))}};
}

test('an unvisited conversation with hidden new messages opens directly at bottom without a follow animation',async t=>{
 const f=await fixture(t);f.props.messages.push(message('hidden-new'));f.observer.callback();await tick();assert.deepEqual(f.writes,[]);assert.equal(f.frames.size,0);
 f.setMeasured(true);f.props.active=true;await tick();assert.equal(f.element.scrollTop,1700);assert.equal(f.element.scrollTop+f.element.clientHeight,f.element.scrollHeight);assert.ok(f.writes.length>0);assert.ok(f.writes.every(write=>write.top===1700),'no intermediate top-to-bottom writes');assert.equal(f.frames.size,0);
 f.observer.callback();assert.equal(f.element.scrollTop,1700);assert.equal(f.frames.size,0);
});

test('initial layout stays suspended until the mounted timeline is measurable, then restores before any frame',async t=>{
 const f=await fixture(t,{active:true});assert.equal(f.ui.follow.initialized,false);assert.equal(f.ui.restorationPending,true);f.observer.callback();assert.deepEqual(f.writes,[]);assert.equal(f.frames.size,0);
 f.setMeasured(true);f.observer.callback();assert.equal(f.ui.follow.initialized,true);assert.equal(f.ui.restorationPending,false);assert.ok(f.writes.length>0);assert.ok(f.writes.every(write=>write.top===1700),'restoration and observer anchoring share the final offset, with no intermediate scroll');assert.equal(f.frames.size,0);
});

test('mobile activation waits for nonzero viewport and preserves the saved offset on a second reveal',async t=>{
 const f=await fixture(t);f.props.active=true;await tick();f.observer.callback();assert.deepEqual(f.writes,[]);
 f.setMeasured(true);f.observer.callback();assert.equal(f.element.scrollTop,1700);f.read(450);
 f.props.active=false;await tick();assert.equal(f.ui.positions.get('A').top,450);f.setMeasured(false);f.element.scrollTop=0;f.writes.length=0;
 f.props.active=true;await tick();assert.deepEqual(f.writes,[],'active alone cannot write to a zero-size mobile viewport');
 f.setMeasured(true);f.observer.callback();assert.equal(f.element.scrollTop,450);assert.ok(f.writes.every(write=>write.top===450));assert.equal(f.frames.size,0);
});

test('rapid selection restores only the final conversation, and disposed observers cannot perform stale work',async t=>{
 const f=await fixture(t);f.props.conversation={...f.props.conversation,id:'B'};f.props.conversation={...f.props.conversation,id:'C'};f.setMeasured(true);f.props.active=true;await tick();
 assert.ok(f.writes.length>0);assert.ok(f.writes.every(write=>write.id==='C'&&write.top===1700));assert.equal(f.ui.positions.has('B'),false);assert.equal(f.ui.renderedConversationId,'C');assert.equal(f.frames.size,0);
 f.unmount();assert.equal(f.observer.disconnected,true);f.writes.length=0;f.observer.callback();assert.deepEqual(f.writes,[]);assert.equal(f.frames.size,0);
});

test('reactivation after hidden incoming messages and activity keeps history at its exact saved offset',async t=>{
 const f=await fixture(t,{active:true,measured:true});f.read(450);f.props.active=false;await tick();assert.equal(f.ui.positions.get('A').top,450);
 f.setMeasured(false);f.element.scrollTop=0;f.writes.length=0;f.setHistoryHeight(2600);f.props.messages.push(message('new-hidden'));f.props.activeRuns=[{characterId:'role',conversationId:'A',runId:'phase-1'}];await tick();f.observer.callback();assert.deepEqual(f.writes,[]);assert.equal(f.ui.positions.get('A').top,450);
 f.setMeasured(true);f.props.active=true;await tick();assert.equal(f.element.scrollTop,450);assert.ok(f.writes.every(write=>write.top===450));assert.equal(f.frames.size,0);
 f.props.activeRuns=[{characterId:'role',conversationId:'A',runId:'phase-2'}];await tick();for(let i=0;i<3;i++)f.observer.callback();assert.equal(f.element.scrollTop,450);assert.equal(f.ui.positions.get('A').top,450);assert.equal(f.frames.size,0,'entry and activity lifecycle never request spring follow');
});

test('sender photos are suppressed in desktop and channel direct chats and retained in groups',async t=>{
 const f=await fixture(t);
 const own={...message('self'),sender:{type:'human',id:'local-owner',name:'我'}};
 const photo='/assets-local/12345678-1234-1234-1234-123456789abc/image.png';
 assert.equal(f.ui.hasAvatar(own),false);
 f.props.personalAvatarUrl=photo;
 await tick();
 assert.equal(f.ui.hasAvatar(own),false);
 assert.equal(f.ui.hasAvatar(message('role')),false);
 f.props.conversation={...f.props.conversation,channel:'onebot'};
 await tick();
 assert.equal(f.ui.hasAvatar(own),false);
 assert.equal(f.ui.hasAvatar(message('role')),false);
 f.props.conversation={...f.props.conversation,kind:'group',channel:'desktop'};
 await tick();
 assert.equal(f.ui.hasAvatar(message('role')),true);
 assert.equal(f.ui.ownerPhoto(own),photo);
 assert.equal(f.ui.hasAvatar(own),true);
 assert.equal(f.ui.ownerPhoto(message('role')),undefined);
 f.props.conversation={...f.props.conversation,channel:'onebot'};
 await tick();
 assert.equal(f.ui.ownerPhoto(own),undefined);
 assert.equal(f.ui.ownerPhoto({...own,sender:{type:'human',id:'contact'}}),undefined);
 f.props.conversation={...f.props.conversation,channel:'desktop'};
 f.props.personalAvatarUrl='';
 await tick();
 assert.equal(f.ui.hasAvatar(own),false);
});
