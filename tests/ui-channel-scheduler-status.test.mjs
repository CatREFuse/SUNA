import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';
import * as projection from '../src/ui/channel-scheduler-projection.mjs';
import * as association from '../src/ui/round-message-association.mjs';
import * as conversationState from '../src/ui/conversation-state.mjs';

const now=Date.parse('2026-11-03T00:00:00Z'),time=offset=>new Date(now+offset).toISOString();
const people=[{id:'a',name:'助手'},{id:'b',name:'同行者B'}];
const group={id:'g',channel:'onebot',kind:'group',participantIds:['a'],schedulerEffective:{historyLimit:64,messageThreshold:15}};
const direct={id:'d',channel:'desktop',kind:'direct',participantIds:['a']};
const state=(extra={})=>({characterId:'a',conversationId:'g',phase:'debouncing-direct',pendingDirect:[{dueAt:time(5000),messageCount:2}],watchers:[],ambient:null,readyCount:0,lastResult:null,...extra});
const thought=(extra={})=>({id:'s1',characterId:'a',targetConversationId:'d',sourceConversationId:'g',sourceConversationName:'讨论群',kind:'state',phase:'debouncing-direct',text:'SERVER_RAW_TEXT_NOT_USED',updatedAt:time(1000),...extra});

test('scheduler status is scoped and uses actual deadlines and counters',()=>{
 const rows=projection.channelSchedulerRows([state(),state({conversationId:'foreign'}),state({characterId:'b'}),state({phase:'constructor'})],group,people,now+1001);
 assert.equal(rows.length,1);assert.equal(rows[0].directMessageCount,2);assert.equal(rows[0].messageCount,0);assert.equal(rows[0].debounce,'4 秒');assert.equal(rows[0].idle,'—');assert.equal(rows[0].threshold,15);assert.equal(rows[0].watch,'未监听');assert.equal(rows[0].lastResult,'—');
 const active=projection.channelSchedulerRows([state({phase:'watching',pendingDirect:[],watchers:[{remainingBatches:3},{remainingBatches:2}],ambient:{messageCount:8,threshold:20,dueAt:time(30000)},lastResult:{status:'completed'}})],group,people,now)[0];
 assert.equal(active.directMessageCount,0);assert.equal(active.messageCount,8);assert.equal(active.threshold,20);assert.equal(active.watch,'2 位触发者 · 剩余 5 条');assert.equal(active.idle,'30 秒');assert.equal(active.lastResult,'本轮调度已结束','completed does not claim delivery');
 assert.deepEqual(projection.channelSchedulerRows([state()],direct,people,now),[]);
 assert.equal(projection.schedulerPhaseText('constructor'),'状态不可用');assert.equal(projection.schedulerResultText('constructor'),'—');assert.equal(projection.countdownText('bad',now),'—');
 assert.equal(projection.countdownText(time(-1000),now),'0 秒');
});

test('thought protocol rejects unrelated and unknown records and never exposes raw model text',()=>{
 const items=[thought(),thought({id:'foreign',sourceConversationId:'other'}),thought({id:'role',characterId:'b'}),thought({id:'unknown',phase:'unknown'}),thought({id:'prototype',phase:'constructor'}),thought({id:'bad-time',updatedAt:'bad'}),thought({id:'result',kind:'result',status:'delivered'}),thought({id:'bad-result',kind:'result',status:'constructor'}),thought({id:'s1',updatedAt:time(2000),phase:'watching',rawAnalysis:'SECRET_HIDDEN_REASONING'})];
 const result=projection.visibleSchedulerThoughts(items,group,people);
 assert.equal(result.length,2);assert.equal(result.find(item=>item.id==='s1').text,'我会继续监听触发者的后续消息。');
 assert.equal(result.find(item=>item.id==='result').text,'本轮回复已发送。');assert.doesNotMatch(JSON.stringify(result),/SECRET_HIDDEN_REASONING|SERVER_RAW_TEXT_NOT_USED/);
 assert.deepEqual(projection.visibleSchedulerThoughts(items,{...group,id:'unrelated-group'},people),[]);
 assert.deepEqual(projection.visibleSchedulerThoughts(items,{...direct,kind:'group'},people),[]);
});

