import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createWorkerClientRequest} from '../src/client/worker-request.mjs';
import {createProviderRegistry} from '../src/models/provider-registry.mjs';
import {resolveRuntimeModelDependencies} from '../src/runtime/runtime-dependencies.mjs';

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const messages=[{role:'user',content:'PRIVATE_PROMPT_MARKER'}];
async function fixture(t,{status=503,headers={},network,stopReason='error',text='done',api='openai-completions',legacy=false,oauth=false,resolveModel,streamFactory,getDshProviderConfig,dependencies}={}){
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-worker-group-retry-')),calls=[],http=[],diagnostics=[],telemetry=[];
  const model={id:'fixture-model'},provider={id:'fixture',kind:oauth?'openai-auth':getDshProviderConfig?'dsh':'api-key',api,apiKey:'PRIVATE_KEY_MARKER',baseURL:'https://fixture.invalid/PRIVATE_URL_MARKER',models:[{...model,...(getDshProviderConfig?{upstreamProvider:'fixture-upstream',upstreamModel:'fixture-model'}:{})}]};
  let resolved={provider,selection:{modelId:model.id,reasoningEffort:''},model,revision:1};
  let responseStatus=status,responseHeaders=headers,responseNetwork=network,responseStop=stopReason,responseText=text;
  await writeFile(path.join(dataDir,'runtime-model.json'),JSON.stringify({...provider,provider:'fixture',model:model.id}));
  await mkdir(path.join(dataDir,'client-auth'));await writeFile(path.join(dataDir,'client-auth/client-openai.json'),JSON.stringify({kind:'grant',payload:{type:'oauth',access:'PRIVATE_AUTH_MARKER',expires:0}}));
  const fetchImpl=async(...args)=>{http.push(args);if(responseNetwork)throw responseNetwork;return new Response(JSON.stringify({error:{type:'fixture_error',message:'PRIVATE_RESPONSE_BODY_MARKER'}}),{status:responseStatus,headers:{'content-type':'application/json',...responseHeaders}});};
  const invoke=(model,context,options)=>{
    calls.push({model,context,options});
    if(streamFactory)return streamFactory(model,context,options);
    return {result:async()=>{
      try{await options.fetch('https://fixture.invalid/PRIVATE_REQUEST_URL_MARKER',{headers:{authorization:'PRIVATE_HEADER_MARKER'}});}catch{/* Simulate an SDK that returns its network error as a stopReason. */return {stopReason:'error',content:[],errorMessage:'PRIVATE_SDK_ERROR_MARKER'};}
      return {stopReason:responseStop,content:[{type:'text',text:responseText}],errorMessage:'PRIVATE_SDK_ERROR_MARKER'};
    }};
  };
  const registry=legacy?undefined:{resolve:resolveModel??(async()=>structuredClone(resolved))};
  const dep={loadApi:async()=>({streamSimple:invoke}),openaiProvider:()=>({getModels:()=>[],auth:{oauth:{refresh:async()=>({type:'oauth',access:'PRIVATE_ROTATED_AUTH_MARKER',expires:Date.now()+3600000}),toAuth:async credential=>({apiKey:credential.access})}},streamSimple:invoke})};
  const client=createWorkerClientRequest({dataDir,registry,getDshProviderConfig,getDependencies:async()=>dependencies??dep,fetch:fetchImpl});
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  return {dataDir,calls,http,diagnostics,telemetry,get resolved(){return resolved;},set resolved(value){resolved=value;},setResponse({status=responseStatus,headers=responseHeaders,network=responseNetwork,stopReason=responseStop,text=responseText}={}){responseStatus=status;responseHeaders=headers;responseNetwork=network;responseStop=stopReason;responseText=text;},request:patch=>client.request({name:'group_scheduler',messages,responseFormat:{type:'text'},onDiagnostic:record=>diagnostics.push(record),onTelemetry:record=>telemetry.push(record),...patch})};
}
async function rejection(task){try{await task;assert.fail('expected request rejection');}catch(error){if(error.code==='ERR_ASSERTION')throw error;return error;}}
function safeError(error){
  const value={code:error.code,retryable:error.retryable,httpStatus:error.httpStatus,retryAfterMs:error.retryAfterMs};
  const serialized=JSON.stringify(value);assert(!serialized.includes('PRIVATE_'));return value;
}

