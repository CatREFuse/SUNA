import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createWorkerClientRequest} from '../src/client/worker-request.mjs';

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const messages=[{role:'user',content:'PRIVATE_PROMPT_MARKER'}];
const output={stopReason:'stop',content:[{type:'text',text:'done'}]};
async function until(check){const deadline=Date.now()+2000;while(Date.now()<deadline){if(await check())return;await wait(5);}assert.fail('fixture state was not reached');}
async function fixture(t,{oauth=false,expired=false,resolveModel,getDependencies,getModels,refresh,toAuth,streamSimple,pluginSource,dshConfig,nativeDeepSeek=false,reasoningEffort=''}={}){
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-worker-stage-')),records=[],telemetry=[],calls=[];
  const authRoot=path.join(dataDir,'client-auth');await mkdir(authRoot);
  await writeFile(path.join(authRoot,'client-openai.json'),JSON.stringify({kind:'grant',payload:{type:'oauth',access:'PRIVATE_CREDENTIAL_MARKER',expires:expired?0:Date.now()+3600000}}));
  const provider={id:'fixture',kind:dshConfig?'dsh':oauth?'openai-auth':'api-key',nativeDeepSeek,api:'openai-completions',baseURL:'https://fixture.invalid/PRIVATE_URL_MARKER',apiKey:'PRIVATE_KEY_MARKER',models:[{id:'fixture-model',...(dshConfig?{upstreamProvider:'fixture-upstream',upstreamModel:'fixture-model'}:{})}]};
  const registry={resolve:resolveModel??(async()=>({provider,selection:{modelId:'fixture-model',reasoningEffort},model:provider.models[0]}))};
  const invoke=streamSimple??((_model,_context,options)=>{calls.push(options);return {result:async()=>output};});
  const dep={loadApi:async()=>({streamSimple:invoke}),openaiProvider:()=>({getModels:getModels??(()=>[]),auth:{oauth:{refresh:refresh??(async value=>value),toAuth:toAuth??(async()=>({apiKey:'PRIVATE_AUTH_MARKER'}))}},streamSimple:invoke})};
  let pluginDir=path.resolve('plugins/suna-dsh');
  if(pluginSource){pluginDir=path.join(dataDir,'fixture-plugin');await mkdir(pluginDir);await writeFile(path.join(pluginDir,'client-credentials.mjs'),pluginSource);}
  const client=createWorkerClientRequest({dataDir,pluginDir,registry,getDshProviderConfig:dshConfig,getDependencies:getDependencies??(async()=>dep)});
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  return {client,records,telemetry,calls,authRoot,dep,request:patch=>client.request({name:'group_scheduler',messages,responseFormat:{type:'text'},onDiagnostic:record=>records.push(record),onTelemetry:record=>telemetry.push(record),...patch})};
}
async function timeoutAt(f,stage){
  const controller=new AbortController(),task=f.request({timeoutMs:3000,signal:controller.signal});
  await until(()=>f.records.some(record=>record.stage===stage&&record.status==='start'));
  controller.abort(Object.assign(new Error('isolated deadline'),{code:'GROUP_DECISION_TIMEOUT'}));
  await assert.rejects(task,{code:'WORKER_CLIENT_TIMEOUT'});
}
function finalRecord(f,stage,status,attempted){
  const record=f.records.at(-1);assert.equal(record.stage,stage);assert.equal(record.status,status);assert.equal(record.modelCallAttempted,attempted);
  const allowed=new Set(['stage','status','elapsedMs','durationMs','timeoutMs','modelCallAttempted','code','causeCode','providerKind','modelId','reasoningEffort']);
  for(const item of f.records){assert(Object.keys(item).every(key=>allowed.has(key)));assert(item.elapsedMs>=0);assert(item.durationMs>=0);assert(item.timeoutMs>0);}
  const serialized=JSON.stringify(f.records);for(const privateValue of ['PRIVATE_PROMPT_MARKER','PRIVATE_CREDENTIAL_MARKER','PRIVATE_URL_MARKER','PRIVATE_KEY_MARKER','PRIVATE_AUTH_MARKER','PRIVATE_ERROR_MARKER'])assert(!serialized.includes(privateValue));
  return record;
}

test('registry preparation deadline produces a final stage without a fake model call or late diagnostics',async t=>{
  const gate=deferred(),f=await fixture(t,{resolveModel:()=>gate.promise});
  await assert.rejects(f.request({timeoutMs:15}),{code:'WORKER_CLIENT_TIMEOUT'});finalRecord(f,'resolve-model','timeout',false);assert.equal(f.telemetry.length,0);
  const frozen=JSON.stringify(f.records);gate.resolve({provider:{kind:'api-key'},selection:{modelId:'fixture-model'}});await wait(5);assert.equal(JSON.stringify(f.records),frozen);assert.equal(f.calls.length,0);
});

