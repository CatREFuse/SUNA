import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture,settle} from './vue-setup-fixture.mjs';
import * as conversationState from '../src/ui/conversation-state.mjs';
import {mergeGroupScheduler} from '../src/core/group-scheduler.mjs';

const conversation=(patch={})=>({id:'group-a',kind:'group',channel:'desktop',participantIds:['a','b'],version:1,scheduler:{enabled:true},...patch});
const state=(developerMode=false)=>({characters:[{id:'a',name:'A',pet:{type:'frames'}},{id:'b',name:'B',pet:{type:'frames'}}],conversations:[],activity:[],settings:{developerMode}});
async function fixture(t,patch={}){
 const updates=[];
 const f=await componentFixture(t,'components/ConversationDetails.vue',{state:state(),conversation:conversation(),tab:'groups',active:true,overlayBlocked:false,preferences:{layout:'vertical',collapsed:{},perRound:false,open:true},'onUpdate:tab':value=>updates.push(['tab',value]),'onUpdate:preferences':value=>updates.push(['preferences',value]),...patch},{modules:{'../conversation-state.mjs':conversationState}});
 return {...f,updates};
}


test('only allowed tabs can activate controls; old layout values cannot expose hidden logs',async t=>{
 const f=await fixture(t,{tab:'logs'});
 for(const layout of ['vertical','horizontal','tabs']){f.props.preferences.layout=layout;await nextTick();assert.deepEqual(Array.from(f.ui.tabs.value,x=>x.id),['groups','schedule','work']);assert.equal(f.ui.selectedTab.value,'groups');assert.equal(f.ui.running('logs'),false)}
 f.props.state.settings.developerMode=true;await nextTick();assert.equal(f.ui.selectedTab.value,'logs');assert.equal(f.ui.running('logs'),true);
 f.props.state.settings.developerMode=false;await nextTick();assert.equal(f.ui.available('logs'),false);assert.equal(f.ui.running('logs'),false);assert.ok(f.updates.some(([type,value])=>type==='tab'&&value==='groups'));assert.equal(f.calls.length,0);
});
test('per-conversation role selection survives navigation and missing participants fall back safely',async t=>{
 const f=await fixture(t,{tab:'groups'});f.ui.petSelections.value['group-a']='b';assert.equal(f.ui.currentPet.value.id,'b');
 f.props.conversation=conversation({id:'private',kind:'direct',participantIds:['a']});await nextTick();assert.equal(f.ui.available('groups'),false);assert.equal(f.ui.running('groups'),false);assert.equal(f.ui.selectedTab.value,'moments');assert.equal(f.ui.currentPet.value.id,'a');
 f.props.conversation=conversation();await nextTick();assert.equal(f.ui.currentPet.value.id,'b');f.props.conversation=conversation({participantIds:['a']});await nextTick();assert.equal(f.ui.currentPet.value.id,'a');
});
test('persistent portrait runs across tabs but stops for obscured and fully closed surfaces',async t=>{
 const f=await fixture(t,{presented:true});assert.equal(f.ui.petRunning.value,true);f.props.tab='groups';await nextTick();assert.equal(f.ui.petRunning.value,true);
 f.props.active=false;await nextTick();assert.equal(f.ui.petRunning.value,true,'closing clip remains presented');f.props.presented=false;await nextTick();assert.equal(f.ui.petRunning.value,false);
 f.props.active=true;f.props.presented=true;f.props.overlayBlocked=true;await nextTick();assert.equal(f.ui.petRunning.value,false);assert.equal(f.ui.running('groups'),false);
});
test('arrows move focus without activation and unavailable tabs cannot be chosen',async t=>{
 const f=await fixture(t);let current=0;const focused=[],nodes=[0,1].map(index=>({focus(){current=index;focused.push(index)},parentElement:null})),parent={querySelectorAll:()=>nodes};nodes.forEach(n=>n.parentElement=parent);
 const key=key=>f.ui.tabKey({key,currentTarget:nodes[current],preventDefault(){}});key('ArrowLeft');key('ArrowLeft');key('End');key('Home');assert.deepEqual(focused,[1,0,1,0]);assert.equal(f.ui.selectedTab.value,'groups');assert.equal(f.updates.length,0);f.ui.chooseTab('logs');assert.equal(f.updates.length,0);f.ui.chooseTab('groups');assert.deepEqual(f.updates[0],['tab','groups']);
});
test('legacy tabs fall back to the conversation default in both group scopes and private chat',async t=>{
 for(const channel of ['desktop','onebot']){
  const group=await fixture(t,{conversation:conversation({channel}),tab:'album',state:state(true)});
  const first=channel==='desktop'?'groups':'settings';
  assert.deepEqual(Array.from(group.ui.tabs.value,x=>x.id),channel==='desktop'?['groups','schedule','work','logs']:['settings','groups','schedule','work','logs']);
  assert.equal(group.ui.selectedTab.value,first);
  assert.deepEqual(group.updates,[['tab',first]]);
 }
 for(const tab of ['details','appearance','album']){
  const direct=await fixture(t,{conversation:conversation({kind:'direct',participantIds:['a']}),tab});
  assert.deepEqual(Array.from(direct.ui.tabs.value,x=>x.id),['moments','work','emojis','schedule','outfits','skills']);
  assert.equal(direct.ui.selectedTab.value,'moments');
  assert.deepEqual(direct.updates,[['tab','moments']]);
 }
});
test('group schedule waits for activation and uses versioned conversation operations without a portrait',async t=>{
 const task={id:'task/1',characterId:'b',title:'日程',enabled:true,effectiveEnabled:true,scheduleType:'cron',version:3};
 const f=await componentFixture(t,'components/CharacterActivity.vue',{pane:'schedule',groupParticipants:state().characters,conversationId:'qq/group',active:false},{globals:{AbortController}});
 assert.equal(f.calls.length,0);
 f.props.active=true;await nextTick();
 const path='/conversations/qq%2Fgroup/schedule';
 assert.equal(f.calls[0].url,path);
 await settle(f.calls[0],{items:[task],timeZone:'Asia/Shanghai'});
 assert.equal(f.ui.scheduleLabel(task),'B · 日程');
 const saving=f.ui.toggle(task,false);
 assert.deepEqual(f.calls[1].body,{enabled:false,expectedVersion:3});
 assert.equal(f.calls[1].url,path+'/task%2F1');
 assert.equal(f.calls[1].method,'POST');
 f.props.active=false;await nextTick();
 await settle(f.calls[1],{...task,enabled:false,version:4});await saving;
 assert.equal(f.ui.schedules.value[0].enabled,true);
 assert.equal(f.calls.length,2);
});
test('related group navigation is confined to the same scope and shared roles',async t=>{const f=await fixture(t);f.props.state.conversations=[conversation(),conversation({id:'related'}),conversation({id:'private',kind:'direct'}),conversation({id:'unrelated',participantIds:['c']}),conversation({id:'channel',channel:'qq'})];assert.deepEqual(Array.from(f.ui.related.value,x=>x.id),['related']);});
test('scheduler drafts survive group to private to group and a late save updates only its captured group',async t=>{
 const group=conversation({channel:'desktop'});const f=await componentFixture(t,'components/GroupSchedulerControls.vue',{conversation:group,active:true},{modules:{'../../core/group-scheduler.mjs':{mergeGroupScheduler}},globals:{AbortController,setTimeout,clearTimeout}});
 f.ui.entry.value.draft.idleMs='3';const saving=f.ui.save();
 f.props.conversation=conversation({id:'private',kind:'direct'});f.props.active=false;await nextTick();
 assert.equal(await f.ui.save(),false);assert.equal(f.calls.length,1);
 await settle(f.calls[0],conversation({channel:'desktop',version:2,scheduler:{enabled:true,idleMs:3000}}));assert.equal(await saving,true);
 assert.equal(f.ui.entry.value.latest.id,'private');assert.equal(f.events.some(([name])=>name==='notice'),false);
 f.props.conversation=group;f.props.active=true;await nextTick();assert.equal(f.ui.entry.value.draft.idleMs,'3');assert.equal(f.ui.entry.value.version,2);
});


