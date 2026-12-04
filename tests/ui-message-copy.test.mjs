import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';
import * as association from '../src/ui/round-message-association.mjs';
import * as projection from '../src/ui/channel-scheduler-projection.mjs';
const text='老师 👋\n**原文**\n```bash\nprintf "%s" "$HOME"\n```\n尾部空格  ';
async function fixture(t,options={}){
 let cleanup;const f=await componentFixture({after(fn){cleanup=fn}},'components/MessageTimeline.vue',{conversation:{id:'c',channel:'desktop',kind:'direct'},messages:[{id:'one',conversationId:'c',text,sender:{id:'a',type:'character'},status:'delivered'}],characters:[],activeRuns:[],pending:[],active:true},{modules:{'../round-message-association.mjs':association,'../channel-scheduler-projection.mjs':projection},globals:{setTimeout,clearTimeout,...options.globals},window:options.window});
 let closed=false;const close=()=>{if(!closed){closed=true;cleanup()}};t.after(close);await nextTick();return{...f,close};
}
test('bubble prefers native text bridge when browser clipboard is denied, preserving full source',async t=>{
 const native=[],f=await fixture(t,{window:{sandbook:{writeClipboardText:async value=>native.push(value)}},globals:{navigator:{clipboard:{writeText:async()=>{throw Error('denied')}}}}}),before=JSON.stringify(f.props.messages);
 await f.ui.copyMessage(f.props.messages[0]);assert.deepEqual(native,[text]);assert.equal(f.ui.actionNotice.value,'消息已复制');assert.equal(f.ui.dismissed.value,'one');assert.equal(JSON.stringify(f.props.messages),before);assert.equal(f.calls.length,0);
});
test('ordinary browser without bridge retains Clipboard API copy',async t=>{const f=await fixture(t);await f.ui.copyMessage(f.props.messages[0]);assert.deepEqual(f.clipboard,[text]);assert.equal(f.ui.actionNotice.value,'消息已复制')});
test('native rejection does not fall back, report success or expose underlying error',async t=>{
 const f=await fixture(t,{window:{sandbook:{writeClipboardText:async()=>{throw Error('private fixture diagnostic')}}}});await f.ui.copyMessage(f.props.messages[0]);assert.deepEqual(f.clipboard,[]);assert.equal(f.ui.actionNotice.value,'复制失败，请重试');assert.equal(f.ui.dismissed.value,'one');
});
test('unavailable or denied browser clipboard shows real failure',async t=>{
 for(const navigator of [{},{clipboard:{writeText:async()=>{throw Error('NotAllowedError')}}}]){const f=await fixture(t,{globals:{navigator}});await f.ui.copyMessage(f.props.messages[0]);assert.equal(f.ui.actionNotice.value,'复制失败，请重试')}
});
for(const mode of ['switch','inactive','unmount'])for(const outcome of ['resolve','reject'])test(`late ${outcome} copy does not write notice after ${mode}`,async t=>{
 let resolve,reject;const f=await fixture(t,{window:{sandbook:{writeClipboardText:()=>new Promise((yes,no)=>{resolve=yes;reject=no})}}});const work=f.ui.copyMessage(f.props.messages[0]);
 if(mode==='switch')f.props.conversation={...f.props.conversation,id:'other'};else if(mode==='inactive')f.props.active=false;else f.close();await nextTick();
 f.ui.actionNotice.value='current notice';f.ui.dismissed.value='current message';outcome==='resolve'?resolve():reject(Error('late fixture'));await work;assert.equal(f.ui.actionNotice.value,'current notice');assert.equal(f.ui.dismissed.value,'current message');
});