test('dependencies preparation deadline has known model identity but no fabricated usage',async t=>{
  const gate=deferred(),f=await fixture(t,{getDependencies:()=>gate.promise});
  await assert.rejects(f.request({timeoutMs:15}),{code:'WORKER_CLIENT_TIMEOUT'});const record=finalRecord(f,'dependencies','timeout',false);assert.equal(record.modelId,'fixture-model');assert.equal(record.providerKind,'api-key');assert.equal(f.telemetry.length,0);
  const frozen=JSON.stringify(f.records);gate.resolve(f.dep);await wait(5);assert.equal(JSON.stringify(f.records),frozen);assert.equal(f.calls.length,0);
});

test('read-only DSH configuration preparation is diagnosed without invoking the runtime or a model',async t=>{
  const gate=deferred(),f=await fixture(t,{dshConfig:()=>gate.promise});
  await timeoutAt(f,'load-config');const record=finalRecord(f,'load-config','timeout',false);assert.equal(record.providerKind,'dsh');assert.equal(record.modelId,'fixture-model');assert.equal(f.telemetry.length,0);
  const frozen=JSON.stringify(f.records);gate.resolve({model:'fixture-model'});await wait(5);assert.equal(JSON.stringify(f.records),frozen);assert.equal(f.calls.length,0);
});

test('provider setup is independently diagnosed before any OAuth or model operation',async t=>{
  const gate=deferred(),f=await fixture(t,{oauth:true,getModels:()=>gate.promise});
  await assert.rejects(f.request({timeoutMs:15}),{code:'WORKER_CLIENT_TIMEOUT'});finalRecord(f,'load-provider','timeout',false);assert.equal(f.telemetry.length,0);
  const frozen=JSON.stringify(f.records);gate.resolve([]);await wait(5);assert.equal(JSON.stringify(f.records),frozen);assert.equal(f.calls.length,0);
});

test('real temporary credentials lock wait is diagnosed and cancellation never removes its live owner',async t=>{
  const f=await fixture(t,{oauth:true}),lock=path.join(f.authRoot,'client-openai.json.lock');await mkdir(lock);const owner={pid:process.pid,token:randomUUID()};await writeFile(path.join(lock,'owner.json'),JSON.stringify(owner));
  await timeoutAt(f,'auth-lock');finalRecord(f,'auth-lock','timeout',false);assert.equal(f.telemetry.length,0);assert.equal(f.calls.length,0);
  assert.deepEqual(JSON.parse(await readFile(path.join(lock,'owner.json'),'utf8')),owner);
});

test('OAuth conversion deadline is distinct from lock acquisition and cannot dispatch when it resolves late',async t=>{
  const gate=deferred(),f=await fixture(t,{oauth:true,toAuth:()=>gate.promise});
  await timeoutAt(f,'auth-convert');finalRecord(f,'auth-convert','timeout',false);assert.equal(f.telemetry.length,0);
  const frozen=JSON.stringify(f.records);gate.resolve({apiKey:'PRIVATE_AUTH_MARKER'});await wait(5);assert.equal(JSON.stringify(f.records),frozen);assert.equal(f.calls.length,0);
});

test('late OAuth refresh still persists token rotation without allowing late stages or a model dispatch',async t=>{
  const gate=deferred(),f=await fixture(t,{oauth:true,expired:true,refresh:()=>gate.promise});
  await timeoutAt(f,'auth-refresh');finalRecord(f,'auth-refresh','timeout',false);assert.equal(f.telemetry.length,0);
  const frozen=JSON.stringify(f.records);gate.resolve({type:'oauth',access:'rotated-isolated-value',expires:Date.now()+3600000});
  await until(async()=>{try{return JSON.parse(await readFile(path.join(f.authRoot,'client-openai.json'),'utf8')).payload.access==='rotated-isolated-value'&&!await stat(path.join(f.authRoot,'client-openai.json.lock')).then(()=>true,()=>false);}catch{return false;}});
  assert.equal(JSON.stringify(f.records),frozen);assert.equal(f.calls.length,0);
});

test('cancellation during a refresh diagnostic cannot discard an already rotated credential',async t=>{
  const f=await fixture(t,{oauth:true,expired:true,refresh:async()=>({type:'oauth',access:'rotated-before-observer-abort',expires:Date.now()+3600000})}),controller=new AbortController();
  const task=f.request({signal:controller.signal,onDiagnostic:record=>{f.records.push(record);if(record.stage==='auth-refresh'&&record.status==='completed')controller.abort();}});
  await assert.rejects(task,{code:'WORKER_CLIENT_CANCELLED'});finalRecord(f,'auth-refresh','cancelled',false);
  await until(async()=>JSON.parse(await readFile(path.join(f.authRoot,'client-openai.json'),'utf8')).payload.access==='rotated-before-observer-abort');assert.equal(f.calls.length,0);
});

