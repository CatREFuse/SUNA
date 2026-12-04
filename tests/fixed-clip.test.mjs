import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';
async function fixture(t,reduced=false){const media={matches:reduced,addEventListener(){},removeEventListener(){}};return componentFixture(t,'components/FixedClip.vue',{open:true,width:360,height:720,axis:'x',collapsedSize:0},{globals:{setTimeout,clearTimeout,matchMedia:()=>media}})}
test('closing retains presented content until its own axis transition finishes; reversals keep it mounted',async t=>{
 const f=await fixture(t);f.ui.frame.value={};const node=f.ui.frame.value;f.props.open=false;await nextTick();assert.equal(f.ui.presented.value,true);assert.equal(f.ui.moving.value,true);
 f.ui.finish({target:{},propertyName:'width'});assert.equal(f.ui.presented.value,true);f.ui.finish({target:node,propertyName:'opacity'});assert.equal(f.ui.presented.value,true);
 f.props.open=true;await nextTick();assert.equal(f.ui.presented.value,true);f.props.open=false;await nextTick();f.ui.finish({target:node,propertyName:'width'});assert.equal(f.ui.presented.value,false);assert.equal(f.ui.moving.value,false);
});
test('direct width or height changes cancel interpolation and leave the current requested state settled',async t=>{
 const f=await fixture(t);f.props.width=420;await nextTick();assert.equal(f.ui.moving.value,false);assert.equal(f.ui.presented.value,true);
 f.props.open=false;await nextTick();assert.equal(f.ui.moving.value,true);f.props.height=680;await nextTick();assert.equal(f.ui.moving.value,false);assert.equal(f.ui.presented.value,false);
 f.props.open=true;await nextTick();assert.equal(f.ui.moving.value,true);f.props.width=380;await nextTick();assert.equal(f.ui.moving.value,false);assert.equal(f.ui.presented.value,true);
});
test('reduced motion closes immediately without keeping renderers mounted for a timeout',async t=>{const f=await fixture(t,true);f.props.open=false;await nextTick();assert.equal(f.ui.moving.value,false);assert.equal(f.ui.presented.value,false)});