test('Channel group thoughts match the exact source group regardless of the optional private target',()=>{
 const items=[thought({id:'no-private',targetConversationId:null,kind:'result',status:'not-participating'}),thought({id:'other-private',targetConversationId:'another-private'}),thought({id:'other-group',sourceConversationId:'another-group'}),thought({id:'other-role',characterId:'b'}),thought({id:'unknown',kind:'result',status:'unknown'}),thought({id:'no-private',targetConversationId:null,kind:'result',status:'not-participating',updatedAt:time(2000)})];
 const saved=structuredClone(items),result=projection.visibleSchedulerThoughts(items,group,people);
 assert.deepEqual(result.map(item=>item.id),['other-private','no-private']);assert.equal(result[1].text,'本轮讨论我暂不参与。');assert.deepEqual(items,saved);
 assert.equal(projection.channelSchedulerRows([state()],group,people,now)[0].characterId,result[0].characterId,'the same Channel group has its actual state and result stream');
 assert.deepEqual(projection.visibleSchedulerThoughts(items,{...group,kind:'direct'},people),[],'Channel private chats do not receive group thoughts');
 assert.deepEqual(projection.visibleSchedulerThoughts(items,{...group,channel:undefined},people),[]);
 assert.deepEqual(projection.visibleSchedulerThoughts(items,{...group,channel:''},people),[]);
 assert.deepEqual(projection.visibleSchedulerThoughts(items,{...group,id:undefined},people),[]);
 assert.deepEqual(projection.visibleSchedulerThoughts(items,direct,people),[],'local private chats never display group thoughts, even for an exact legacy target');
});

test('result decisions expose bounded reasons and reference text without internal identities or raw reasoning',()=>{
 const decision={shouldReply:false,reason:'这条问题在询问另一位成员。',resolvedReferences:[{expression:'他',referent:'前一条发言的群成员',messageIds:['internal-message-id']}],rawAnalysis:'HIDDEN_ANALYSIS'};
 const result=projection.visibleSchedulerThoughts([thought({kind:'result',status:'not-participating',decision})],group,people)[0];
 assert.deepEqual(result.decision,{shouldReply:false,reason:decision.reason,resolvedReferences:[{expression:'他',referent:'前一条发言的群成员'}]});assert.doesNotMatch(JSON.stringify(result),/internal-message-id|HIDDEN_ANALYSIS|rawAnalysis/);
 assert.equal(projection.schedulerDecisionView({shouldReply:true,reason:'用户提出了具体问题。',resolvedReferences:[]}).shouldReply,true);
 assert.deepEqual(projection.schedulerDecisionView({shouldReply:true,reason:'用户提出了具体问题。',resolvedReferences:[]}).resolvedReferences,[]);
 const escapedText='<img src=x onerror=alert(1)> https://untrusted.invalid';
 assert.equal(projection.schedulerDecisionView({shouldReply:true,reason:escapedText,resolvedReferences:[]}).reason,escapedText,'view keeps plain text for Vue interpolation, never HTML or a generated link');
 for(const invalid of [undefined,{...decision,shouldReply:'false'},{...decision,reason:''},{...decision,reason:'a'.repeat(241)},{...decision,resolvedReferences:Array.from({length:17},()=>decision.resolvedReferences[0])},{...decision,resolvedReferences:[{expression:'a'.repeat(121),referent:'x',messageIds:[]}]},{...decision,resolvedReferences:[{expression:'x',referent:'x'}]}])assert.equal(projection.schedulerDecisionView(invalid),null);
 const historical=projection.visibleSchedulerThoughts([thought({kind:'result',status:'not-participating'})],group,people)[0];assert.equal(Object.hasOwn(historical,'decision'),false,'old results remain explicitly without a recorded reason');
 const stateOnly=projection.visibleSchedulerThoughts([thought({decision})],group,people)[0];assert.equal(Object.hasOwn(stateOnly,'decision'),false,'state events never pretend to be a decision result');
});

test('thought interleave preserves message identity/order and handles an otherwise empty conversation',()=>{
 const messages=[{id:'one',createdAt:time(0)},{id:'two',createdAt:time(3000)},{id:'three',createdAt:time(2000)}],saved=structuredClone(messages),thoughts=projection.visibleSchedulerThoughts([thought()],group,people);
 const entries=projection.schedulerTimelineItems(messages,thoughts);
 assert.deepEqual(entries.map(entry=>entry.key),['message:one','thought:s1','message:two','message:three']);assert.deepEqual(messages,saved);assert.equal(entries[2].message,messages[1]);
 assert.equal(projection.schedulerTimelineItems([],thoughts)[0].kind,'thought');
});

