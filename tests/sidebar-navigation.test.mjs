import {test} from 'node:test';
import assert from 'node:assert/strict';
import {channelEntryIndex,createSidebarTransition} from '../src/ui/sidebar-navigation.mjs';
import * as sidebarNavigation from '../src/ui/sidebar-navigation.mjs';
import * as conversationState from '../src/ui/conversation-state.mjs';
import {componentFixture} from './vue-setup-fixture.mjs';

test('channel entry appends for short lists and never moves above the fifth normal row',()=>{
  assert.deepEqual([0,1,3,4,5,100].map(channelEntryIndex),[0,1,3,4,4,4]);
  assert.equal(channelEntryIndex(-3),0);assert.equal(channelEntryIndex(NaN),0);
});
function setup({reduced=false,afterRender=()=>Promise.resolve()}={}){
 const animations=[],settled=[],visibility=[];
 const node=hidden=>({hidden,style:{transform:'none',opacity:'1'},scrollTop:0,scrollLeft:0,scrollHeight:400,clientHeight:100,scrollWidth:100,clientWidth:100,
  animate(frames,options){let resolve,reject;const finished=new Promise((ok,no)=>{resolve=ok;reject=no});const animation={frames,options,finished,cancelled:false,finish:()=>resolve(),cancel(){this.cancelled=true;reject(new Error('cancelled'));}};animations.push(animation);return animation;}});
 const panes={conversations:node(false),channels:node(true)};
 const controller=createSidebarTransition({getPanes:()=>panes,onVisible(keys){visibility.push(keys);for(const [key,node] of Object.entries(panes))node.hidden=!keys.includes(key);},afterRender,readStyle:node=>node.style,reduced:()=>reduced,onSettled:key=>settled.push(key)});
 return {controller,animations,settled,visibility,panes};
}
test('a reversed push cancels old motions and only latest destination settles',async()=>{
 const {controller,animations,settled,panes}=setup();
 const push=controller.go('channels');await Promise.resolve();
 assert.equal(animations.length,2);assert.equal(animations[0].options.duration,200);
 // The browser would report an in-flight matrix here. Reversal must retain it.
 panes.conversations.style.transform='matrix(1, 0, 0, 1, -43, 0)';
 const back=controller.go('conversations');await Promise.resolve();
 assert.equal(animations[0].cancelled,true);assert.equal(animations[1].cancelled,true);
 assert.equal(animations[2].frames[0].transform,'matrix(1, 0, 0, 1, -43, 0)');
 animations.slice(2).forEach(animation=>animation.finish());
 assert.equal(await push,false);assert.equal(await back,true);
 assert.deepEqual(settled,['conversations']);assert.equal(panes.channels.hidden,true);
 controller.close();
});
test('reduce motion commits without animations and retains independent scroll positions',async()=>{
 const {controller,animations,panes}=setup({reduced:true});
 panes.conversations.scrollTop=225;
 await controller.go('channels');panes.channels.scrollTop=40;
 // A hidden pane losing its layout must not lose its saved reading position.
 panes.conversations.scrollTop=0;
 await controller.go('conversations');assert.equal(panes.conversations.scrollTop,225);
 panes.channels.scrollTop=0;
 await controller.go('channels');assert.equal(panes.channels.scrollTop,40);
 assert.equal(animations.length,0);controller.close();
});
test('closing while awaiting the next render prevents stale animation and completion',async()=>{
 let render;const {controller,animations,settled}=setup({afterRender:()=>new Promise(resolve=>render=resolve)});
 const pending=controller.go('channels');controller.close();render();
 assert.equal(await pending,false);assert.equal(animations.length,0);assert.deepEqual(settled,[]);
});
test('enabling reduce motion during transition cancels it and settles target once',async()=>{
 const {controller,animations,settled,panes}=setup();
 const push=controller.go('channels');await Promise.resolve();controller.finishNow();
 assert.equal(await push,false);assert.deepEqual(settled,['channels']);assert.equal(panes.conversations.hidden,true);
 assert.equal(animations.every(animation=>animation.cancelled),true);controller.close();
});

test('main pins honor explicit external admission and the channel page stays channel-only',async t=>{
 const desktop={id:'local',channel:'desktop',kind:'direct',title:'local',participantIds:['a'],pinned:true,pinnedAt:'2026-11-05'};
 const external={id:'remote',channel:'onebot',kind:'group',title:'remote',participantIds:['a'],pinned:true,pinnedAt:'2026-11-05'};
 const inactive={...desktop,id:'old',active:false};
 const {ui,props}=await componentFixture(t,'components/ConversationList.vue',{scope:'desktop',conversations:[desktop,external,inactive],characters:[{id:'a',name:'角色'}],selected:'local',query:'',kind:'direct',drafts:{},busyIds:[],errorIds:[],loading:false,includeChannels:false,channelEntry:true},{conversationState,modules:{'../sidebar-navigation.mjs':sidebarNavigation}});
 assert.deepEqual(Array.from(ui.visibleConversations.value,row=>row.id),['local']);
 props.includeChannels=true;await import('vue').then(Vue=>Vue.nextTick());
 assert.deepEqual(Array.from(ui.visibleConversations.value,row=>row.id),['local','remote']);
 assert.deepEqual(Array.from(ui.pins.value,row=>row.id),['local','remote']);
 assert.equal(ui.conversationName(external),'remote');
 props.scope='channel';await import('vue').then(Vue=>Vue.nextTick());
 assert.deepEqual(Array.from(ui.visibleConversations.value,row=>row.id),['remote']);
 assert.deepEqual(Array.from(ui.pins.value,row=>row.id),['remote']);
});
