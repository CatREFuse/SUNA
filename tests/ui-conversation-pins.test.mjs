import test from 'node:test';
import assert from 'node:assert/strict';
import {reactive,nextTick} from 'vue';
import * as conversationState from '../src/ui/conversation-state.mjs';
import * as sidebarNavigation from '../src/ui/sidebar-navigation.mjs';
import {componentFixture} from './vue-setup-fixture.mjs';
const {listConversations,pinnedConversations,activeDirectConversation,activeConversationTarget,saveConversationPin,createConversationController,initialConversationState}=conversationState;
const make=(id,extra={})=>({id,title:id,channel:'desktop',kind:'direct',participantIds:['a'],createdAt:'2026-11-01',version:2,active:true,pinned:false,pinnedAt:null,...extra});
const people=[{id:'a',name:'助手'},{id:'b',name:'同行者B'}];
const entries=()=>[make('active',{pinned:true,pinnedAt:'2026-11-03'}),make('old',{active:false,inactiveReason:'duplicate-direct',activeConversationId:'active',lastMessageAt:'2099-01-01',pinned:true}),make('group',{kind:'group',participantIds:['a','b'],pinned:true,pinnedAt:'2026-11-04'}),make('channel',{channel:'onebot',kind:'group',pinned:true,pinnedAt:'2026-11-05'}),make('b',{participantIds:['b'],pinned:true,pinnedAt:'2026-11-02'}),make('more',{kind:'group',pinned:true,pinnedAt:'2026-11-01'})];

test('pin strip uses exact active conversation IDs without a three-role limit or scope leakage',()=>{
 const all=entries(),original=structuredClone(all);assert.deepEqual(pinnedConversations(all,'desktop').map(c=>c.id),['group','active','b','more']);assert.deepEqual(pinnedConversations(all,'channel').map(c=>c.id),['channel']);assert.deepEqual(listConversations(all,'desktop').map(c=>c.id).includes('old'),false);assert.deepEqual(all,original);
 assert.equal(activeDirectConversation(all,'a').id,'active');assert.equal(activeConversationTarget(all[1],all).id,'active');assert.equal(activeConversationTarget({...all[1],activeConversationId:'channel'},all),null);assert.equal(activeConversationTarget({...all[1],activeConversationId:'b'},all),null);
});

test('an explicit historical selection survives refresh but cannot send or change its draft',async()=>{
 const snapshot={characters:people,conversations:entries()},state=reactive(initialConversationState()),calls=[];const controller=createConversationController({state,getSnapshot:()=>snapshot,request:async(...args)=>calls.push(args),refresh:async()=>{}});controller.reconcile();assert.notEqual(state.selected.desktop,'old');assert.equal(controller.select('old'),true);controller.reconcile();assert.equal(state.selected.desktop,'old');state.drafts.old='保留历史草稿';assert.equal(await controller.send('old'),false);assert.equal(calls.length,0);assert.equal(state.drafts.old,'保留历史草稿');assert.match(controller.errorFor('old'),/只读/);
});

test('pin persistence waits for the actual CAS acknowledgement and only sends pinned plus expectedVersion',async()=>{
 const snapshot={capabilities:{conversationLifecycleV1:true},conversations:[make('one')]};let pending,call;const request=(...args)=>{call=args;return new Promise(resolve=>pending=resolve)};
 const saving=saveConversationPin({id:'one',pinned:true,getSnapshot:()=>snapshot,request});assert.equal(snapshot.conversations[0].pinned,false);assert.deepEqual(call,['/conversations/one',{pinned:true,expectedVersion:2}]);pending({id:'one',version:3,pinned:true,pinnedAt:'2026-11-05T00:00:00Z',active:true});await saving;assert.equal(snapshot.conversations[0].pinned,true);assert.equal(snapshot.conversations[0].version,3);
 await saveConversationPin({id:'one',pinned:false,getSnapshot:()=>snapshot,request:async()=>({id:'one',version:4,pinned:false,pinnedAt:null})});assert.equal(snapshot.conversations[0].pinned,false);assert.equal(snapshot.conversations[0].pinnedAt,null);
});

