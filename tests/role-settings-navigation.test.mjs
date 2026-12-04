import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {roleSettingsDestination,legacyRoleSettingsDestination,roleSettingsUrl} from '../desktop/role-settings-target.mjs';
test('role navigation accepts only explicit narrow ownership and legacy screenshots map without a write',()=>{
 assert.deepEqual(legacyRoleSettingsDestination({tab:'screen',characterId:'a'}),{characterId:'a',tab:'permissions',tool:'screenshot'});
 for(const value of [{tab:'permissions'},{characterId:'',tab:'permissions'},{characterId:'a',tab:'permissions',nativeToken:'x'},{characterId:'a',tab:'other'},{characterId:'a',tab:'permissions',accountId:''}])assert.throws(()=>roleSettingsDestination(value));
 let accessed=false;assert.throws(()=>roleSettingsDestination({tab:'permissions',get characterId(){accessed=true;return 'a'}}));assert.equal(accessed,false);
 assert.throws(()=>roleSettingsDestination({characterId:'a',tab:'permissions',[Symbol('hidden')]:true}));
 for(const invalid of [Object.create({characterId:'a',tab:'permissions'}),Object.assign(Object.create({custom:true}),{characterId:'a',tab:'permissions'}),Object.assign(Object.create(null),{tab:'permissions'})])assert.throws(()=>roleSettingsDestination(invalid));
 assert.equal(roleSettingsDestination(Object.assign(Object.create(null),{characterId:'a',tab:'permissions'})).characterId,'a');
 assert.equal(legacyRoleSettingsDestination({tab:'screen',characterId:'a',permissionTool:'bash'}).tool,'screenshot');
 const url=new URL(roleSettingsUrl('http://127.0.0.1:4260/?window=settings',{characterId:'a',tab:'permissions',tool:'screenshot',accountId:'acc',conversationId:'conv',requestId:2}));
 assert.equal(url.searchParams.has('window'),false);assert.equal(url.searchParams.get('roleSettings'),'permissions');assert.equal(url.searchParams.get('permissionConversationId'),'conv');
});
test('preload exposes only role target payload and removes its listener',async()=>{
 const code=await readFile(new URL('../desktop/preload.cjs',import.meta.url),'utf8');let bridge;const handlers=new Map(),calls=[];
 vm.runInNewContext(code,{process:{platform:'darwin'},require:()=>({contextBridge:{exposeInMainWorld:(_,value)=>{bridge=value}},ipcRenderer:{invoke:(...args)=>{calls.push(args);return Promise.resolve()},on:(name,fn)=>handlers.set(name,fn),removeListener:(name,fn)=>{if(handlers.get(name)===fn)handlers.delete(name)}}})});
 const target={tab:'permissions',characterId:'a'};await bridge.openRoleSettings(target);assert.deepEqual(calls[0],['sandbook:open-role-settings',target]);let received;
 assert.deepEqual([...handlers.keys()],['sandbook:settings-target','sandbook:management-target','sandbook:conversation-target','sandbook:window-visibility']);
 const stop=bridge.onRoleSettingsTarget(value=>{received=value});handlers.get('sandbook:role-settings-target')({privateNativeEvent:true},target);assert.equal(received,target);stop();assert.deepEqual([...handlers.keys()],['sandbook:settings-target','sandbook:management-target','sandbook:conversation-target','sandbook:window-visibility']);assert.equal(bridge.nativeToken,undefined);
});
test('preload permanently captures settings requests until subscribed and drains each pending target only once',async()=>{
 const code=await readFile(new URL('../desktop/preload.cjs',import.meta.url),'utf8');let bridge;const handlers=new Map(),calls=[];
 vm.runInNewContext(code,{process:{platform:'darwin'},require:()=>({contextBridge:{exposeInMainWorld:(_,value)=>{bridge=value}},ipcRenderer:{invoke:(...args)=>{calls.push(args);return Promise.resolve()},on:(name,fn)=>handlers.set(name,fn),removeListener:(name,fn)=>{if(handlers.get(name)===fn)handlers.delete(name)}}})});
 const dispatch=handlers.get('sandbook:settings-target'),appearance={tab:'appearance'},runtime={tab:'runtime'},received=[];
 assert.equal(typeof dispatch,'function');dispatch({nativeSecret:'not exposed'},appearance);dispatch({nativeSecret:'not exposed'},runtime);
 const stop=bridge.onSettingsTarget(target=>received.push(target));assert.deepEqual(received,[appearance,runtime]);assert.equal(calls.length,0,'subscription uses no renderer-ready handshake or privileged RPC');
 const empty={};dispatch({nativeSecret:'not exposed'},empty);assert.deepEqual(received,[appearance,runtime,empty]);stop();
 assert.equal(handlers.get('sandbook:settings-target'),dispatch,'removing a Vue subscriber keeps the early IPC dispatcher installed');
 const afterStop={tab:'background'};dispatch({},afterStop);const resumed=[];const stopAgain=bridge.onSettingsTarget(target=>resumed.push(target));assert.deepEqual(resumed,[afterStop]);stopAgain();
 const fresh=[];const stopFresh=bridge.onSettingsTarget(target=>fresh.push(target));assert.deepEqual(fresh,[],'consumed targets must not reopen an old settings draft after resubscription');stopFresh();
 assert.throws(()=>bridge.onSettingsTarget(null),/Expected callback/);assert.deepEqual([...handlers.keys()],['sandbook:settings-target','sandbook:management-target','sandbook:conversation-target','sandbook:window-visibility']);
});
