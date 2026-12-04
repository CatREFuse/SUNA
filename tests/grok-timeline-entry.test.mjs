import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';
import * as association from '../src/ui/round-message-association.mjs';
import * as projection from '../src/ui/channel-scheduler-projection.mjs';
import {host as rowHost,style as rowStyle} from './timeline-render-host.mjs';
const message=id=>({id,conversationId:'c',text:id,sender:{id:'a',type:'character',name:'A'},createdAt:'2026-11-04T00:00:00Z',status:'delivered'});
const tick=async()=>{await nextTick();await nextTick()};
async function fixture(t){
 const f=await componentFixture(t,'components/MessageTimeline.vue',{conversation:{id:'c',channel:'desktop',kind:'direct'},messages:[message('one')],characters:[],activeRuns:[],pending:[],active:true},{modules:{'../round-message-association.mjs':association,'../channel-scheduler-projection.mjs':projection},globals:{setTimeout,clearTimeout}});
 const calls=[];f.ui.element.value={querySelectorAll:()=>f.props.messages.map(item=>({dataset:{message:item.id},querySelector:()=>({animate(frames,timing){calls.push({id:item.id,frames,timing});return {finished:Promise.resolve(),cancel(){}}}})}))};
 return {...f,animations:calls};
}

test('the first history baseline and prepended history stay still, while genuinely new tail rows enter once',async t=>{
 const f=await rowHost(t,{conversation:{id:'c',channel:'desktop',kind:'direct'},messages:[message('one')]});
 const entering=()=>f.entries().filter(node=>node.parent.props['data-flow-enter']);
 assert.equal(entering().length,0);
 f.props.messages=[message('older'),...f.props.messages];await tick();assert.equal(entering().length,0);
 f.props.messages=[...f.props.messages,message('new')];await tick();const entry=entering()[0];assert.equal(entering().length,1);assert.equal(entry.parent.props['data-message'],'new');assert.equal(f.insertions.find(record=>record.node===entry.parent).props['data-flow-enter'],true,'entry eligibility is committed before real row insertion');
 assert.match(rowStyle,/height:0/);assert.match(rowStyle,/data-flow-enter/);assert.doesNotMatch(rowStyle,/timeline-row-enter/);
 f.props.messages=[...f.props.messages];await tick();assert.equal(entering()[0],entry,'snapshot updates preserve the same in-flight entry node');f.end(entry);await tick();assert.equal(entering().length,0);
 f.props.messages=f.props.messages.filter(item=>item.id!=='new');await tick();f.props.messages=[...f.props.messages,message('new')];await tick();assert.equal(entering().length,0,'a consumed identity is not replayed when mounted again');
});

test('messages received while inactive are baselined and do not replay on activation',async t=>{
 const f=await rowHost(t,{conversation:{id:'c',channel:'desktop',kind:'direct'},messages:[message('one')]});const entering=()=>f.entries().filter(node=>node.parent.props['data-flow-enter']);
 f.props.active=false;await tick();f.props.messages=[...f.props.messages,message('hidden')];await tick();f.props.active=true;await tick();assert.equal(entering().length,0);
 f.props.messages=[...f.props.messages,message('visible')];await tick();assert.equal(entering().length,1);const entry=entering()[0];assert.equal(entry.parent.props['data-message'],'visible');assert.equal(f.insertions.find(record=>record.node===entry.parent).props['data-flow-enter'],true);
});

test('working and waiting mark states depend only on actual run and queue inputs',async t=>{
 const f=await fixture(t);assert.equal(f.ui.markState('a'),'idle');f.props.pending=[{characterId:'a'}];await tick();assert.equal(f.ui.markState('a'),'waiting');f.props.activeRuns=[{characterId:'a',runId:'real-run'}];await tick();assert.equal(f.ui.markState('a'),'working');assert.equal(f.ui.showProcessing.value,false,'loading UI is delayed rather than simulated at send time');f.props.activeRuns=[];f.props.pending=[];await tick();assert.equal(f.ui.markState('a'),'idle');assert.equal(f.ui.showProcessing.value,false);
});

test('message copy uses the real text and suppresses its action bar without altering conversation data',async t=>{
 const f=await fixture(t),before=JSON.stringify(f.props.messages);await f.ui.copyMessage(f.props.messages[0]);assert.deepEqual(f.clipboard,['one']);assert.equal(f.ui.dismissed.value,'one');assert.equal(f.ui.actionNotice.value,'消息已复制');assert.equal(JSON.stringify(f.props.messages),before);assert.equal(f.calls.length,0);
});

test('revealing a reading timeline does not force it to bottom; explicit user jump still does',async t=>{
 const f=await fixture(t),calls=[];await tick();f.ui.restorationPending=false;
 f.ui.follow={setActive(){},pinned:false,immediate(){calls.push('bottom')},onResize(){calls.push('anchor')},destroy(){}};
 f.ui.scrollToEnd({immediate:true,force:false});assert.deepEqual(calls,['anchor']);assert.equal(f.ui.follow.pinned,false);
 f.ui.follow.pinned=true;f.ui.scrollToEnd({immediate:true,force:false});assert.deepEqual(calls,['anchor','bottom']);
 f.ui.follow.pinned=false;f.ui.scrollToEnd({immediate:true,force:true});assert.equal(f.ui.follow.pinned,true);assert.deepEqual(calls,['anchor','bottom','bottom']);
});
