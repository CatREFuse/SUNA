import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';
import * as conversationState from '../src/ui/conversation-state.mjs';
import * as sidebarNavigation from '../src/ui/sidebar-navigation.mjs';
const item=(id,patch={})=>({id,title:id,channel:'desktop',kind:'direct',participantIds:['a'],version:2,active:true,pinned:false,pinnedAt:null,...patch});
const ids=value=>Array.from(value,row=>row.id);
const setup=(t,conversations,patch={})=>componentFixture(t,'components/ConversationList.vue',{scope:'desktop',conversations,characters:[{id:'a',name:'角色'}],selected:'one',query:'',kind:'all',drafts:{one:'保留草稿'},busyIds:[],errorIds:[],loading:false,channelEntry:true,...patch},{conversationState,modules:{'../sidebar-navigation.mjs':sidebarNavigation}});

test('pins and ordinary rows are disjoint and channel entry counts only ordinary rows',async t=>{
 const entries=[item('one',{pinned:true,pinnedAt:'2026-11-05'}),...Array.from({length:6},(_,i)=>item('row'+i)),item('inactive',{active:false,pinned:true})];
 const {ui,props}=await setup(t,entries);assert.deepEqual(ids(ui.pins.value),['one']);assert.deepEqual(ids(ui.ordinaryConversations.value),['row0','row1','row2','row3','row4','row5']);assert.equal(ui.channelEntryPosition.value,4);
 props.conversations=props.conversations.map(c=>c.id==='row0'||c.id==='row1'||c.id==='row2'?{...c,pinned:true,pinnedAt:'2026-11-05'}:c);await nextTick();assert.equal(ui.channelEntryPosition.value,3);assert.deepEqual(ids(ui.ordinaryConversations.value),['row3','row4','row5']);assert.equal(props.selected,'one');assert.equal(props.drafts.one,'保留草稿');
});

test('matching pins remain available during search and an all-pinned list is not an empty result',async t=>{
 const {ui,props}=await setup(t,[item('one',{pinned:true,pinnedAt:'2026-11-05'})],{query:'角色'});assert.equal(ui.visibleConversations.value.length,1);assert.equal(ui.pins.value.length,1);assert.equal(ui.ordinaryConversations.value.length,0);assert.equal(ui.channelEntryPosition.value,0);
 props.conversations=[];await nextTick();assert.equal(ui.visibleConversations.value.length,0);assert.equal(ui.pins.value.length,0);assert.equal(ui.ordinaryConversations.value.length,0);
});

test('explicit main-list admission preserves external pins without leaking other channel conversations',async t=>{
 const local=item('one',{pinned:true,pinnedAt:'2026-11-05'}),remote=item('remote',{channel:'onebot',pinned:true,pinnedAt:'2026-11-06'});
 const {ui,props}=await setup(t,[local,remote]);assert.deepEqual(ids(ui.pins.value),['one']);assert.deepEqual(ids(ui.ordinaryConversations.value),[]);
 props.includeChannels=true;await nextTick();assert.deepEqual(ids(ui.pins.value),['remote','one']);assert.deepEqual(ids(ui.ordinaryConversations.value),[]);
 props.scope='channel';await nextTick();assert.deepEqual(ids(ui.pins.value),['remote']);assert.deepEqual(ids(ui.visibleConversations.value),['remote']);
});

test('confirmed unpin restores the original ordinary position without changing chat, draft or pinning storage rules',async t=>{
 const pinned=item('one',{pinned:true,pinnedAt:'2026-11-05'});const {ui,props}=await setup(t,[item('before'),pinned,item('after')]);let resolve;
 const pending=conversationState.saveConversationPin({id:'one',pinned:false,getSnapshot:()=>({capabilities:{conversationLifecycleV1:true},conversations:props.conversations}),request:()=>new Promise(done=>resolve=done)});
 assert.deepEqual(ids(ui.ordinaryConversations.value),['before','after']);assert.deepEqual(ids(ui.pins.value),['one']);resolve({id:'one',version:3,pinned:false,pinnedAt:null});await pending;await nextTick();
 assert.deepEqual(ids(ui.pins.value),[]);assert.deepEqual(ids(ui.ordinaryConversations.value),['before','one','after']);assert.equal(props.selected,'one');assert.equal(props.drafts.one,'保留草稿');
});

test('legacy non-boolean pin flags cannot hide a conversation from both presentations',async t=>{
 const {ui}=await setup(t,[item('text-flag',{pinned:'false'}),item('number-flag',{pinned:1}),item('real-pin',{pinned:true,pinnedAt:'2026-11-05'})]);
 assert.deepEqual(ids(ui.pins.value),['real-pin']);assert.deepEqual(ids(ui.ordinaryConversations.value),['text-flag','number-flag']);
});
