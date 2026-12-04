import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import * as Vue from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';

async function fixture(t,props={}){
 const f=await componentFixture(t,'components/ChatComposer.vue',{text:'one line',attachments:[],active:true,conversationKey:'a',...props},{globals:{location:{origin:'http://fixture.invalid'}}});
 f.ui.root.value={};f.ui.shell.value={};f.ui.textarea.value={value:props.text??'one line',scrollHeight:20,style:{}};
 await f.ui.measure();return f;
}
function end(f,propertyName='height',target=f.ui.shell.value){f.ui.frameTransitionEnd({propertyName,target});}
async function multiline(f,height=40){f.props.text='a\nb';f.ui.textarea.value.value='a\nb';f.ui.textarea.value.scrollHeight=height;await f.ui.measure();}

test('first ordinary expansion stays animated until its own height transition ends',async t=>{
 const f=await fixture(t);assert.equal(f.ui.height.value,44);assert.equal(f.ui.heightSnap.value,false);
 await multiline(f);assert.equal(f.ui.expanded.value,true);assert.equal(f.ui.height.value,96);assert.equal(f.ui.expandedSettled.value,false);assert.equal(f.ui.heightSnap.value,false);
 // More measurements during the initial transition are not a completion signal.
 f.ui.textarea.value.scrollHeight=60;await f.ui.measure('layout');assert.equal(f.ui.height.value,116);assert.equal(f.ui.heightSnap.value,false);
 end(f,'border-radius');end(f,'height',{});assert.equal(f.ui.heightSnap.value,false);
 end(f);assert.equal(f.ui.expandedSettled.value,true);assert.equal(f.ui.heightSnap.value,true);
});
test('after settled expansion, multiline edits and width remeasurement snap height without collapsing',async t=>{
 const f=await fixture(t);await multiline(f);end(f);
 for(const measured of [80,120,60,20]){f.ui.textarea.value.scrollHeight=measured;await f.ui.measure('layout');assert.equal(f.ui.height.value,56+measured);assert.equal(f.ui.heightSnap.value,true);assert.equal(f.ui.expanded.value,true);}
});
test('IME expansion snaps immediately and remains settled when composition ends or is cancelled',async t=>{
 const f=await fixture(t);f.ui.composing.value=true;await multiline(f);assert.equal(f.ui.heightSnap.value,true);assert.equal(f.ui.expandedSettled.value,true);
 f.ui.compositionEnd();await nextTick();assert.equal(f.ui.composing.value,false);assert.equal(f.ui.heightSnap.value,true);
});
test('composition beginning during the first expansion switches to the source snap condition',async t=>{
 const f=await fixture(t);await multiline(f);assert.equal(f.ui.heightSnap.value,false);f.ui.composing.value=true;assert.equal(f.ui.heightSnap.value,true);assert.equal(f.ui.expandedSettled.value,true);
 f.ui.composing.value=false;assert.equal(f.ui.heightSnap.value,true);
});
test('sending clear returns to an animated compact height and resets settled state for the next expansion',async t=>{
 const f=await fixture(t);await multiline(f);end(f);f.props.text='';f.ui.textarea.value.value='';f.ui.textarea.value.scrollHeight=20;await f.ui.measure('submit');
 assert.equal(f.ui.height.value,44);assert.equal(f.ui.expanded.value,false);assert.equal(f.ui.heightSnap.value,false);assert.equal(f.ui.expandedSettled.value,false);end(f);assert.equal(f.ui.expandedSettled.value,false);
 await multiline(f);assert.equal(f.ui.heightSnap.value,false,'the next ordinary expansion is not mistaken for an already settled one');
});
test('attachment and reply expansions share the same settled-height policy and removal still animates collapse',async t=>{
 const f=await fixture(t);f.ui.attachmentRow.value={offsetHeight:88};f.props.attachments=[{key:'a',name:'sample.png',kind:'image',status:'ready'}];await f.ui.measure();assert.equal(f.ui.heightSnap.value,false);end(f);assert.equal(f.ui.heightSnap.value,true);
 f.props.reply={messageId:'m',senderName:'Person',text:'quote'};f.ui.replyRow.value={offsetHeight:44};await f.ui.measure();assert.equal(f.ui.heightSnap.value,true);
 f.props.attachments=[];f.props.reply=undefined;f.props.text='';f.ui.textarea.value.value='';await f.ui.measure();assert.equal(f.ui.height.value,44);assert.equal(f.ui.heightSnap.value,false);
});
test('conversation switching resets settling and disabled/hidden remeasure cannot fabricate a completed transition',async t=>{
 const f=await fixture(t);await multiline(f);end(f);f.props.active=false;f.ui.textarea.value.scrollHeight=100;await f.ui.measure();assert.equal(f.ui.height.value,96);
 f.props.text='';f.ui.textarea.value.value='';f.props.conversationKey='b';await nextTick();assert.equal(f.ui.expandedSettled.value,false);assert.equal(f.ui.heightSnap.value,false);
 f.props.active=true;f.ui.textarea.value.scrollHeight=20;await f.ui.measure();await multiline(f);assert.equal(f.ui.heightSnap.value,false);
});

