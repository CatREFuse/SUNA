import test from 'node:test';
import assert from 'node:assert/strict';
import {componentFixture,settle} from './vue-setup-fixture.mjs';

async function fixture(t){
 const native=[];const deferred=name=>()=>new Promise((resolve,reject)=>native.push({name,resolve,reject}));
 const f=await componentFixture(t,'views/SettingsView.vue',{state:{settings:{},characters:[],conversations:[]},runtime:{ok:true,status:'connected',mode:'bundled',version:'fixture'},active:false},{window:{sandbook:{chooseRuntimeConnection:deferred('connection'),installRuntimePlugin:deferred('install'),openRuntimeGui:deferred('gui')}}});return {...f,native};
}

test('Core Tools save lock prevents all runtime native and API mutations until it is released',async t=>{
 const {ui,calls,native}=await fixture(t);ui.runtimeToolsBusy.value=true;
 for(const name of ['start','stop','update','external','bundled','install-plugin','gui'])await ui.action(name,{});
 await ui.checkUpdate();await ui.chooseExternal();await ui.installExternal();await ui.gui();assert.equal(calls.length,0);assert.equal(native.length,0);assert.equal(ui.busy.value,'');
 ui.runtimeToolsBusy.value=false;const stopping=ui.action('stop');assert.equal(calls.length,1);assert.equal(calls[0].url,'/runtime/stop');assert.equal(ui.busy.value,'stop');await settle(calls[0],{ok:true});await stopping;assert.equal(ui.busy.value,'');
});

for(const [method,busyName,nativeName] of [['chooseExternal','external','connection'],['installExternal','install-plugin','install'],['gui','gui','gui']]){
 test(`${method} keeps runtime busy while native dialog is pending and releases on cancellation`,async t=>{
  const {ui,calls,native,events}=await fixture(t);const pending=ui[method]();assert.equal(ui.busy.value,busyName);assert.equal(native.length,1);assert.equal(native[0].name,nativeName);assert.equal(calls.length,0);
  await ui.chooseExternal();await ui.installExternal();await ui.gui();assert.equal(native.length,1,'pending native operation blocks other native runtime dialogs');
  native[0].resolve(undefined);await pending;assert.equal(ui.busy.value,'');assert.equal(events.filter(event=>event[0]==='error'||event[0]==='notice'||event[0]==='refresh').length,0);
  const reopened=ui[method]();assert.equal(native.length,2);native[1].resolve(undefined);await reopened;assert.equal(ui.busy.value,'');
 });
 test(`${method} rejection releases runtime lock and reports the native failure`,async t=>{
  const {ui,calls,native,events}=await fixture(t);const pending=ui[method]();assert.equal(ui.busy.value,busyName);native[0].reject(new Error('fixture native failure'));await pending;assert.equal(ui.busy.value,'');assert.equal(calls.length,0);assert.equal(events.filter(event=>event[0]==='error').length,1);assert.match(String(events.find(event=>event[0]==='error')[1]),/fixture native failure/);
  const retry=ui[method]();assert.equal(native.length,2);native[1].resolve(undefined);await retry;assert.equal(ui.busy.value,'');
 });
}

test('successful native connection and install retain their existing notices and finish with the interlock released',async t=>{
 const {ui,native,events}=await fixture(t);const connecting=ui.chooseExternal();native[0].resolve({connected:true});await connecting;assert.equal(ui.busy.value,'');assert.equal(events.filter(event=>event[0]==='refresh').length,1);assert.ok(events.some(event=>event[0]==='notice'&&event[1]==='已连接外部 DSH'));
 const installing=ui.installExternal();native[1].resolve({installed:true});await installing;assert.equal(ui.busy.value,'');assert.ok(events.some(event=>event[0]==='notice'&&event[1]==='桥接插件已安装'));
});
