import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';
import {ACCENT_PRESETS} from '../src/ui/accent-color.mjs';
const fixture=(t,props={})=>componentFixture(t,'components/AccentColorPicker.vue',{modelValue:'#38bdf8',disabled:false,...props});
const emitted=f=>f.events.filter(([type])=>type==='content').map(([,value])=>value);
const key=(value,patch={})=>({key:value,preventDefault(){},...patch});

function plane(f){const captures=new Set();f.ui.plane.value={getBoundingClientRect:()=>({left:10,top:20,width:200,height:100}),setPointerCapture:id=>captures.add(id),hasPointerCapture:id=>captures.has(id),releasePointerCapture:id=>captures.delete(id)};return captures;}
const pointer=(patch={})=>({button:0,pointerId:7,clientX:210,clientY:20,preventDefault(){},...patch});

test('HEX input emits only complete six digit colors and normalizes case',async t=>{
 const f=await fixture(t);
 for(const value of ['','#','fff','#abcd','red','#12345g','#12345678']){f.ui.hexText.value=value;f.ui.updateHex();assert.equal(f.ui.invalidHex.value,true);}
 assert.deepEqual(emitted(f),[]);f.ui.hexText.value='A855F7';f.ui.updateHex();await nextTick();assert.deepEqual(emitted(f),['#a855f7']);assert.equal(f.ui.color.value,'#a855f7');assert.equal(f.ui.invalidHex.value,false);
});

test('disabled picker cannot emit from HEX, presets, HSV, pointer or keyboard paths',async t=>{
 const f=await fixture(t,{disabled:true});const captures=plane(f);f.ui.hexText.value='#ef4444';f.ui.updateHex();f.ui.setColor('#22c55e');f.ui.hue.value=240;f.ui.updateHsv();f.ui.startDrag(pointer());f.ui.planeKey(key('ArrowLeft'));
 assert.deepEqual(emitted(f),[]);assert.equal(captures.size,0);assert.equal(f.props.modelValue,'#38bdf8');
});

test('preset keyboard wraps in displayed order, supports Home and End, and focuses the selected radio',async t=>{
 const f=await fixture(t),focus=[];const nodes=ACCENT_PRESETS.map((_,index)=>({focus:()=>focus.push(index)}));const event=value=>key(value,{currentTarget:{parentElement:{querySelectorAll:()=>nodes}}});
 assert.equal(ACCENT_PRESETS.length,7);f.ui.presetKey(event('ArrowLeft'),0);assert.equal(emitted(f).at(-1),ACCENT_PRESETS[6].value);assert.equal(focus.at(-1),6);
 f.ui.presetKey(event('ArrowRight'),6);assert.equal(emitted(f).at(-1),ACCENT_PRESETS[0].value);assert.equal(focus.at(-1),0);
 f.ui.presetKey(event('End'),0);assert.equal(focus.at(-1),6);f.ui.presetKey(event('Home'),6);assert.equal(focus.at(-1),0);const count=emitted(f).length;f.ui.presetKey(event('Tab'),0);assert.equal(emitted(f).length,count);
});

test('HSV plane clamps outside coordinates and tracks only its captured pointer',async t=>{
 const f=await fixture(t,{modelValue:'#ff0000'}),captures=plane(f);
 f.ui.startDrag(pointer({button:2}));assert.equal(captures.size,0);f.ui.startDrag(pointer());assert.equal(captures.has(7),true);assert.equal(emitted(f).at(-1),'#ff0000');
 const count=emitted(f).length;f.ui.selectPoint(pointer({pointerId:8,clientX:10,clientY:120}));assert.equal(emitted(f).length,count);
 f.ui.startDrag(pointer({pointerId:8}));assert.equal(captures.has(8),false);f.ui.selectPoint(pointer({clientX:999,clientY:-100}));assert.equal(f.ui.saturation.value,1);assert.equal(f.ui.value.value,1);
 f.ui.selectPoint(pointer({clientX:-100,clientY:999}));assert.equal(f.ui.saturation.value,0);assert.equal(f.ui.value.value,0);assert.equal(emitted(f).at(-1),'#000000');f.ui.stopDrag();assert.equal(captures.size,0);
});

test('plane keyboard adjusts HSV within bounds and respects modifiers and coarse steps',async t=>{
 const f=await fixture(t,{modelValue:'#ff0000'});f.ui.planeKey(key('ArrowRight'));assert.equal(f.ui.saturation.value,1);f.ui.planeKey(key('ArrowUp'));assert.equal(f.ui.value.value,1);
 f.ui.planeKey(key('ArrowLeft',{shiftKey:true}));assert.ok(Math.abs(f.ui.saturation.value-.9)<1e-9);const count=emitted(f).length;f.ui.planeKey(key('ArrowDown',{altKey:true}));assert.equal(emitted(f).length,count);
 f.ui.planeKey(key('Home'));assert.equal(f.ui.saturation.value,0);f.ui.planeKey(key('End'));assert.equal(f.ui.saturation.value,1);
});

test('achromatic v-model echoes retain the selected hue and black retains saturation for later brightening',async t=>{
 const f=await fixture(t,{modelValue:'#0000ff'});assert.equal(Math.round(f.ui.hue.value),240);
 f.ui.saturation.value=0;f.ui.value.value=.5;f.ui.updateHsv();await nextTick();assert.equal(f.props.modelValue,'#808080');assert.equal(Math.round(f.ui.hue.value),240);
 f.ui.saturation.value=1;f.ui.value.value=1;f.ui.updateHsv();await nextTick();assert.equal(f.props.modelValue,'#0000ff');
 f.ui.value.value=0;f.ui.updateHsv();await nextTick();assert.equal(f.props.modelValue,'#000000');assert.equal(Math.round(f.ui.hue.value),240);assert.equal(f.ui.saturation.value,1);
 f.ui.value.value=1;f.ui.updateHsv();await nextTick();assert.equal(f.props.modelValue,'#0000ff');
});

test('disabling the picker releases an in-progress capture and unrelated pointer release does not steal it',async t=>{
 const f=await fixture(t),captures=plane(f);f.ui.startDrag(pointer());assert.equal(captures.has(7),true);
 f.ui.stopDrag(pointer({pointerId:8}));assert.equal(captures.has(7),true);
 f.props.disabled=true;await nextTick();assert.equal(captures.size,0);const count=emitted(f).length;f.ui.selectPoint(pointer({clientX:10,clientY:120}));assert.equal(emitted(f).length,count);
});
