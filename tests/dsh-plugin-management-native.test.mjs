import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {createDshPluginManagementHandler,DSH_MANAGEMENT_ROUTE} from '../desktop/dsh-plugin-management.mjs';
const input={method:'dsh.plugin-enabled',params:{targetId:'fixture-target',generation:'fixture-generation',expectedRevision:'fixture-revision',requestId:'fixture-request-0001',entryId:'include:fixture',enabled:false}};

test('untrusted frames cannot inspect payloads or reach the native management API',async()=>{
 let calls=0,reads=0;
 const handler=createDshPluginManagementHandler({applicationFrame(){throw new Error('private window')},api(){calls++}});
 const payload={get method(){reads++;throw new Error('getter executed')}};
 const reply=await handler({},payload);assert.equal(reply.ok,false);assert.equal(reply.error.code,'DSH_PLUGIN_NATIVE_REQUIRED');assert.equal(reads,0);assert.equal(calls,0);assert(!JSON.stringify(reply).includes('private window'));
});
test('native management always uses one fixed route and a detached strictly whitelisted payload',async()=>{
 const calls=[];const handler=createDshPluginManagementHandler({applicationFrame(){},async api(...args){calls.push(args);return{state:'pending'}}});
 const reply=await handler({},input);assert.deepEqual(reply,{ok:true,result:{state:'pending'}});assert.equal(calls[0][0],DSH_MANAGEMENT_ROUTE);assert.deepEqual(calls[0][1],input);assert.notEqual(calls[0][1],input);
 for(const bad of[{...input,url:'https://untrusted.invalid'},{method:'start',params:{}},{...input,params:{...input.params,headers:{'x-sandbook-native':'forged'}}}])assert.equal((await handler({},bad)).ok,false);
 assert.equal(calls.length,1);
});
test('late responses after navigation are rejected and SDK errors use only fixed code/text',async()=>{
 let trusted=true;
 const handler=createDshPluginManagementHandler({applicationFrame(){if(!trusted)throw new Error('navigated')},async api(){trusted=false;return{state:'pending'}}});
 assert.equal((await handler({},input)).error.code,'DSH_PLUGIN_NATIVE_REQUIRED');
 const errors=createDshPluginManagementHandler({applicationFrame(){},async api(){throw Object.assign(new Error('Bearer private-token /private/profile'),{code:'DSH_PLUGIN_CONFLICT'})}});
 const result=await errors({},input);assert.equal(result.error.code,'DSH_PLUGIN_CONFLICT');assert(!JSON.stringify(result).includes('private-token'));assert(!JSON.stringify(result).includes('/private/profile'));
});
test('actual preload exposes only the dedicated IPC and preserves its safe error code without HTTP fallback',async()=>{
 let exposed;const invokes=[];
 const ipc={on(){},removeListener(){},invoke:async(...args)=>{invokes.push(args);return{ok:false,error:{code:'DSH_PLUGIN_CONFLICT',message:'配置已更新，请刷新后提交'}}}};
 const source=await readFile(new URL('../desktop/preload.cjs',import.meta.url),'utf8');
 vm.runInNewContext(source,{require:name=>{assert.equal(name,'electron');return{contextBridge:{exposeInMainWorld(name,value){if(name==='sandbook')exposed=value}},ipcRenderer:ipc}},process:{platform:'darwin'},Buffer,console});
 await assert.rejects(exposed.manageDshPlugins(input),error=>{assert.equal(Object.prototype.toString.call(error),'[object Object]');assert.deepEqual(JSON.parse(JSON.stringify(error)),{message:'配置已更新，请刷新后提交',code:'DSH_PLUGIN_CONFLICT'});return true});
 assert.equal(invokes.length,1);assert.equal(invokes[0][0],'sandbook:manage-dsh-plugins');assert.equal(invokes[0][1],input);
});
