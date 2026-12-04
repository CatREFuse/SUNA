import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createServer} from 'node:http';
import {createProviderRegistry} from '../src/models/provider-registry.mjs';
import {createWorkerClientRequest} from '../src/client/worker-request.mjs';
const select=(providerId='a',reasoningEffort='low')=>({providerId,modelId:'model',reasoningEffort});
async function fixture(t){
 const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-group-model-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 const registry=createProviderRegistry({dataDir});
 for(const id of ['a','b'])await registry.saveProvider({id,kind:'api-key',name:id,api:'openai-completions',baseURL:'http://127.0.0.1:1/v1',apiKey:`fixture-secret-${id}`,models:[{id:'model',reasoningEfforts:['low','high']}]});
 return {dataDir,registry,file:path.join(dataDir,'model-providers.json')};
}
test('group scheduler inherits only Worker, independent assignment and null restore persist across reload',async t=>{
 const {registry,dataDir}=await fixture(t);
 await registry.saveAssignments({conversation:select('b'),worker:select('a'),workerOverrides:{diary:select('b')}});
 assert.equal((await registry.resolve('groupScheduler')).provider.id,'a');
 await registry.saveAssignments({groupScheduler:select('b','high')});
 const reloaded=createProviderRegistry({dataDir});assert.deepEqual((await reloaded.resolve('groupScheduler')).selection,select('b','high'));
 assert.equal((await reloaded.resolve('worker')).provider.id,'a');
 await reloaded.saveAssignments({groupScheduler:null,worker:null});
 await assert.rejects(reloaded.resolve('groupScheduler'),{code:'MODEL_NOT_CONFIGURED'});
 await assert.rejects(reloaded.resolve('groupScheduler','diary'),/Worker 名称/);
 await assert.rejects(reloaded.resolve('worker','group_scheduler'),/Worker 名称/);
 await assert.rejects(reloaded.resolve('worker','group_scheduler_typo'),/Worker 名称/);
});
test('old storage gets null in memory without version or byte changes',async t=>{
 const {registry,file}=await fixture(t);const state=JSON.parse(await readFile(file,'utf8'));delete state.assignments.groupScheduler;
 await writeFile(file,JSON.stringify(state));const before=await readFile(file,'utf8');
 const result=await registry.publicState();assert.equal(result.assignments.groupScheduler,null);assert.equal(result.version,state.version);assert.equal(await readFile(file,'utf8'),before);
});
test('group references protect provider deletion and enabled model removal atomically; CAS and secret masking remain',async t=>{
 const {registry,file}=await fixture(t);const initial=await registry.saveAssignments({groupScheduler:select('b')});
 const before=await readFile(file,'utf8');
 await assert.rejects(registry.deleteProvider('b'),/不存在/);
 await assert.rejects(registry.saveProvider({id:'b',models:[]}),/可用列表/);
 await assert.rejects(registry.saveAssignments({expectedVersion:initial.version-1,groupScheduler:null}),{code:'PROVIDER_VERSION_CONFLICT'});
 assert.equal(await readFile(file,'utf8'),before);assert.ok(!JSON.stringify(initial).includes('fixture-secret'));
 await registry.saveAssignments({groupScheduler:null});await registry.deleteProvider('b');
});
test('catalog capability changes preserve explicit group choice but fail closed until user selects supported route',async t=>{
 const {registry}=await fixture(t);await registry.saveAssignments({worker:select('a'),groupScheduler:select('b','high')});
 const state=await registry.updateCatalog('b',[{id:'model',workerSupported:false,reasoningEfforts:['low']}]);
 assert.deepEqual(state.assignments.groupScheduler,select('b','high'));
 await assert.rejects(registry.resolve('groupScheduler'),{code:'WORKER_MODEL_UNSUPPORTED'});
 await assert.rejects(registry.saveAssignments({groupScheduler:select('b')}),{code:'WORKER_MODEL_UNSUPPORTED'});
 await registry.saveAssignments({groupScheduler:null});assert.equal((await registry.resolve('groupScheduler')).provider.id,'a');
});
test('real Client adapter sends one HTTP call with group model/effort, no tools; null uses Worker and telemetry retains usage',async t=>{
 const {registry,dataDir}=await fixture(t);const bodies=[];
 const server=createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;
  bodies.push({body:JSON.parse(raw),auth:req.headers.authorization});
  res.writeHead(200,{'content-type':'text/event-stream'});
  const chunk={id:'fixture',object:'chat.completion.chunk',created:1,model:'model',choices:[{index:0,delta:{role:'assistant',content:'{"participate":true}'},finish_reason:null}]};
  res.end(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify({...chunk,choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:11,completion_tokens:3,total_tokens:14,prompt_tokens_details:{cached_tokens:0,cache_write_tokens:0}}})}\n\ndata: [DONE]\n\n`);
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 const baseURL=`http://127.0.0.1:${server.address().port}/v1`;
 for(const id of ['a','b'])await registry.saveProvider({id,baseURL,upstreamProvider:'openai'});
 await registry.saveAssignments({worker:select('a'),groupScheduler:select('b','high')});
 const client=createWorkerClientRequest({dataDir,registry});
 const input={name:'group_scheduler',messages:[{role:'user',content:'fixture'}],responseFormat:{type:'json_object'}};
 const result=await client.request(input);
 assert.deepEqual(result.result,{participate:true});assert.equal(bodies.length,1);assert.equal(bodies[0].auth,'Bearer fixture-secret-b');
 assert.equal(bodies[0].body.model,'model');assert.equal(bodies[0].body.reasoning_effort,'high');assert.equal(bodies[0].body.tools,undefined);
 assert.equal(result.telemetry.providerId,'b');assert.equal(result.telemetry.reasoningEffort,'high');assert.equal(result.telemetry.usage.input,11);assert.equal(result.telemetry.usage.output,3);
 await registry.saveAssignments({groupScheduler:null});await client.request(input);
 assert.equal(bodies.length,2);assert.equal(bodies[1].auth,'Bearer fixture-secret-a');assert.equal(bodies[1].body.reasoning_effort,'low');
 await assert.rejects(client.request({...input,name:'group_scheduler_typo'}));assert.equal(bodies.length,2);
});
test('group scheduler uses DSH configured key only through Client request and never enters runtime',async t=>{
 const {registry,dataDir}=await fixture(t);const id='official::ds-model';
 await registry.saveProvider({id:'dsh',models:[{id,upstreamProvider:'official',upstreamModel:'ds-model',workerSupported:true,reasoningEfforts:['high']}]});
 await registry.saveAssignments({groupScheduler:{providerId:'dsh',modelId:id,reasoningEffort:'high'}});
 const lookups=[],calls=[];
 const client=createWorkerClientRequest({dataDir,registry,getDshProviderConfig:async input=>{
  lookups.push(input);return {provider:'official',model:'ds-model',api:'openai-completions',apiKey:'fixture-dsh-private',baseURL:'https://unused.invalid/v1'};
 },getDependencies:async()=>({loadApi:async()=>({streamSimple:(model,context,options)=>{
  calls.push({model,context,options});return {result:async()=>({stopReason:'stop',content:[{type:'text',text:'ok'}]})};
 }})})});
 const result=await client.request({name:'group_scheduler',messages:[{role:'user',content:'fixture'}]});
 assert.equal(lookups.length,1);assert.equal(lookups[0].provider,'official');assert.equal(lookups[0].model,'ds-model');
 assert.equal(calls.length,1);assert.equal(calls[0].options.apiKey,'fixture-dsh-private');assert.equal(calls[0].options.reasoning,'high');assert.equal(calls[0].options.maxRetries,0);assert.equal(calls[0].context.tools,undefined);
 assert.equal(result.telemetry.providerKind,'dsh');assert.equal(result.telemetry.configuredModelId,id);
 assert.ok(!JSON.stringify(await registry.publicState()).includes('fixture-dsh-private'));
});
test('failed group inference is not automatically retried and preserves failure telemetry',async t=>{
 const {registry,dataDir}=await fixture(t);await registry.saveAssignments({groupScheduler:select('b')});
 let requests=0;
 const client=createWorkerClientRequest({dataDir,registry,getDependencies:async()=>({loadApi:async()=>({streamSimple:(_model,_context,options)=>{
  requests++;assert.equal(options.maxRetries,0);return {result:async()=>({stopReason:'error',content:[]})};
 }})})});
 await assert.rejects(client.request({name:'group_scheduler',messages:[{role:'user',content:'fixture'}]}),error=>{
  assert.equal(error.code,'WORKER_CLIENT_FAILED');assert.equal(error.modelCallAttempted,true);assert.equal(error.telemetry.providerId,'b');assert.equal(error.telemetry.status,'failed');return true;
 });assert.equal(requests,1);
});