test('same-height restored expanded draft remains settled without waiting for a nonexistent height transition',async t=>{
 const f=await fixture(t);await multiline(f);end(f);assert.equal(f.ui.height.value,96);f.props.text='c\nd';f.ui.textarea.value.value='c\nd';f.props.conversationKey='b';await nextTick();await f.ui.measure();assert.equal(f.ui.height.value,96);assert.equal(f.ui.expandedSettled.value,true);assert.equal(f.ui.heightSnap.value,true);
 f.ui.textarea.value.scrollHeight=60;await f.ui.measure('layout');assert.equal(f.ui.height.value,116);assert.equal(f.ui.heightSnap.value,true);
});
test('an unsettled expansion or a changed restored height cannot fabricate completion on conversation change',async t=>{
 for(const settled of [false,true]){
  const f=await fixture(t);await multiline(f);if(settled)end(f);f.props.text='other\ndraft';f.ui.textarea.value.value='other\ndraft';f.ui.textarea.value.scrollHeight=settled?80:40;f.props.conversationKey='b';await nextTick();await f.ui.measure();assert.equal(f.ui.heightSnap.value,false);assert.equal(f.ui.expandedSettled.value,false);end(f);assert.equal(f.ui.heightSnap.value,true);
 }
});

test('a consumed restore marker cannot resurrect after a compact or different-height restoration',async t=>{
 for(const compact of [true,false]){
  const f=await fixture(t);await multiline(f);end(f);f.props.conversationKey='b';f.props.text=compact?'':'different\nheight';f.ui.textarea.value.value=f.props.text;f.ui.textarea.value.scrollHeight=compact?20:80;await nextTick();await f.ui.measure();assert.equal(f.ui.heightSnap.value,false);
  // Return to the old numerical target without any transition-end signal.
  f.props.text='new\nedit';f.ui.textarea.value.value=f.props.text;f.ui.textarea.value.scrollHeight=40;await f.ui.measure();assert.equal(f.ui.height.value,96);assert.equal(f.ui.heightSnap.value,false);
 }
});
test('rapid slot changes keep a still-stable frame marker owned by the final slot only',async t=>{
 const f=await fixture(t);await multiline(f);end(f);f.props.conversationKey='b';await nextTick();f.props.conversationKey='c';f.props.text='final\nslot';f.ui.textarea.value.value=f.props.text;await nextTick();await f.ui.measure();assert.equal(f.ui.height.value,96);assert.equal(f.ui.heightSnap.value,true);assert.equal(f.props.conversationKey,'c');
});

test('an old measure cannot write geometry after A to B to A even when its original key matches again',async t=>{
 let pause=false;const pending=[];
 const f=await componentFixture(t,'components/ChatComposer.vue',{text:'a\nb',attachments:[],active:true,conversationKey:'a'},{modules:{vue:{...Vue,nextTick:()=>pause?new Promise(resolve=>pending.push(resolve)):Vue.nextTick()}},globals:{location:{origin:'http://fixture.invalid'}}});
 f.ui.root.value={};f.ui.shell.value={};f.ui.textarea.value={value:'a\nb',scrollHeight:40,style:{}};await f.ui.measure();end(f);assert.equal(f.ui.height.value,96);
 pause=true;f.ui.textarea.value.scrollHeight=80;const stale=f.ui.measure('layout');assert.equal(pending.length,1);pending.shift()();for(let i=0;i<5&&!pending.length;i++)await Promise.resolve();assert.equal(pending.length,1);const releaseStale=pending.shift();
 f.props.conversationKey='b';await Vue.nextTick();f.props.conversationKey='a';f.props.text='';f.ui.textarea.value.value='';f.ui.textarea.value.scrollHeight=20;await Vue.nextTick();
 pause=false;releaseStale();await stale;assert.equal(f.ui.height.value,96,'outdated 136px geometry must never be applied to the restored slot');
 for(let i=0;pending.length&&i<10;i++){pending.splice(0).forEach(resolve=>resolve());await Promise.resolve();await Vue.nextTick();}
 await f.ui.measure();assert.equal(f.ui.height.value,44);assert.equal(f.ui.heightSnap.value,false);
});
