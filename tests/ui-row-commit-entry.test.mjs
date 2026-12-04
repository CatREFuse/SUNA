import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import {parse} from '@vue/compiler-sfc';
import {host,tick,message,style} from './timeline-render-host.mjs';
import {createConversationOutbox} from '../src/ui/conversation-outbox.mjs';
import {initialConversationState,createConversationController} from '../src/ui/conversation-state.mjs';
const entering=f=>f.entries().filter(n=>n.parent.props['data-flow-enter']);
const footers=f=>{const out=[];function walk(n){if(String(n.props?.class??'').split(' ').includes('message-footer'))out.push(n);for(const c of n.children??[])walk(c)}walk(f.root);return out};
test('IDs-only persisted ACK remains visible after controller sending finishes and snapshot refresh fails',async t=>{
 const conversation={id:'a',channel:'desktop',kind:'direct',participantIds:[]},owner={id:'owner',name:'我',type:'human'};
 const state=initialConversationState(),box=createConversationOutbox(),snapshot={capabilities:{messageSendReceiptsV1:true},characters:[],conversations:[conversation]};
 const f=await host(t,{messages:[],conversation,sendProgressVisible:false});let refreshes=0;
 const controller=createConversationController({state,getSnapshot:()=>snapshot,request:async()=>({acceptance:'persisted',conversationId:'a',requestId:'ids-only',messageIds:['server-legacy'],messages:[]}),refresh:async()=>{refreshes++;throw Error('refresh unavailable')},requestId:()=> 'ids-only'});
 state.drafts.a='已提交的消息';
 assert.equal(await controller.send('a',{onPrepared:({payload})=>{box.enqueue(payload,conversation,owner);f.props.messages=box.messages('a',[])},onResult:result=>{box.reconcile([],result);f.props.messages=box.messages('a',[])}}),true);
 await tick();assert.equal(state.sending.a,false);assert.equal(refreshes,1);assert.equal(f.props.messages[0].localPending,true);assert.equal(f.props.messages[0].localStatus,'accepted');assert.equal(f.props.sendProgressVisible,false);
 assert.equal(footers(f).length,1,'persisted placeholder is not hidden when transient progress stops');
 function text(n){return [n.text??'',...(n.children??[]).map(text)].join(' ')}
 assert.match(text(footers(f)[0]),/已发送/);assert.doesNotMatch(text(footers(f)[0]),/正在发送/);
 const server=message('server-legacy',{requestId:undefined,sender:{...owner,id:'local-owner'}});box.reconcile([server]);f.props.messages=box.messages('a',[server]);await tick();assert.equal(footers(f).length,1);assert.equal(f.props.messages[0].localPending,false);
});
test('latest local send owns one receipt row through acknowledgement and error',async t=>{
 const f=await host(t,{messages:[message('history')]});
 f.props.messages.push(message('pending',{renderKey:'request',localPending:true,localStatus:'sending',status:'sending'}));await tick();
 const row=f.entries().at(-1);assert.equal(footers(f).length,1);
 f.props.messages[1]=message('confirmed',{renderKey:'request',sender:{type:'human',id:'local-owner'}});await tick();assert.equal(footers(f).length,1);assert.equal(f.entries().at(-1),row);
 f.props.messages.push(message('slow',{renderKey:'slow-request',localPending:true,localStatus:'sending',status:'sending'}));await tick();assert.equal(footers(f).length,1);
 for(const localStatus of ['failed','unknown']){f.props.messages[2]={...f.props.messages[2],localStatus};await tick();assert.equal(footers(f).length,1)}
});
test('real row has entry eligibility at insertion for local and nonlocal tails, never initial history or backfill',async t=>{
 const f=await host(t,{messages:[message('history')]});assert.equal(entering(f).length,0);
 for(const local of [true,false]){const id=local?'local':'remote';f.props.messages.push(message(id,{localPending:local,renderKey:id}));await tick();const n=f.entries().at(-1);assert.equal(n.parent.props['data-flow-enter'],true);assert.equal(f.insertions.find(i=>i.node===n.parent).props['data-flow-enter'],true,'attribute exists before insertion');f.end(n);await tick();assert.equal(n.parent.props['data-flow-enter'],undefined)}
 f.props.messages.unshift(message('backfill'));await tick();assert.equal(entering(f).length,0);
});
test('same-key receipt retains the mounted content node and does not retire or replay entry',async t=>{
 const f=await host(t,{messages:[message('h')]});f.props.messages.push(message('local',{renderKey:'request',localPending:true}));await tick();const n=f.entries().at(-1),count=f.insertions.filter(i=>i.node===n).length;
 f.props.messages[1]=message('server',{renderKey:'request'});await tick();assert.equal(f.entries().at(-1),n);assert.equal(n.parent.props['data-flow-enter'],true);assert.equal(f.insertions.filter(i=>i.node===n).length,count);f.end(n);await tick();f.props.messages[1]=message('server',{renderKey:'request',status:'accepted'});await tick();assert.equal(n.parent.props['data-flow-enter'],undefined);
});
test('slot/activation, hidden and reduced cancellation never replay on return',async t=>{
 const f=await host(t,{messages:[message('h')]});f.props.messages.push(message('tail'));await tick();assert.equal(entering(f).length,1);await f.hide(true);assert.equal(entering(f).length,0);f.props.messages.push(message('hidden'));await tick();await f.hide(false);assert.equal(entering(f).length,0);
 f.props.messages.push(message('reduce'));await tick();await f.reduce(true);assert.equal(entering(f).length,0);f.props.messages.push(message('reduced'));await tick();await f.reduce(false);assert.equal(entering(f).length,0);
 f.props.active=false;await tick();f.props.messages.push(message('inactive'));await tick();f.props.active=true;await tick();assert.equal(entering(f).length,0);
 f.props.conversation={...f.props.conversation,id:'b'};f.props.messages=[message('b')];await tick();f.props.conversation={...f.props.conversation,id:'a'};f.props.messages=[message('h'),message('tail')];await tick();assert.equal(entering(f).length,0);
});
test('removed in-flight row is retired and never replays when its stable key returns',async t=>{
 const f=await host(t,{messages:[message('h')]});f.props.messages.push(message('tail'));await tick();assert.equal(entering(f).length,1);f.props.messages.pop();await tick();f.props.messages.push(message('tail'));await tick();assert.equal(entering(f).length,0);
});
test('unmount removes owned rows and page/preference events cannot resurrect them',async t=>{
 const f=await host(t,{messages:[message('h')]});f.props.messages.push(message('tail'));await tick();assert.equal(entering(f).length,1);f.unmount();await f.hide(true);await f.reduce(true);assert.equal(f.entries().length,0);
});
test('flow entry begins at zero layout extent and has no separate translateY animation',()=>{
 assert.match(style,/height:0/);assert.match(style,/data-flow-enter/);assert.doesNotMatch(style,/timeline-row-enter/);
});
test('App retains business callbacks and transport with independent visual ownership',async()=>{
 const current=parse(await fs.readFile('src/ui/App.vue','utf8')).descriptor.scriptSetup.content,before=parse(await fs.readFile('artifacts/grok-animation-fidelity-20261106/geometry-row-commit/before/src/ui/App.vue','utf8')).descriptor.scriptSetup.content;
 const callback=(source,marker)=>source.split('\n').find(line=>line.trimStart().startsWith(marker));
 assert.equal(callback(current,'onResult:'),callback(before,'onResult:').replace('=>{outbox.reconcile','=>{rememberDirectReceipt(result);outbox.reconcile'));
 assert.equal(callback(current,'onRejected:'),callback(before,'onRejected:'));
 assert.ok(current.includes("outbox.enqueue(payload,conversation,sender,{localAttachments:outgoingAttachments})"));assert.ok(current.includes("outbox.mark(id,payload.requestId,'sending')"));assert.ok(current.includes('void conversationController.send(id,options)'));assert.ok(current.includes("await sourceComposer?.measure('submit')"));assert.ok(current.includes('scrollToEnd({immediate:true,force:true})'));assert.match(current,/createSendAnimation/);assert.match(current,/reserveSendMorph/);
});

