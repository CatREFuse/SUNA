import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';
import * as association from '../src/ui/round-message-association.mjs';
import * as projection from '../src/ui/channel-scheduler-projection.mjs';
import {messageOnRight} from '../src/ui/conversation-state.mjs';
const target='components/MessageTimeline.vue';
const stamp=second=>`2026-11-04T00:00:${String(second).padStart(2,'0')}Z`;
const row=(id,index)=>({id,conversationId:'c',text:id,createdAt:stamp(index),sender:{id:'a',name:'角色',type:'character'},status:'delivered'});
async function fixture(t,extra={}){
 const timers=new Map();let token=0;
 const listeners=new Map(),documentState={hidden:false,addEventListener(name,callback){listeners.set(name,callback)},removeEventListener(name,callback){if(listeners.get(name)===callback)listeners.delete(name)}};
 const f=await componentFixture(t,target,{conversation:{id:'c',channel:'desktop',kind:'direct',participantIds:['a']},messages:[row('one',1),row('two',3)],characters:[{id:'a',name:'角色'}],activeRuns:[],pending:[],active:true,rounds:[],records:[],perRound:false,schedulerThoughts:[],...extra},{conversationState:{messageOnRight,conversationTime:()=>''},modules:{'../round-message-association.mjs':association,'../channel-scheduler-projection.mjs':projection},globals:{document:documentState,setTimeout(callback,delay){const id=++token;timers.set(id,{callback,delay});return id},clearTimeout(id){timers.delete(id)}}});
 return {...f,timers,documentState,listeners};
}
test('ordinary consecutive same-sender messages remain connected',async t=>{
 const f=await fixture(t);assert.equal(f.ui.joined(f.props.messages[0],1),true);assert.equal(f.ui.joined(f.props.messages[1],-1),true);
 f.props.messages[1].sender.id='other';await nextTick();assert.equal(f.ui.joined(f.props.messages[0],1),false);
});
test('only an actually displayed associated usage block breaks both connected corners; disabling perRound restores them',async t=>{
 const f=await fixture(t,{perRound:true,rounds:[{roundId:'round',triggerId:'one'}]});
 assert.equal(f.ui.joined(f.props.messages[0],1),false);assert.equal(f.ui.joined(f.props.messages[1],-1),false);
 f.props.perRound=false;await nextTick();assert.equal(f.ui.joined(f.props.messages[0],1),true);assert.equal(f.ui.joined(f.props.messages[1],-1),true);
 f.props.perRound=true;f.props.rounds=[{roundId:'unrelated',triggerId:'not-present'}];await nextTick();assert.equal(f.ui.joined(f.props.messages[0],1),true,'unassociated round metadata is not a visible separator');
});
test('a visible interleaved scheduler thought breaks adjacency without mutating the message order',async t=>{
 const f=await fixture(t,{conversation:{id:'c',channel:'qq',kind:'group',participantIds:['a']},schedulerThoughts:[{id:'thought',characterId:'a',sourceConversationId:'c',sourceConversationName:'群聊',kind:'state',phase:'queued',updatedAt:stamp(2)}]});
 assert.equal(f.ui.timelineItems.value[1].kind,'thought');assert.equal(f.ui.joined(f.props.messages[0],1),false);assert.equal(f.ui.joined(f.props.messages[1],-1),false);assert.deepEqual(f.props.messages.map(row=>row.id),['one','two']);
 f.props.schedulerThoughts=[];await nextTick();assert.equal(f.ui.joined(f.props.messages[0],1),true);
});
test('queue and run share truthful status identity while processing still waits300ms and clears on stop',async t=>{
 const f=await fixture(t);assert.equal(f.ui.statusPeople.value.length,0);
 f.props.pending=[{characterId:'a',conversationId:'c'}];await nextTick();assert.equal(f.ui.statusPeople.value[0].characterId,'a');assert.equal(f.ui.showProcessing.value,false);
 f.props.pending=[];f.props.activeRuns=[{characterId:'a',runId:'actual-run',conversationId:'c'}];await nextTick();assert.equal(f.ui.statusPeople.value.length,0);
 const timer=[...f.timers.values()].find(timer=>timer.delay===300);assert.ok(timer);timer.callback();await nextTick();assert.equal(f.ui.statusPeople.value[0].characterId,'a');assert.equal(f.ui.showProcessing.value,true);
 f.props.activeRuns=[];await nextTick();assert.equal(f.ui.statusPeople.value.length,0);assert.equal(f.ui.showProcessing.value,false);assert.equal(f.timers.size,0);
});