test('real timeline setup shows thoughts without messages and preserves a scrolled reading position',async t=>{
 const {ui,props}=await componentFixture(t,'components/MessageTimeline.vue',{messages:[],conversation:group,characters:people,activeRuns:[],pending:[],active:true,schedulerThoughts:[thought()]},{modules:{'../channel-scheduler-projection.mjs':projection,'../round-message-association.mjs':association}});
 assert.equal(ui.timelineItems.value.length,1);assert.equal(ui.timelineItems.value[0].kind,'thought');
 const element={scrollHeight:1000,scrollTop:100,clientHeight:300};ui.element.value=element;
 props.schedulerThoughts=[thought({updatedAt:time(2000)})];await nextTick();await nextTick();assert.equal(element.scrollTop,100,'updates must not pull the reader away from old messages');
 element.scrollTop=700;props.schedulerThoughts=[thought({updatedAt:time(3000)})];await nextTick();await new Promise(setImmediate);assert.equal(element.scrollTop,700,'setup without a mounted FollowController must not restore the old instant jump');assert.equal(ui.timelineItems.value[0].thought.updatedAt,time(3000),'the updated real thought remains projected; mounted spring follow is covered by grok-motion and browser tests');
 props.conversation={...group,id:'another-group'};await nextTick();assert.equal(ui.timelineItems.value.length,0,'thoughts never enter an unrelated group transcript');
});

test('real Channel timeline exposes source-bound results on the existing character side without deriving messages',async t=>{
 const messages=[{id:'human',conversationId:'g',createdAt:time(0),sender:{type:'human',id:'member',name:'成员'},text:'question'}],saved=structuredClone(messages);
 const {ui,props,calls}=await componentFixture(t,'components/MessageTimeline.vue',{messages,conversation:group,characters:people,activeRuns:[],pending:[],active:true,schedulerThoughts:[thought({targetConversationId:null,kind:'result',status:'not-participating'})]},{conversationState,modules:{'../channel-scheduler-projection.mjs':projection,'../round-message-association.mjs':association}});
 assert.equal(ui.thoughts.value.length,1);assert.equal(ui.thoughtsOnRight.value,true);assert.deepEqual(Array.from(ui.timelineItems.value,item=>item.kind),['message','thought']);assert.equal(ui.thoughts.value[0].characterId,'a');assert.deepEqual(messages,saved);assert.equal(props.messages.length,1);assert.equal(calls.length,0);
 props.conversation=direct;props.schedulerThoughts=[thought()];await nextTick();assert.equal(ui.thoughtsOnRight.value,false);assert.equal(ui.thoughts.value.length,0,'switching to the targeted local private chat removes group thoughts');
 props.conversation={...group,kind:'direct'};await nextTick();assert.equal(ui.thoughts.value.length,0,'Channel private chats also exclude group thoughts');
 props.conversation=group;await nextTick();assert.equal(ui.thoughts.value.length,1,'switching back preserves the source group result');
});

test('real Channel timeline consumes the decision DTO while preserving legacy unknown-reason results',async t=>{
 const decision={shouldReply:false,reason:'本轮问题没有要求当前角色回答。',resolvedReferences:[]};
 const {ui,props,calls}=await componentFixture(t,'components/MessageTimeline.vue',{messages:[],conversation:group,characters:people,activeRuns:[],pending:[],active:true,schedulerThoughts:[thought({targetConversationId:null,kind:'result',status:'not-participating',decision})]},{conversationState,modules:{'../channel-scheduler-projection.mjs':projection,'../round-message-association.mjs':association}});
 assert.equal(ui.timelineItems.value[0].thought.decision.shouldReply,false);assert.equal(ui.timelineItems.value[0].thought.decision.reason,decision.reason);assert.equal(ui.timelineItems.value[0].thought.decision.resolvedReferences.length,0);assert.equal(calls.length,0);
 props.schedulerThoughts=[thought({kind:'result',status:'not-participating'})];await nextTick();assert.equal(Object.hasOwn(ui.timelineItems.value[0].thought,'decision'),false);assert.equal(props.messages.length,0);
});

test('status clock stops when inactive or hidden and does not issue API requests',async t=>{
 let clock=now,activeTimers=new Map(),sequence=0;const visibility={visibilityState:'visible',addEventListener(){},removeEventListener(){}};
 const {ui,props,calls}=await componentFixture(t,'components/ChannelSchedulerStatus.vue',{states:[state()],conversation:group,characters:people,active:true},{modules:{'../channel-scheduler-projection.mjs':projection},globals:{document:visibility,Date:class extends Date{static now(){return clock}},setInterval:callback=>{const id=++sequence;activeTimers.set(id,callback);return id},clearInterval:id=>activeTimers.delete(id)}});
 assert.equal(activeTimers.size,1);clock+=2000;[...activeTimers.values()][0]();assert.equal(ui.rows.value[0].debounce,'3 秒');assert.equal(calls.length,0);
 props.active=false;await nextTick();assert.equal(activeTimers.size,0);props.active=true;await nextTick();assert.equal(activeTimers.size,1);
 visibility.visibilityState='hidden';ui.sync();assert.equal(activeTimers.size,0);visibility.visibilityState='visible';ui.sync();assert.equal(activeTimers.size,1);
 props.states=[];await nextTick();assert.equal(activeTimers.size,0);
});