test('an outer group deadline remains timeout in Client telemetry while a normal user abort stays cancelled',async t=>{
  for(const deadline of [true,false]){
    const gate=deferred(),entered=deferred(),f=await fixture(t,{streamSimple:(_model,_context,options)=>{f.calls.push(options);entered.resolve();return {result:()=>gate.promise};}}),controller=new AbortController();
    const task=f.request({timeoutMs:1000,signal:controller.signal});await entered.promise;
    controller.abort(Object.assign(new Error('PRIVATE_ERROR_MARKER'),{code:deadline?'GROUP_DECISION_TIMEOUT':'USER_STOP'}));
    await assert.rejects(task,{code:deadline?'WORKER_CLIENT_TIMEOUT':'WORKER_CLIENT_CANCELLED'});const record=finalRecord(f,'stream',deadline?'timeout':'cancelled',true);
    assert.equal(f.telemetry.length,1);assert.equal(f.telemetry[0].status,deadline?'timeout':'cancelled');assert.equal(f.calls.length,1);assert.equal(f.calls[0].signal.aborted,true);
    if(deadline)assert.equal(record.causeCode,'GROUP_DECISION_TIMEOUT');
    const frozen=JSON.stringify(f.records);gate.resolve(output);await wait(5);assert.equal(JSON.stringify(f.records),frozen);
  }
});

test('an internal stream timeout records the actual attempted stage and never retries',async t=>{
  const f=await fixture(t,{streamSimple:(_model,_context,options)=>{f.calls.push(options);return {result:()=>new Promise(()=>{})};}});
  await assert.rejects(f.request({timeoutMs:20}),{code:'WORKER_CLIENT_TIMEOUT'});finalRecord(f,'stream','timeout',true);assert.equal(f.calls.length,1);assert.equal(f.calls[0].maxRetries,0);assert.equal(f.telemetry.length,1);assert.equal(f.telemetry[0].status,'timeout');
});

test('safe preparation cause codes survive generic outward error compatibility without private error text',async t=>{
  const pluginSource="export function createClientCredentials(){return {modifyRecord:async()=>{throw Object.assign(new Error('PRIVATE_ERROR_MARKER'),{code:'CLIENT_AUTH_LOCK_TIMEOUT'});}};}";
  const f=await fixture(t,{oauth:true,pluginSource});await assert.rejects(f.request(),{code:'WORKER_CLIENT_FAILED'});const record=finalRecord(f,'auth-lock','failed',false);assert.equal(record.causeCode,'CLIENT_AUTH_LOCK_TIMEOUT');assert.equal(f.telemetry.length,0);
  const absent=await fixture(t,{resolveModel:async()=>{throw Object.assign(new Error('PRIVATE_ERROR_MARKER'),{code:'MODEL_NOT_CONFIGURED'});}});await assert.rejects(absent.request(),{code:'WORKER_CLIENT_FAILED'});assert.equal(finalRecord(absent,'resolve-model','failed',false).causeCode,'MODEL_NOT_CONFIGURED');
});

test('unknown error codes and diagnostic callback failures cannot leak data, alter success, or create a retry',async t=>{
  const failure=await fixture(t,{getDependencies:async()=>{throw Object.assign(new Error('PRIVATE_ERROR_MARKER'),{code:'PRIVATE_KEY_MARKER'});}});await assert.rejects(failure.request(),{code:'WORKER_CLIENT_FAILED'});assert.equal(finalRecord(failure,'dependencies','failed',false).causeCode,undefined);
  for(const callback of [()=>{throw Error('PRIVATE_ERROR_MARKER');},()=>Promise.reject(Error('PRIVATE_ERROR_MARKER'))]){
    const f=await fixture(t);assert.equal((await f.request({onDiagnostic:callback})).result,'done');assert.equal(f.calls.length,1);assert.equal(f.telemetry.length,1);assert.equal(f.calls[0].maxRetries,0);
  }
  const f=await fixture(t);assert.equal((await f.request()).result,'done');finalRecord(f,'complete','completed',true);assert(f.records.some(record=>record.stage==='dispatch'&&record.status==='start'&&!record.modelCallAttempted));assert(f.records.some(record=>record.stage==='stream'&&record.status==='completed'&&record.modelCallAttempted));
});

for(const effort of ['', 'off'])test(`native DeepSeek ${effort||'default high'} diagnostics match existing wire and telemetry`,async t=>{
  let payload;
  const f=await fixture(t,{nativeDeepSeek:true,reasoningEffort:effort,streamSimple:(_model,_context,options)=>{f.calls.push(options);payload=options.onPayload({});return {result:async()=>output};}});
  assert.equal((await f.request()).result,'done');const record=finalRecord(f,'complete','completed',true);assert.equal(record.reasoningEffort,effort||'high');assert.equal(f.telemetry[0].reasoningEffort,record.reasoningEffort);assert.equal(payload.thinking.type,effort==='off'?'disabled':'enabled');assert.equal(payload.output_config.effort,effort==='off'?undefined:'high');assert.equal(f.calls.length,1);
});