test('late portrait failures cannot mark another role or replacement asset failed',async t=>{const f=await fixture(t);f.props.state.characters[0].pet={type:'frames',url:'/first.png'};await nextTick();const first=f.ui.petRenderHandlers.value.error;f.ui.petSelections.value['group-a']='b';f.props.state.characters[1].pet={type:'frames',url:'/second.png'};await nextTick();first(new Error('old asset'));assert.equal(f.ui.petFailures.value[f.ui.petKey.value],undefined);const current=f.ui.petRenderHandlers.value.error;current(new Error('current asset'));assert.equal(f.ui.petFailures.value[f.ui.petKey.value],true);f.props.state.characters[1].pet.url='/replacement.png';await nextTick();assert.equal(f.ui.petFailures.value[f.ui.petKey.value],undefined);});

test('Channel private chat opens current conversation settings and never exposes role content tabs',async t=>{
 const f=await fixture(t,{conversation:conversation({id:'channel-private',channel:'onebot',kind:'direct',title:'联系人',participantIds:['a']}),tab:'moments',state:state(true)});
 assert.equal(f.ui.selectedTab.value,'settings');
 assert.deepEqual(Array.from(f.ui.tabs.value,x=>x.id),['settings','work','logs']);
 assert.equal(f.ui.running('settings'),true);
 assert.equal(f.ui.running('moments'),false);
 f.props.active=false;await nextTick();assert.equal(f.ui.running('settings'),false);
 f.props.active=true;f.props.conversation=conversation({id:'channel-group',channel:'onebot'});await nextTick();
 assert.deepEqual(Array.from(f.ui.tabs.value,x=>x.id),['settings','groups','schedule','work','logs']);
 f.props.conversation=conversation({id:'local-private',kind:'direct',participantIds:['a']});await nextTick();
 assert.equal(f.ui.selectedTab.value,'moments');
 assert.equal(f.ui.available('settings'),false);
});

