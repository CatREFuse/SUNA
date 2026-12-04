import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createWorkerClientRequest} from '../src/client/worker-request.mjs';
import {resolveRuntimeModelDependencies} from '../src/runtime/runtime-dependencies.mjs';

const messages=[{role:'user',content:'isolated temperature fixture'}];
async function fixture(t,{api='openai-completions',kind='api-key',temperature,reasoningEffort='',model={},modelDescriptor,dependencies,failOnce=false,legacy=false,getDshProviderConfig}={}){
 const dataDir=await mkdtemp(path.join(tmpdir(),'suna-temperature-worker-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 const calls=[],http=[];let dependencyLoads=0,shouldFail=failOnce;
 const configured={id:'fixture-model',...(kind==='dsh'?{upstreamProvider:'fixture-upstream',upstreamModel:'fixture-model'}:{}),...model},provider={id:'fixture',kind,api,apiKey:'fixture-only',baseURL:'https://fixture.invalid/v1',models:[configured]},selection={providerId:provider.id,modelId:configured.id,reasoningEffort,...(temperature===undefined?{}:{temperature})};
 let resolved={provider,selection,model:configured,revision:1};
 await writeFile(path.join(dataDir,'runtime-model.json'),JSON.stringify({...provider,provider:'fixture',model:configured.id,temperature}));
 const invoke=(model,context,options)=>{const payload=options.onPayload({model:model.id,config:{sentinel:true},keep:'unchanged'});calls.push({model,context,options,payload});return {result:async()=>{if(shouldFail){shouldFail=false;await options.fetch('https://fixture.invalid/fake-only');return {stopReason:'error',content:[]};}return {stopReason:'stop',content:[{type:'text',text:'fixture result'}]};}};};
 const client=createWorkerClientRequest({dataDir,registry:legacy?undefined:{resolve:async()=>structuredClone(resolved)},getDshProviderConfig:getDshProviderConfig??(kind==='dsh'?async()=>({...provider,provider:'fixture-upstream',model:'fixture-model'}):undefined),fetch:async(url,options)=>{http.push({url:String(url),body:options?.body?JSON.parse(options.body):undefined});return new Response('{"error":{"message":"isolated fixture rejection"}}',{status:failOnce?503:400,headers:{'content-type':'application/json'}});},getDependencies:async()=>{dependencyLoads++;return dependencies??{loadApi:async()=>({streamSimple:invoke})};}});
 if(modelDescriptor)provider.modelDescriptor=modelDescriptor;
 return {dataDir,calls,http,get dependencyLoads(){return dependencyLoads;},get resolved(){return resolved;},set resolved(value){resolved=value;},request:patch=>client.request({name:'diary',messages,responseFormat:{type:'text'},...patch})};
}
test('Worker sends selected temperature including zero through options and final structured payload without caller override',async t=>{
 for(const api of ['openai-completions','openai-responses','anthropic-messages','google-generative-ai'])for(const temperature of [0,api==='anthropic-messages'?1:2]){
  const f=await fixture(t,{api,temperature});assert.equal((await f.request({temperature:0.123})).result,'fixture result');assert.equal(f.calls.length,1);assert.equal(f.calls[0].options.temperature,temperature);assert.equal(f.calls[0].options.maxRetries,0);assert.equal(api==='google-generative-ai'?f.calls[0].payload.config.temperature:f.calls[0].payload.temperature,temperature);assert.equal(f.calls[0].payload.keep,'unchanged');
 }
});
test('unset temperature preserves adapter defaults without passing an explicit override',async t=>{
 const f=await fixture(t);await f.request();assert.equal(Object.hasOwn(f.calls[0].options,'temperature'),false);assert.equal(Object.hasOwn(f.calls[0].payload,'temperature'),false);
});
test('invalid and known unsupported temperatures fail before dependency loading or any model dispatch',async t=>{
 for(const temperature of [NaN,Infinity,-Infinity,-1,2.1,'0',false,[],{}]){const f=await fixture(t,{temperature});await assert.rejects(f.request(),{code:'WORKER_CLIENT_CONFIG',retryable:false});assert.equal(f.calls.length,0);assert.equal(f.dependencyLoads,0);}
 for(const options of [{kind:'openai-auth'},{kind:'dsh'},{api:'anthropic-messages',temperature:1.1},{api:'anthropic-messages',reasoningEffort:'high'},{model:{temperatureSupported:false}},{model:{compat:{supportsTemperature:false}}},{api:'anthropic-messages',model:{compat:{supportsMidConvoEffort:true}}}]){
  const f=await fixture(t,{temperature:0,...options});await assert.rejects(f.request(),{code:'WORKER_CLIENT_TEMPERATURE_UNSUPPORTED',retryable:false,modelCallAttempted:false});assert.equal(f.calls.length,0);assert.equal(f.dependencyLoads,0);
 }
});
test('actual SDK descriptor is rechecked so a configured route cannot claim a swallowed temperature is effective',async t=>{
 const f=await fixture(t,{temperature:0,modelDescriptor:{compat:{supportsTemperature:false}}});await assert.rejects(f.request(),{code:'WORKER_CLIENT_TEMPERATURE_UNSUPPORTED',retryable:false,modelCallAttempted:false});assert.equal(f.calls.length,0);
});
test('changing only temperature invalidates an existing retry pin even if registry revision stays unchanged',async t=>{
 const f=await fixture(t,{temperature:0,failOnce:true}),retryContext={};await assert.rejects(f.request({retryContext}),{code:'WORKER_CLIENT_FAILED',retryable:true});assert.equal(f.calls.length,1);
 f.resolved={...f.resolved,selection:{...f.resolved.selection,temperature:1}};await assert.rejects(f.request({retryContext}),{code:'WORKER_CLIENT_SELECTION_CHANGED',retryable:false,modelCallAttempted:false});assert.equal(f.calls.length,1);
});
test('legacy configuration temperature is validated and passed without requiring registry migration',async t=>{
 const f=await fixture(t,{temperature:0,legacy:true});await f.request();assert.equal(f.calls[0].options.temperature,0);
});
test('actual bundled supported transport adapters serialize explicit zero in one isolated request each',async t=>{
 const dependencies=await resolveRuntimeModelDependencies(process.env.SUNA_TEST_RUNTIME_DIR||'runtime/dsh');
 for(const api of ['openai-completions','openai-responses','anthropic-messages']){
  const f=await fixture(t,{api,temperature:0,dependencies});await assert.rejects(f.request({timeoutMs:3000}),{code:'WORKER_CLIENT_FAILED'});assert.equal(f.http.length,1,api);const body=f.http[0].body;assert.equal(api==='google-generative-ai'?body.generationConfig.temperature:body.temperature,0,api);
 }
});

test('bundled Google adapter limitation is reported as failure and never claimed as a successful wire temperature',async t=>{
 const dependencies=await resolveRuntimeModelDependencies(process.env.SUNA_TEST_RUNTIME_DIR||'runtime/dsh'),f=await fixture(t,{api:'google-generative-ai',temperature:0,dependencies});
 await assert.rejects(f.request({timeoutMs:3000}),{code:'WORKER_CLIENT_FAILED',retryable:false});assert.equal(f.http.length,0);
});

test('actual Anthropic off plus temperature disables thinking, while explicit low is rejected before dispatch',async t=>{
 const dependencies=await resolveRuntimeModelDependencies(process.env.SUNA_TEST_RUNTIME_DIR||'runtime/dsh');
 const off=await fixture(t,{api:'anthropic-messages',temperature:0,reasoningEffort:'off',dependencies});
 await assert.rejects(off.request({timeoutMs:3000}),{code:'WORKER_CLIENT_FAILED'});assert.equal(off.http.length,1);assert.equal(off.http[0].body.temperature,0);assert.deepEqual(off.http[0].body.thinking,{type:'disabled'});
 const low=await fixture(t,{api:'anthropic-messages',temperature:0,reasoningEffort:'low',dependencies});
 await assert.rejects(low.request({timeoutMs:3000}),{code:'WORKER_CLIENT_TEMPERATURE_UNSUPPORTED',modelCallAttempted:false,retryable:false});assert.equal(low.http.length,0);assert.equal(low.dependencyLoads,0);
});
