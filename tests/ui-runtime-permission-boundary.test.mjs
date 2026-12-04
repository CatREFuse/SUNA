import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {componentFixture,settle} from './vue-setup-fixture.mjs';

test('role permission page requests Client permissions and has no runtime preset editor',async t=>{
  const fixture=await componentFixture(t,'components/PermissionSettings.vue',{
    state:{settings:{},characters:[{id:'a',name:'角色'}],conversations:[]},characterId:'a',active:false,
  },{window:{sandbook:{setToolPermission:async()=>assert.fail()}}});
  const loading=fixture.ui.load();
  assert.equal(fixture.calls.length,2);
  await settle(fixture.calls[0],{version:1,tools:[],records:[],legacyScreenDenials:[]});
  await settle(fixture.calls[1],{connections:[]});
  assert.equal(await loading,true);
  assert.equal(await fixture.ui.confirmLeave(),true);
  const component=await readFile(new URL('../src/ui/components/PermissionSettings.vue',import.meta.url),'utf8');
  const preload=await readFile(new URL('../desktop/preload.cjs',import.meta.url),'utf8');
  assert.doesNotMatch(component,/RuntimePermissionSettings|permissions\/runtime/);
  assert.doesNotMatch(preload,/sandbook:set-runtime-permission/);
  assert.match(preload,/sandbook:set-tool-permission/);
  assert.match(preload,/openRuntimeGui/);
});
