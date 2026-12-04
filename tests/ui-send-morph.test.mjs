import test from 'node:test';
import assert from 'node:assert/strict';
import {host,tick} from './composer-render-host.mjs';
test('real composer keeps visual height owned by morph while new draft measures independently',async t=>{
 const f=await host(t);f.props.text='first\nsecond';f.setFieldHeight(40);await tick();await f.exposed.value.measure();
 const motion=f.exposed.value.startMorph();motion.setHeight(91.5);await tick();assert.equal(f.shell.style.height,'91.5px');
 f.props.text='';f.setFieldHeight(20);await tick();await f.exposed.value.measure();assert.equal(motion.naturalHeight(),44);assert.equal(f.shell.style.height,'91.5px');
 assert.equal(f.nodes(n=>n.props?.class==='composer-placeholder').length,0,'a new hint is not spawned by clearing during sending');
 f.props.text='next\ndraft';f.setFieldHeight(40);await tick();await f.exposed.value.measure();assert.equal(f.shell.style.height,'91.5px');assert.ok(motion.naturalHeight()>44);
 motion.finish();motion.finish();await tick();assert.equal(f.shell.style.height,motion.naturalHeight()+'px');assert.equal(f.props.text,'next\ndraft');assert.equal(f.nodes(n=>n.props?.class==='composer-placeholder').length,0);
});
test('placeholder returns only after morph finishes with an empty draft',async t=>{
 const f=await host(t),motion=f.exposed.value.startMorph();await tick();assert.equal(f.nodes(n=>n.props?.class==='composer-placeholder').length,0);motion.finish();await tick();assert.equal(f.nodes(n=>n.props?.class==='composer-placeholder').length,1);
});
