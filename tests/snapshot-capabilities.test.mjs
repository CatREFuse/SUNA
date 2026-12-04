import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeSnapshotCapabilities} from '../src/ui/snapshot-capabilities.mjs';
import {createAppRefreshController} from '../src/ui/app-refresh.mjs';
test('actual top-level composer JSON flags reach the existing nested UI capability gates',()=>{
 const raw=JSON.parse('{"characters":[],"conversations":[],"messages":[],"settings":{"developerMode":false},"capabilities":{"tools":[],"workers":"client","messageReferencesV1":true},"composerAttachmentsV1":true,"composerScreenCaptureV1":true}');
 const result=normalizeSnapshotCapabilities(raw);
 assert.equal(result.capabilities.composerAttachmentsV1,true);assert.equal(result.capabilities.composerScreenCaptureV1,true);assert.equal(result.capabilities.messageReferencesV1,true);
 assert.equal(raw.capabilities.composerAttachmentsV1,undefined);assert.equal(result.settings,raw.settings);assert.equal(result.messages,raw.messages);
});
test('present nested values own precedence, including explicit false and undefined',()=>{
 for(const value of [false,undefined,null,'true',1]){
  const result=normalizeSnapshotCapabilities({capabilities:{composerAttachmentsV1:value,composerScreenCaptureV1:value},composerAttachmentsV1:true,composerScreenCaptureV1:true});
  assert.equal(result.capabilities.composerAttachmentsV1,false);assert.equal(result.capabilities.composerScreenCaptureV1,false);
 }
 assert.equal(normalizeSnapshotCapabilities({capabilities:{composerAttachmentsV1:true},composerAttachmentsV1:false}).capabilities.composerAttachmentsV1,true);
});
test('missing and non-boolean top-level values never enable capabilities or infer other flags',()=>{
 for(const value of [false,undefined,null,'true','false',1,{},[]]){
  const result=normalizeSnapshotCapabilities({composerAttachmentsV1:value});assert.equal(result.capabilities.composerAttachmentsV1,false);assert.equal(result.capabilities.composerScreenCaptureV1,undefined);
 }
 const absent={capabilities:{tools:[],workers:'client'},messageReferencesV1:true};assert.equal(normalizeSnapshotCapabilities(absent),absent);assert.equal(absent.capabilities.messageReferencesV1,undefined);
});
test('normalization preserves immutable input and does not mutate unrelated capability fields',()=>{
 const capabilities=Object.freeze({composerAttachmentsV1:false,tools:Object.freeze(['screen_capture'])}),raw=Object.freeze({capabilities,composerAttachmentsV1:true,composerScreenCaptureV1:true});
 const result=normalizeSnapshotCapabilities(raw);assert.equal(result.capabilities.composerAttachmentsV1,false);assert.equal(result.capabilities.composerScreenCaptureV1,true);assert.equal(result.capabilities.tools,capabilities.tools);assert.equal(raw.capabilities,capabilities);
 assert.equal(normalizeSnapshotCapabilities(result),result);
});
test('the shared read-only refresh commits normalized snapshots and leaves runtime payload unchanged',async()=>{
 const raw={composerAttachmentsV1:true,composerScreenCaptureV1:true,capabilities:{tools:[]}},runtime={status:'running'},snapshots=[],runtimes=[],calls=[];
 const controller=createAppRefreshController({request:async(path,body,method)=>{calls.push({path,body,method});return path==='/snapshot'?raw:path==='/runtime/status'?runtime:{};},onSnapshot:value=>snapshots.push(value),onRuntime:value=>runtimes.push(value),onError:error=>{throw error;}});
 try{assert.equal(await controller.refresh(),true);assert.equal(snapshots[0].capabilities.composerAttachmentsV1,true);assert.equal(snapshots[0].capabilities.composerScreenCaptureV1,true);assert.equal(runtimes[0],runtime);assert.ok(calls.every(call=>call.method==='GET'&&call.body===undefined));}finally{controller.close();}
});