test('work follows the role in private chat and respects the current conversation and Channel view',async t=>{
 const receipt=(uid,characterId,conversationId)=>({uid,characterId,conversationId,kind:'delegated',phase:'running',revision:1,acceptedAt:'2026-11-25',updatedAt:'2026-11-25'});
 const a=receipt('task-a','a','group-a'), b=receipt('task-b','b','group-a'), other=receipt('task-other','a','elsewhere');
 const f=await fixture(t,{tab:'work',state:{...state(),taskReceipts:[a,b,other,{...a,uid:'hidden',kind:'progress'}],activity:[
  {runId:'run-a',characterId:'a',conversationId:'group-a'},
  {runId:'run-elsewhere',characterId:'a',conversationId:'elsewhere'}],
  background:{tasks:[{id:'worker',characterId:'a',type:'diary',status:'running'}]}}});
 const ids=()=>Array.from(f.ui.workReceipts.value,x=>x.uid);
 assert.deepEqual(ids(),['task-a']);
 f.ui.petSelections.value['group-a']='b';assert.deepEqual(ids(),['task-b']);
 f.props.conversation=conversation({channel:'qq',viewCharacterId:'a'});await nextTick();
 assert.deepEqual(ids(),['task-a']);
 f.props.conversation=conversation({channel:'qq',viewCharacterId:'missing'});await nextTick();
 assert.deepEqual(ids(),[]);
 f.props.conversation=conversation({id:'direct-a',participantIds:['a'],kind:'direct'});await nextTick();
 assert.deepEqual(ids(),['task-a','task-other']);
});

test('installed MCP connectors remain read-only alongside versioned skill switches', async t=>{
 const connector={kind:'mcp',id:'mcp:inventory',name:'工作台',status:'configured',scope:'runtime'};
 const builtin={kind:'skill',id:'builtin',name:'suna-hook-message',builtin:true,enabled:true};
 const skill={kind:'skill',id:'managed',name:'整理图片',enabled:true};
 const f=await componentFixture(t,'components/CharacterActivity.vue',{
  pane:'skills',person:{id:'a',name:'A'},conversationId:'private',active:true,
 },{globals:{AbortController}});
 const url='/conversations/private/role-skills/a';
 assert.equal(f.calls[0].url,url);
 await settle(f.calls[0],{status:'ready',items:[connector,builtin,skill],version:3});
 assert.equal(f.ui.skills.value.items[0].status,'configured');
 assert.equal(f.ui.connectorStatus('configured'),'已配置');
 assert.equal(f.ui.connectorStatus('disabled'),'已停用');
 assert.equal(f.ui.connectorStatus('unavailable'),'状态不可用');
 assert.equal(f.ui.connectorStatus('constructor'),'状态不可用');
 await f.ui.toggle(connector,false);
 await f.ui.toggle(builtin,false);
 assert.equal(f.calls.length,1);
 const pending=f.ui.toggle(skill,false);
 assert.deepEqual(f.calls[1].body,{id:'managed',enabled:false,expectedVersion:3});
 assert.equal(f.calls[1].method,'PATCH');
 assert.equal(f.calls[1].url,url);
 f.props.active=false;
 await nextTick();
 await settle(f.calls[1],{status:'ready',items:[connector,builtin,{...skill,enabled:false}],version:4});
 await pending;
 assert.equal(f.calls.length,2);
});