test('real channel scheduler thought renders without a message binding and never receives ordinary message entry',async t=>{
 const conversation={id:'channel-a',kind:'group',channel:'qq',participantIds:['role']},characters=[{id:'role',name:'Role'}];
 const thought={id:'thought',characterId:'role',sourceConversationId:'channel-a',kind:'state',phase:'watching',updatedAt:'2026-11-06T00:00:00Z'};
 const f=await host(t,{messages:[message('h')],conversation,characters,schedulerThoughts:[thought]});
 const thoughtEntry=f.entries().find(node=>node.parent.props.class.includes('scheduler-thought'));assert.ok(thoughtEntry,'actual projection and compiled thought branch rendered');assert.equal(thoughtEntry.props['data-row-enter'],undefined);assert.equal(thoughtEntry.props.onAnimationend,undefined);
 f.props.messages.push(message('tail',{conversationId:'channel-a'}));await tick();assert.equal(entering(f).length,1);assert.equal(thoughtEntry.props['data-row-enter'],undefined);
 f.props.schedulerThoughts=[{...thought,phase:'deciding',updatedAt:'2026-11-06T00:00:01Z'}];await tick();assert.equal(thoughtEntry.props.onAnimationend,undefined);assert.equal(entering(f).length,1,'thought update does not interrupt existing message entry');
});
