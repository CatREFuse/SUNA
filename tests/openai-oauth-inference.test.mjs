import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createModelProviders} from '../plugins/suna-dsh/model-providers.mjs';
import {resolveRuntimeModelDependencies} from '../src/runtime/runtime-dependencies.mjs';

const {piDist,adapterPath}=await resolveRuntimeModelDependencies(process.env.SUNA_TEST_RUNTIME_DIR||'runtime/dsh');
const route='suna-openai',model='gpt-6.1-sol';
function sse(events){return new Response(events.map(event=>`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}});}
function completion(output){return {type:'response.completed',response:{id:'resp_fixture',model,status:'completed',output,usage:{input_tokens:5,output_tokens:3,total_tokens:8,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:1}}}};}
const tool={type:'function_call',id:'fc_native_123',call_id:'call_native_456',name:'send_message',arguments:'{"content":"fixture"}',status:'completed'};
const reasoning={type:'reasoning',id:'rs_native_789',summary:[{type:'summary_text',text:'fixture reasoning'}],encrypted_content:'fixture-encrypted-reasoning'};

test('real PiAiAdapter keeps client OAuth isolation and native Responses semantics through tool-call replay',{skip:!piDist||!adapterPath},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-oauth-inference-'));
 const credential={kind:'grant',payload:{type:'oauth',access:'fixture-client-oauth-access',refresh:'fixture-refresh',expires:Date.now()+3600000,clientId:'fixture-client',scopes:['chatgpt.tokens.use.direct']}};
 await writeFile(path.join(root,'client-openai.json'),JSON.stringify(credential),{mode:0o600});
 const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNwq18AAAJ0AWZCGLwpAAAAAElFTkSuQmCC','base64');
 const image = {attachmentId:'image-fixture',mediaType:'image/png',width:1,height:1,bytes:png.length};
 let reads=0;
 const attachments={readImageRequest:async ref=>{
  assert.deepEqual(ref,image);
  reads++;
  return {...image,data:png,bytes:png.length};
 }};
 let adapter;const providers=createModelProviders({get:key=>key==='attachments'?attachments:undefined,llm:{registerAdapter(ids,value){assert.deepEqual(ids,[route]);adapter=value;}}},{piDist:path.resolve(piDist),adapterPath:path.resolve(adapterPath),model,credentialDir:root},root);
 t.after(async()=>{providers.close();await rm(root,{recursive:true,force:true});});await providers.ready();
 const requests=[],originalFetch=globalThis.fetch;t.after(()=>{globalThis.fetch=originalFetch});
 globalThis.fetch=async(url,options)=>{
  assert.equal(String(url),'https://api.openai.com/v1/responses','mock must capture all model HTTP requests');
  assert.equal(new Headers(options.headers).get('authorization'),'Bearer fixture-client-oauth-access');
  const payload=JSON.parse(options.body);requests.push(payload);
  if(requests.length===1)return sse([{type:'response.created',response:{id:'resp_fixture'}},{type:'response.output_item.added',output_index:0,item:{...reasoning,summary:[]}},{type:'response.output_item.done',output_index:0,item:reasoning},{type:'response.output_item.added',output_index:1,item:{...tool,arguments:''}},{type:'response.function_call_arguments.done',output_index:1,arguments:tool.arguments},{type:'response.output_item.done',output_index:1,item:tool},completion([reasoning,tool])]);
  const message={type:'message',id:'msg_fixture',role:'assistant',status:'completed',content:[{type:'output_text',text:'done',annotations:[]}]};
  return sse([{type:'response.output_item.added',output_index:0,item:{...message,content:[]}},{type:'response.output_item.done',output_index:0,item:message},completion([message])]);
 };
 const options={provider:route,model,reasoningEffort:'medium',maxTokens:500,temperature:0.2,sessionId:'fixture-session',messages:[{role:'user',content:[{type:'text',text:'fixture'}]}],tools:[{name:'send_message',description:'Send visible text',parameters:{type:'object',properties:{content:{type:'string'}},required:['content'],additionalProperties:false}}]};
 const chunks=[];for await(const chunk of adapter.stream(options))chunks.push(chunk);
 const finish=chunks.find(chunk=>chunk.type==='finish');assert.equal(finish.reason.kind,'tool-calls');
 assert.equal(finish.replayState.response.provider,route);assert.equal(finish.replayState.response.api,'openai-responses');
 const blocks=chunks.filter(chunk=>chunk.type==='block-end').map(chunk=>chunk.block);
 const call=blocks.find(block=>block.type==='tool-call');assert.equal(call.id,'call_native_456|fc_native_123');assert.equal(call.name,'send_message');
 const history=[...options.messages,{id:'assistant-fixture',role:'assistant',source:{kind:'model',provider:route,model,replayState:finish.replayState},content:blocks},{id:'tool-fixture',role:'tool',source:{kind:'tool',callId:call.id},toolCallId:call.id,content:[{type:'text',text:'{"status":"accepted"}'},{type:'image',attachment:image}]}];
 const second=[];for await(const chunk of adapter.stream({...options,messages:history}))second.push(chunk);
 assert.notEqual(second.find(chunk=>chunk.type==='finish')?.reason.kind,'error',JSON.stringify(second));assert.equal(requests.length,2);
 assert.equal(reads,1);assert.ok(JSON.stringify(requests[1].input).includes('data:image/png;base64,'+png.toString('base64')));
 for(const payload of requests){
  assert.equal(payload.model,model);assert.equal(payload.stream,true);assert.equal(payload.store,false);
  for(const key of ['max_output_tokens','temperature','prompt_cache_options','prompt_cache_retention'])assert.equal(Object.hasOwn(payload,key),false,key);
  assert.equal(payload.input.some(item=>item.type==='configuration_update'),false);
  // pi-ai 1.3 declares initial tools at the top level; 1.4 uses ordered
  // additional_tools input items for models supporting in-history tool changes.
  // Require the same exact usable declaration, not merely a successful response.
  const toolDeclarations=[...(payload.tools??[]),...payload.input.filter(item=>item.type==='additional_tools').flatMap(item=>item.tools??[])];
  assert.equal(toolDeclarations.length,1,'send_message must be declared exactly once');
  const declared=toolDeclarations[0];assert.equal(declared.type,'function');assert.equal(declared.name,'send_message');
  assert.equal(declared.parameters.type,'object');assert.deepEqual(declared.parameters.required,['content']);
  assert.deepEqual(declared.parameters.properties.content,{type:'string'});assert.equal(declared.parameters.additionalProperties,false);
  assert.equal(payload.reasoning.effort,'medium');
 }
 const replayedCall=requests[1].input.find(item=>item.type==='function_call'),replayedResult=requests[1].input.find(item=>item.type==='function_call_output');
 assert.equal(replayedCall.id,'fc_native_123');assert.equal(replayedCall.call_id,'call_native_456');assert.equal(replayedResult.call_id,'call_native_456');
 assert.equal(requests[1].input.find(item=>item.type==='reasoning').encrypted_content,'fixture-encrypted-reasoning');
 assert.deepEqual(JSON.parse(await readFile(path.join(root,'client-openai.json'),'utf8')),credential,'fresh client grant is not modified');
});

test('one Client OAuth adapter registers every enabled model with native reasoning capabilities',{skip:!piDist||!adapterPath},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-oauth-models-'));let adapter;
 const providers=createModelProviders({llm:{registerAdapter(_ids,value){adapter=value;}}},{piDist:path.resolve(piDist),adapterPath:path.resolve(adapterPath),models:['gpt-6.1-sol','gpt-6-astra'],credentialDir:root},root);
 t.after(async()=>{providers.close();await rm(root,{recursive:true,force:true});});await providers.ready();
 assert.deepEqual((await adapter.listModels(route)).map(m=>m.id),['gpt-6.1-sol','gpt-6-astra']);
 for(const id of ['gpt-6.1-sol','gpt-6-astra']){const info=await adapter.resolveModel(route,id);assert.ok(info.reasoning.efforts.some(e=>e.id==='high'));assert.ok(info.context.contextWindow>0);}
 await assert.rejects(adapter.resolveModel(route,'not-enabled'));
});