for(const status of [408,429,500,502,503])test(`HTTP ${status} returned as an SDK error result is retryable without an internal retry`,async t=>{
  const f=await fixture(t,{status}),error=await rejection(f.request({telemetryContext:{attemptId:'fixture-error-attempt'}}));
  assert.deepEqual(safeError(error),{code:'WORKER_CLIENT_FAILED',retryable:true,httpStatus:status,retryAfterMs:undefined});assert.equal(f.calls.length,1);assert.equal(f.http.length,1);assert.equal(f.calls[0].options.maxRetries,0);assert.equal(f.telemetry.length,1);assert.equal(f.telemetry[0].status,'failed');assert.equal(error.telemetry.attemptId,'fixture-error-attempt');assert.equal(f.telemetry[0].attemptId,'fixture-error-attempt');assert.equal(Object.hasOwn(f.calls[0].options,'attemptId'),false);
});

for(const status of [400,401,403,404])test(`HTTP ${status} never becomes a retryable generic failure`,async t=>{
  const f=await fixture(t,{status}),error=await rejection(f.request());assert.equal(error.retryable,false);assert.equal(error.httpStatus,status);assert.equal(f.calls.length,1);safeError(error);
});

test('the actual bundled SDK preserves measured 401, 429 and 500 classification through its error-result path',async t=>{
  const dependencies=await resolveRuntimeModelDependencies(process.env.SUNA_TEST_RUNTIME_DIR||'runtime/dsh');
  for(const status of [401,429,500])await t.test(String(status),async t=>{
    const f=await fixture(t,{status,dependencies,headers:{'retry-after':'1'}}),error=await rejection(f.request({timeoutMs:2000}));
    assert.equal(error.code,'WORKER_CLIENT_FAILED');assert.equal(error.httpStatus,status);assert.equal(error.retryable,status!==401);assert.equal(error.retryAfterMs,1000);assert.equal(f.http.length,1);assert.equal(f.telemetry.length,1);assert.equal(f.telemetry[0].status,'failed');safeError(error);
  });
});

test('only explicit temporary network evidence is retryable when SDK hides the original fetch error',async t=>{
  for(const [code,retryable] of [['ECONNRESET',true],['EAI_AGAIN',true],['ETIMEDOUT',true],['UND_ERR_CONNECT_TIMEOUT',true],['ERR_INVALID_URL',false],['ENOTFOUND',false],['PRIVATE_UNKNOWN_CODE',false]]){
    const f=await fixture(t,{network:new TypeError('PRIVATE_NETWORK_MESSAGE',{cause:{code}})}),error=await rejection(f.request());assert.equal(error.retryable,retryable,code);assert.equal(error.httpStatus,undefined);assert.equal(f.calls.length,1);if(retryable)assert.equal(f.diagnostics.at(-1).causeCode,code);safeError(error);
  }
});

test('Retry-After seconds, HTTP dates and caps are projected as bounded milliseconds without keeping headers',async t=>{
  for(const [header,min,max] of [['2',2000,2000],['0.25',250,250],['999',30000,30000],[new Date(Date.now()+10000).toUTCString(),8000,10000],[new Date(Date.now()+3600000).toUTCString(),30000,30000],[new Date(0).toUTCString(),0,0]]){
    const f=await fixture(t,{status:429,headers:{'retry-after':header,'x-private-header':'PRIVATE_HEADER_MARKER'}}),error=await rejection(f.request());assert.equal(error.retryable,true);assert(error.retryAfterMs>=min&&error.retryAfterMs<=max,header);assert.equal(error.httpStatus,429);safeError(error);
  }
  for(const header of ['-1','not-a-date','x'.repeat(129)]){const f=await fixture(t,{status:429,headers:{'retry-after':header}}),error=await rejection(f.request());assert.equal(error.retryAfterMs,undefined);}
});

