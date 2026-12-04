import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';
async function fixture(t){let serial=0;const timers=new Map();const f=await componentFixture(t,'components/TooltipButton.vue',{label:'操作'},{globals:{setTimeout:(callback,delay)=>{const id=++serial;timers.set(id,{callback,delay});return id},clearTimeout:id=>timers.delete(id),getComputedStyle:()=>({visibility:'visible'}),MutationObserver:class{observe(){}disconnect(){}},document:{hidden:false,addEventListener(){},removeEventListener(){}}}});let available=true;f.ui.button.value={isConnected:true,closest:()=>available?null:{},getClientRects:()=>[{}],getBoundingClientRect:()=>({left:200,top:100,bottom:128,width:28})};return {...f,timers,hide:()=>available=false,async fire(delay){const entry=[...timers].find(([,entry])=>entry.delay===delay);assert.ok(entry,`timer ${delay} exists`);timers.delete(entry[0]);entry[1].callback();await nextTick()}};}
test('Grok tooltip uses source 300ms opening, 100ms dismissal and top offset8',async t=>{const f=await fixture(t);f.ui.hovered.value=true;f.ui.show();assert.equal(f.ui.visible.value,false);await f.fire(300);assert.equal(f.ui.visible.value,true);assert.equal(f.ui.position.value.top,'68px');f.ui.leave();assert.equal(f.ui.visible.value,true);await f.fire(100);assert.equal(f.ui.visible.value,false)});
test('pending tooltip cannot reopen after an explicit dismiss or after its owner becomes inert',async t=>{const f=await fixture(t);f.ui.hovered.value=true;f.ui.show();f.ui.dismissNow();assert.equal(f.timers.size,0);f.ui.show();f.hide();await f.fire(300);assert.equal(f.ui.visible.value,false)});
test('IME Escape is consumed without closing Modal',async t=>{const modal=await componentFixture(t,'components/Modal.vue',{open:false,title:'编辑'});for(const patch of [{isComposing:true},{keyCode:229}]){let prevented=0,stopped=0;const event={key:'Escape',preventDefault(){prevented++},stopPropagation(){stopped++},...patch};modal.ui.composingKey(event);assert.equal(prevented,1);assert.equal(stopped,1)}assert.equal(modal.events.length,0)});
test('composition-confirming Enter cannot select or close the active listbox option',async t=>{const f=await componentFixture(t,'components/CustomSelect.vue',{modelValue:'a',options:[{value:'a',label:'甲'},{value:'b',label:'乙'}]});f.ui.opened.value=true;f.ui.active.value=1;f.ui.keydown({key:'Enter',isComposing:true});assert.equal(f.props.modelValue,'a');assert.equal(f.ui.opened.value,true);f.ui.keydown({key:'Enter',keyCode:229});assert.equal(f.props.modelValue,'a');assert.equal(f.ui.opened.value,true)});

test('tooltip belongs to its active native dialog and opens in the top layer only after its delay',async t=>{
 const f=await fixture(t),dialog={kind:'native-dialog'};let opened=0;
 f.ui.button.value.closest=selector=>selector==='dialog[open]'?dialog:null;
 f.ui.tip.value={offsetWidth:90,offsetHeight:24,showPopover(){opened++}};
 f.ui.hovered.value=true;f.ui.show();assert.equal(opened,0);await f.fire(300);
 assert.equal(f.ui.teleportTarget.value,dialog);assert.equal(opened,1);
 f.ui.dismissNow();f.ui.show();const pending=[...f.timers.values()].find(timer=>timer.delay===300);pending.callback();f.ui.dismissNow();await nextTick();assert.equal(opened,1,'a late microtask must not reopen a dismissed native popover');
});
