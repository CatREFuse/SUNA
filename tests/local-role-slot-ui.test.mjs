import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture,settle} from './vue-setup-fixture.mjs';
const prompt={id:'runtime:a2a',key:'runtime:a2a',scope:'runtime',name:'a2a',label:'A2A 提示词',content:'published',draft:'global draft',metadata:{enabled:true},draftMetadata:{enabled:false},version:4,revision:2};
const state=()=>({prompts:[structuredClone(prompt)],characters:[{id:'a',name:'甲'},{id:'b',name:'乙'}],conversations:[],settings:{}});
const fixture=(t,props={},options={})=>componentFixture(t,'views/PromptsView.vue',{active:true,state:state(),globalOnly:true,...props},options);
test('A2A global draft and publication preserve enable toggle and explicit CAS without role leakage',async t=>{
 const f=await fixture(t);f.ui.text.value='edited';f.ui.metadata.value.enabled=true;
 const saving=f.ui.save();assert.deepEqual(f.calls[0].body,{scope:'runtime',name:'a2a',content:'edited',label:'A2A 提示词',metadata:{enabled:true},expectedVersion:4});
 await settle(f.calls[0],{...prompt,version:5,draft:'edited'});assert.equal(f.calls[1].body.expectedRevision,2);assert.equal(f.calls[1].body.expectedVersion,5);assert.equal(f.calls[1].body.characterId,undefined);
 await settle(f.calls[1],{...prompt,version:6,revision:3});assert.equal(await saving,true);assert.equal(f.ui.dirty.value,false);
});
test('A2A role inherits published content and toggle; creating override writes only selected role',async t=>{
 const f=await fixture(t,{globalOnly:false,characterOnly:true,promptTarget:{characterId:'b',scope:'runtime',name:'a2a'}});
 assert.equal(f.ui.inherited.value,true);assert.equal(f.ui.text.value,'published');assert.equal(f.ui.metadata.value.enabled,true);
 assert.equal(await f.ui.save(false),false);assert.equal(f.calls.length,0);
 const saving=f.ui.createInheritedOverride();assert.equal(f.calls[0].body.characterId,'b');assert.equal(f.calls[0].body.content,'published');assert.equal(f.calls[0].body.expectedRevision,0);
 await settle(f.calls[0],{...prompt,key:'runtime:a2a:b',id:'runtime:a2a:b',characterId:'b',draft:'published',version:1,revision:1});await saving;
 assert.equal(f.ui.inherited.value,false);f.ui.metadata.value.enabled=false;const draft=f.ui.save(false);assert.equal(f.calls[1].body.characterId,'b');assert.equal(f.calls[1].body.expectedVersion,1);assert.equal(f.calls[1].body.metadata.enabled,false);await settle(f.calls[1],{version:2});assert.equal(await draft,true);
});
for(const mode of ['inactive','hidden','unmount'])test('A2A late draft after '+mode+' cannot publish, replace editor or emit success',async t=>{
 const cleanups=[],doc={hidden:false,addEventListener:(name,fn)=>doc[name]=fn,removeEventListener:(name)=>delete doc[name]};
 const f=await fixture({after:fn=>cleanups.push(fn)},{},{globals:{document:doc}});t.after(()=>cleanups.forEach(fn=>fn()));
 f.ui.text.value='submitted';const pending=f.ui.save();
 if(mode==='inactive'){f.props.active=false;await nextTick()}else if(mode==='hidden'){doc.hidden=true;doc.visibilitychange()}else cleanups.forEach(fn=>fn());
 await settle(f.calls[0],{...prompt,version:5});assert.equal(await pending,false);assert.equal(f.calls.length,1);assert.equal(f.ui.baseline.value,'global draft');assert.equal(f.events.some(e=>e[0]==='notice'),false);
});
test('late A2A override receipt after hidden does not promote inherited view',async t=>{
 const doc={hidden:false,addEventListener:(n,f)=>doc[n]=f,removeEventListener:n=>delete doc[n]};const f=await fixture(t,{globalOnly:false,characterOnly:true,promptTarget:{characterId:'a',scope:'runtime',name:'a2a'}},{globals:{document:doc}});
 const pending=f.ui.createInheritedOverride();doc.hidden=true;doc.visibilitychange();await settle(f.calls[0],{...prompt,key:'a',characterId:'a',version:1});await pending;assert.equal(f.ui.selected.value,'runtime:a2a');assert.equal(f.ui.inherited.value,true);assert.equal(f.events.length,0);
});
test('A2A publication already in flight may persist but its hidden receipt cannot declare local success',async t=>{const doc={hidden:false,addEventListener:(n,f)=>doc[n]=f,removeEventListener:n=>delete doc[n]};const f=await fixture(t,{},{globals:{document:doc}});f.ui.text.value='submitted';const pending=f.ui.save();await settle(f.calls[0],{...prompt,version:5});assert.equal(f.calls.length,2);doc.hidden=true;doc.visibilitychange();await settle(f.calls[1],{...prompt,version:6,revision:3});assert.equal(await pending,false);assert.equal(f.ui.baseline.value,'global draft');assert.equal(f.ui.baseRevision.value,2);assert.equal(f.events.length,0)});