test('unknown SDK errors, schema errors, invalid results, configuration failures and cancellation are not retryable',async t=>{
  const unknown=await fixture(t,{status:200}),unknownError=await rejection(unknown.request());assert.equal(unknownError.code,'WORKER_CLIENT_FAILED');assert.equal(unknownError.retryable,false);
  const invalid=await fixture(t,{status:200,stopReason:'stop',text:'not JSON'}),invalidError=await rejection(invalid.request({responseFormat:{type:'json_object'}}));assert.equal(invalidError.code,'WORKER_CLIENT_RESULT');assert.equal(invalidError.retryable,false);
  const format=await fixture(t),formatError=await rejection(format.request({responseFormat:{type:'json_schema',schema:{$ref:'#'}}}));assert.equal(formatError.code,'WORKER_CLIENT_FORMAT');assert.equal(formatError.retryable,false);assert.equal(format.calls.length,0);
  const config=await fixture(t,{resolveModel:async()=>{throw Object.assign(new Error('PRIVATE_CONFIG_MESSAGE'),{code:'MODEL_NOT_CONFIGURED'});}}),configError=await rejection(config.request());assert.equal(configError.retryable,false);assert.equal(config.calls.length,0);
  const cancelled=await fixture(t),controller=new AbortController();controller.abort();const cancelledError=await rejection(cancelled.request({signal:controller.signal}));assert.equal(cancelledError.code,'WORKER_CLIENT_CANCELLED');assert.equal(cancelledError.retryable,false);assert.equal(cancelled.calls.length,0);
});

test('a real deadline is retryable but the Worker still makes only one attempted model request',async t=>{
  const f=await fixture(t,{streamFactory:()=>({result:()=>new Promise(()=>{})})}),error=await rejection(f.request({timeoutMs:20}));assert.equal(error.code,'WORKER_CLIENT_TIMEOUT');assert.equal(error.retryable,true);assert.equal(f.calls.length,1);assert.equal(f.telemetry.length,1);assert.equal(f.telemetry[0].status,'timeout');
});

test('the same retry snapshot permits another explicit attempt, while registry revision changes stop before dispatch',async t=>{
  const f=await fixture(t),retryContext={selection:'CALLER_CANNOT_OVERRIDE'};
  assert.equal((await rejection(f.request({retryContext}))).retryable,true);assert.equal(f.calls.length,1);
  f.setResponse({status:200,stopReason:'stop'});const reply=await f.request({retryContext,telemetryContext:{attemptId:'fixture-retry-attempt'}});assert.equal(reply.result,'done');assert.equal(reply.telemetry.attemptId,'fixture-retry-attempt');assert.equal(f.telemetry.at(-1).attemptId,'fixture-retry-attempt');assert.equal(f.calls.length,2);
  f.resolved={...f.resolved,revision:2};const changed=await rejection(f.request({retryContext}));assert.equal(changed.code,'WORKER_CLIENT_SELECTION_CHANGED');assert.equal(changed.retryable,false);assert.equal(changed.modelCallAttempted,false);assert.equal(f.calls.length,2);assert.equal(f.http.length,2);assert.equal(f.telemetry.length,2);
  assert(f.calls.every(call=>!Object.hasOwn(call.options,'retryContext')&&!Object.hasOwn(call.context,'retryContext')));assert(!JSON.stringify(f.diagnostics).includes('CALLER_CANNOT_OVERRIDE'));
});

test('a changed resolved selection or configuration cannot evade the pin by keeping the same revision',async t=>{
  const f=await fixture(t),retryContext={};await rejection(f.request({retryContext}));
  f.resolved={...f.resolved,selection:{...f.resolved.selection,reasoningEffort:'high'}};
  const changed=await rejection(f.request({retryContext}));assert.equal(changed.code,'WORKER_CLIENT_SELECTION_CHANGED');assert.equal(changed.retryable,false);assert.equal(f.calls.length,1);
});

