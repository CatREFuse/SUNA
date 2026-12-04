import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';

async function flush(){await nextTick();await Promise.resolve();await nextTick()}
function key(value){return {key:value,preventDefault(){},stopPropagation(){}}}
const options=[{value:false,label:'继续处理',icon:'play'},{value:true,label:'结束本次回执',icon:'stop'},{value:'dynamic',label:'Worker 决定'},{value:'unavailable',label:'Unavailable',disabled:true}];

test('custom select keyboard preserves boolean values, skips disabled options and restores focus',async t=>{
  const {ui,props,events}=await componentFixture(t,'components/CustomSelect.vue',{modelValue:false,options});
  let focus=0,show=0,hide=0;
  assert.equal(ui.selectedIcon.value,'play');
  ui.button.value={focus(){focus++},getBoundingClientRect(){return {left:100,top:100,bottom:140,width:220}}};
  ui.menu.value={showPopover(){show++},hidePopover(){hide++},querySelector(){return null}};
  ui.keydown(key('ArrowDown'));await flush();
  assert.equal(ui.opened.value,true);assert.equal(ui.active.value,0);assert.equal(show,1);
  ui.keydown(key('ArrowDown'));ui.keydown(key('Enter'));await flush();
  assert.equal(props.modelValue,true);assert.equal(typeof props.modelValue,'boolean');assert.equal(ui.selectedIcon.value,'stop');assert.equal(ui.opened.value,false);assert.equal(focus,1);assert.equal(hide,1);
  ui.keydown(key('End'));await flush();assert.equal(ui.active.value,2);
  ui.keydown(key('ArrowDown'));assert.equal(ui.active.value,2);
  ui.keydown(key('Escape'));assert.equal(ui.opened.value,false);assert.equal(props.modelValue,true);assert.equal(focus,2);
  assert.deepEqual(events.filter(e=>e[0]==='content').map(e=>e[1]),[true]);
});

test('custom select typeahead, outside close, Tab and disabled state do not commit a pending choice',async t=>{
  const {ui,props}=await componentFixture(t,'components/CustomSelect.vue',{modelValue:false,options});
  let focus=0;
  ui.button.value={focus(){focus++},contains(){return false}};
  ui.keydown(key('w'));await flush();assert.equal(ui.active.value,2);
  ui.keydown(key('Tab'));assert.equal(ui.opened.value,false);assert.equal(focus,0);assert.equal(props.modelValue,false);
  ui.keydown(key('ArrowDown'));await flush();ui.pointer({target:{}});assert.equal(ui.opened.value,false);assert.equal(focus,0);
  props.disabled=true;await flush();ui.keydown(key('ArrowDown'));ui.choose(1);assert.equal(ui.opened.value,false);assert.equal(props.modelValue,false);
});

test('custom select positions long option list above low anchors within the viewport',async t=>{
  const {ui}=await componentFixture(t,'components/CustomSelect.vue',{modelValue:false,options});
  ui.button.value={getBoundingClientRect(){return {left:950,top:710,bottom:754,width:220}}};
  ui.menu.value={hidePopover(){}};ui.place();
  assert.equal(ui.position.value.left,'796px');assert.equal(ui.position.value.bottom,'66px');assert.equal(ui.position.value.maxHeight,'280px');
});