test('visible delivery receipts separate bubbles until the receipt no longer renders',async t=>{
 const f=await fixture(t);
 for(const status of ['failed','unknown','pending','sending','accepted','delivered']){
  f.props.messages[0].status=status;await nextTick();
  const joins=!['failed','unknown'].includes(status);
  assert.equal(f.ui.joined(f.props.messages[0],1),joins);
  assert.equal(f.ui.joined(f.props.messages[1],-1),joins);
 }
 f.props.messages[0].deliveryUncertain=true;await nextTick();
 assert.equal(f.ui.joined(f.props.messages[0],1),false);
 f.props.messages[0].deliveryUncertain=false;
 f.props.conversation={...f.props.conversation,channel:'onebot',kind:'group'};
 f.props.messages[0].source={type:'manual',actorId:'local-owner'};await nextTick();
 assert.equal(f.ui.latestOutgoing.value.id,'one');
 assert.equal(f.ui.latestStatus.value,'已发送');
 assert.equal(f.ui.joined(f.props.messages[0],1),false);
 f.props.messages[0].source=undefined;await nextTick();
 assert.equal(f.ui.joined(f.props.messages[0],1),true);
});

test('visibility pauses presentation without inventing or clearing actual run state and removes its listener on disposal',async t=>{
 const f=await fixture(t,{activeRuns:[{characterId:'a',runId:'actual-run',conversationId:'c'}]});
 assert.equal(f.ui.pageVisible.value,true);assert.ok(f.listeners.has('visibilitychange'));
 [...f.timers.values()].find(timer=>timer.delay===300).callback();await nextTick();assert.equal(f.ui.isProcessing.value,true);
 f.documentState.hidden=true;f.listeners.get('visibilitychange')();assert.equal(f.ui.pageVisible.value,false);assert.equal(f.ui.isProcessing.value,true);assert.equal(f.props.activeRuns[0].runId,'actual-run');
 f.documentState.hidden=false;f.listeners.get('visibilitychange')();assert.equal(f.ui.pageVisible.value,true);
 f.props.active=false;await nextTick();assert.equal(f.ui.showProcessing.value,false);assert.equal(f.ui.isProcessing.value,false);
 t.after(()=>assert.equal(f.listeners.size,0));
});

test('equivalent activity snapshots and consecutive run phases keep the revealed loading row stable',async t=>{
 const f=await fixture(t,{activeRuns:[{characterId:'a',runId:'phase-one',conversationId:'c'}]});
 const [timerId,timer]=[...f.timers].find(([,timer])=>timer.delay===300);f.timers.delete(timerId);timer.callback();await nextTick();assert.equal(f.ui.isProcessing.value,true);
 for(let i=0;i<12;i++){f.props.activeRuns=[{characterId:'a',runId:i<6?'phase-one':'phase-two',conversationId:'c'}];await nextTick();assert.equal(f.ui.isProcessing.value,true,'continuous processing must not unmount on snapshot refresh');assert.equal(f.timers.size,0,'no new reveal timer while the same conversation remains busy');}
 f.props.activeRuns=[];await nextTick();assert.equal(f.ui.isProcessing.value,false);assert.equal(f.ui.statusPeople.value.length,0,'a true run end removes the row immediately');
});

test('unrevealed continuous busy snapshots keep the original300ms timer',async t=>{
 const f=await fixture(t,{activeRuns:[{characterId:'a',runId:'one',conversationId:'c'}]});
 const [originalId,original]=[...f.timers].find(([,timer])=>timer.delay===300);
 for(let i=0;i<8;i++){f.props.activeRuns=[{characterId:'a',runId:'phase-'+i,conversationId:'c'}];await nextTick();assert.equal(f.ui.showProcessing.value,false);assert.equal(f.timers.size,1);assert.equal(f.timers.get(originalId),original);}
 f.timers.delete(originalId);original.callback();await nextTick();assert.equal(f.ui.isProcessing.value,true);
});
test('conversation and presentation changes restart the delay but hidden document only pauses presentation',async t=>{
 const f=await fixture(t,{activeRuns:[{characterId:'a',runId:'one',conversationId:'c'}]});
 const reveal=async()=>{const [id,timer]=[...f.timers].find(([,timer])=>timer.delay===300);f.timers.delete(id);timer.callback();await nextTick()};
 await reveal();assert.equal(f.ui.isProcessing.value,true);
 f.props.conversation={...f.props.conversation,id:'other'};f.props.activeRuns=[{characterId:'a',runId:'two',conversationId:'other'}];await nextTick();assert.equal(f.ui.isProcessing.value,false);assert.equal(f.timers.size,1);
 await reveal();assert.equal(f.ui.isProcessing.value,true);
 f.documentState.hidden=true;f.listeners.get('visibilitychange')();assert.equal(f.ui.pageVisible.value,false);assert.equal(f.ui.isProcessing.value,true);assert.equal(f.timers.size,0);
 f.props.active=false;await nextTick();assert.equal(f.ui.isProcessing.value,false);assert.equal(f.timers.size,0);
 f.props.active=true;await nextTick();assert.equal(f.ui.isProcessing.value,false);assert.equal(f.timers.size,1);await reveal();assert.equal(f.ui.isProcessing.value,true);
 f.props.activeRuns=[];f.props.pending=[{characterId:'a',conversationId:'other'}];await nextTick();assert.equal(f.ui.isProcessing.value,false);assert.equal(f.ui.statusPeople.value.length,1);assert.equal(f.timers.size,0);
});
