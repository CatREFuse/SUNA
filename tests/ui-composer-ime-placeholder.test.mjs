import test from 'node:test';
import assert from 'node:assert/strict';
import {host,tick} from './composer-render-host.mjs';
const hints=f=>f.nodes(n=>n.props?.class==='composer-placeholder');
const field=f=>f.nodes(n=>n.tag==='textarea')[0];
test('composition start synchronously hides the old hint before the canonical text updates',async t=>{
 const f=await host(t),input=field(f),hint=hints(f)[0];assert.ok(hint);input.props.onCompositionstart();assert.equal(hint.style.visibility,'hidden');assert.equal(f.props.text,'');await tick();assert.equal(hints(f).length,0);
 input.value="zen'me'yang";input.props.onInput();await tick();assert.equal(f.props.text,'','Vue may keep the canonical model empty throughout composition');assert.equal(hints(f).length,0);
 let prevented=0;input.props.onKeydown({key:'Enter',keyCode:13,isComposing:false,preventDefault(){prevented++}});assert.equal(prevented,0,'candidate selection never submits the composer');
 input.value='怎么样';input.props.onCompositionend();await tick();assert.equal(hints(f).length,0,'committed DOM buffer protects the hint even before v-model catches up');f.props.text='怎么样';await tick();assert.equal(hints(f).length,0);
 f.props.text='';input.value='';input.props.onInput();await tick();assert.equal(hints(f).length,1);
});
test('cancelled empty composition restores the hint and a late start immediately hides it again',async t=>{
 const f=await host(t),input=field(f);input.props.onCompositionstart();input.value='pin';input.props.onInput();await tick();input.value='';input.props.onCompositionend();await tick();assert.equal(hints(f).length,1);const returned=hints(f)[0];input.props.onCompositionstart();assert.equal(returned.style.visibility,'hidden');await tick();assert.equal(hints(f).length,0);
});
test('start and empty cancellation in the same frame do not leave a retained hint hidden',async t=>{
 const f=await host(t),input=field(f);input.props.onCompositionstart();input.value='';input.props.onCompositionend();await tick();assert.equal(hints(f).length,1);assert.notEqual(hints(f)[0].style.visibility,'hidden');
});