test('an aborted initial resolve cannot establish or overwrite the retry pin when it arrives late',async t=>{
  const gate=deferred();let attempts=0,current;
  const f=await fixture(t,{resolveModel:()=>++attempts===1?gate.promise:Promise.resolve(structuredClone(current))});current=f.resolved;
  const retryContext={},controller=new AbortController(),task=f.request({retryContext,signal:controller.signal});await Promise.resolve();controller.abort();assert.equal((await rejection(task)).retryable,false);
  current={...current,revision:2};f.setResponse({status:200,stopReason:'stop'});assert.equal((await f.request({retryContext})).result,'done');
  gate.resolve({...current,revision:1});await wait(5);assert.equal((await f.request({retryContext})).result,'done');assert.equal(f.calls.length,2);
});

test('an aborted configuration read cannot overwrite the configuration pinned by the next attempt',async t=>{
  const gate=deferred();let reads=0;const config={provider:'fixture-upstream',model:'fixture-model',apiKey:'PRIVATE_KEY_MARKER',baseURL:'https://fixture.invalid/v1',api:'openai-completions'};
  const f=await fixture(t,{getDshProviderConfig:()=>++reads===1?gate.promise:Promise.resolve({...config,apiKey:'PRIVATE_SECOND_KEY_MARKER'})}),retryContext={},controller=new AbortController();
  const task=f.request({retryContext,signal:controller.signal});while(!reads)await Promise.resolve();controller.abort();await rejection(task);
  f.setResponse({status:200,stopReason:'stop'});assert.equal((await f.request({retryContext})).result,'done');gate.resolve(config);await wait(5);
  assert.equal((await f.request({retryContext})).result,'done');assert.equal(f.calls.length,2);
});

test('normal OAuth token refresh does not change the model pin',async t=>{
  const f=await fixture(t,{oauth:true}),retryContext={};assert.equal((await rejection(f.request({retryContext}))).retryable,true);
  const refreshed=JSON.parse(await readFile(path.join(f.dataDir,'client-auth/client-openai.json'),'utf8'));assert.equal(refreshed.payload.access,'PRIVATE_ROTATED_AUTH_MARKER');
  f.setResponse({status:200,stopReason:'stop'});assert.equal((await f.request({retryContext})).result,'done');assert.equal(f.calls.length,2);assert(f.calls.every(call=>call.options.apiKey==='PRIVATE_ROTATED_AUTH_MARKER'));
});

test('legacy runtime configuration is pinned internally without allowing retry input to choose another model',async t=>{
  const f=await fixture(t,{legacy:true}),retryContext={};assert.equal((await rejection(f.request({retryContext}))).retryable,true);f.setResponse({status:200,stopReason:'stop'});assert.equal((await f.request({retryContext})).result,'done');
  const filename=path.join(f.dataDir,'runtime-model.json'),stored=JSON.parse(await readFile(filename,'utf8'));await writeFile(filename,JSON.stringify({...stored,model:'another-model'}));
  const changed=await rejection(f.request({retryContext}));assert.equal(changed.code,'WORKER_CLIENT_SELECTION_CHANGED');assert.equal(changed.retryable,false);assert.equal(f.calls.length,2);
});

test('registry resolve exposes only an internal revision while public state keeps its existing schema',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'suna-worker-registry-revision-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const registry=createProviderRegistry({dataDir:root});await registry.publicState();await registry.saveProvider({id:'fixture',kind:'api-key',name:'Fixture',api:'openai-completions',baseURL:'https://fixture.invalid/v1',apiKey:'PRIVATE_KEY_MARKER',models:[{id:'fixture-model'}]});
  await registry.saveAssignments({worker:{providerId:'fixture',modelId:'fixture-model',reasoningEffort:''}});const first=await registry.resolve('groupScheduler');assert.equal(first.revision,(await registry.publicState()).version);assert.equal(Object.hasOwn(await registry.publicState(),'revision'),false);
  await registry.saveAssignments({groupScheduler:{providerId:'fixture',modelId:'fixture-model',reasoningEffort:''}});assert((await registry.resolve('groupScheduler')).revision>first.revision);
});