test('unsupported, inactive, conflict and malformed pin responses do not fake a changed pin',async()=>{
 for(const patch of [{capabilities:{}},{conversations:[make('one',{active:false})]},{conversations:[make('one',{version:undefined})]}]){let calls=0;const snapshot={capabilities:{conversationLifecycleV1:true},conversations:[make('one')],...patch};await assert.rejects(saveConversationPin({id:'one',pinned:true,getSnapshot:()=>snapshot,request:async()=>{calls++;}}));assert.equal(calls,0);assert.equal(snapshot.conversations[0].pinned,false);}
 for(const response of [null,{}, {id:'other',version:3,pinned:true,pinnedAt:'2026-11-05'}, {id:'one',version:2,pinned:true,pinnedAt:'2026-11-05'}, {id:'one',version:3,pinned:false,pinnedAt:null}, {id:'one',version:3,pinned:true,pinnedAt:null}]){const snapshot={capabilities:{conversationLifecycleV1:true},conversations:[make('one')]};await assert.rejects(saveConversationPin({id:'one',pinned:true,getSnapshot:()=>snapshot,request:async()=>response}),{code:'CONVERSATION_PIN_UNCONFIRMED'});assert.equal(snapshot.conversations[0].pinned,false);assert.equal(snapshot.conversations[0].version,2);}
 const snapshot={capabilities:{conversationLifecycleV1:true},conversations:[make('one')]};await assert.rejects(saveConversationPin({id:'one',pinned:true,getSnapshot:()=>snapshot,request:async()=>{throw Object.assign(new Error('版本冲突'),{code:'VERSION_CONFLICT'})}}),{code:'VERSION_CONFLICT'});assert.equal(snapshot.conversations[0].pinned,false);
});

test('a newer refresh cannot be rolled back by a late pin acknowledgement',async()=>{
 const snapshot={capabilities:{conversationLifecycleV1:true},conversations:[make('one')]};let resolve;const saved=saveConversationPin({id:'one',pinned:true,getSnapshot:()=>snapshot,request:()=>new Promise(yes=>resolve=yes)});Object.assign(snapshot.conversations[0],{version:5,pinned:false,pinnedAt:null});resolve({id:'one',version:3,pinned:true,pinnedAt:'2026-11-05'});await saved;assert.equal(snapshot.conversations[0].version,5);assert.equal(snapshot.conversations[0].pinned,false);
});

test('list context menu supports keyboard opening, focus return and unsupported capability',async t=>{
 const {ui,props}=await componentFixture(t,'components/ConversationList.vue',{scope:'desktop',conversations:entries(),characters:people,selected:'active',query:'',kind:'all',drafts:{},busyIds:[],errorIds:[],loading:false,pinSupported:true},{conversationState,modules:{'../sidebar-navigation.mjs':sidebarNavigation}});
 assert.equal(ui.pins.value.length,4);let focused=0,prevented=0;ui.menuElement.value={getBoundingClientRect:()=>({width:144,height:42}),querySelector:()=>null};const trigger={isConnected:true,focus:()=>focused++,getBoundingClientRect:()=>({left:990,bottom:760})};const event={key:'F10',shiftKey:true,currentTarget:trigger,preventDefault:()=>prevented++,stopPropagation(){}};ui.contextKey(event,props.conversations[0]);await nextTick();assert.equal(ui.contextMenu.value.id,'active');assert.equal(ui.contextMenu.value.x,872);assert.equal(ui.contextMenu.value.y,718);assert.equal(ui.pinMenuLabel.value,'取消置顶');ui.menuKey({key:'Escape',preventDefault(){},stopPropagation(){}});assert.equal(ui.contextMenu.value,null);assert.equal(focused,1);assert.equal(prevented,1);
 await ui.openContextMenu({...event,key:'ContextMenu'},props.conversations[2]);props.pinSupported=false;await nextTick();assert.equal(ui.pinDisabled.value,true);assert.equal(ui.pinMenuLabel.value,'当前后端不支持置顶');props.scope='channel';await nextTick();assert.equal(ui.contextMenu.value,null);assert.deepEqual(Array.from(ui.pins.value,c=>c.id),['channel']);
});

test('context menu clamps its measured width and multiline height after label changes',async t=>{
 let size={width:144,height:42};const {ui,props}=await componentFixture(t,'components/ConversationList.vue',{scope:'desktop',conversations:entries(),characters:people,selected:'active',query:'',kind:'all',drafts:{},busyIds:[],errorIds:[],loading:false,pinSupported:true},{conversationState,modules:{'../sidebar-navigation.mjs':sidebarNavigation},window:{innerWidth:320,innerHeight:180}});
 ui.menuElement.value={getBoundingClientRect:()=>size,querySelector:()=>null};const trigger={getBoundingClientRect:()=>({left:302,bottom:176})};await ui.openContextMenu({currentTarget:trigger,clientX:312,clientY:174,preventDefault(){},stopPropagation(){}},props.conversations[0]);assert.equal(ui.contextMenu.value.x,168);assert.equal(ui.contextMenu.value.y,130);
 size={width:176,height:78};props.pinSupported=false;await nextTick();assert.equal(ui.pinMenuLabel.value,'当前后端不支持置顶');assert.equal(ui.contextMenu.value.x,136);assert.equal(ui.contextMenu.value.y,94);assert.equal(ui.contextMenu.value.x+size.width,312);assert.equal(ui.contextMenu.value.y+size.height,172);
});
