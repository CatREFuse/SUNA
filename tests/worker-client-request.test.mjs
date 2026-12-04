import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createWorkerClientRequest,validateWorkerResponse} from '../src/client/worker-request.mjs';
import {loadR601Config} from '../src/core/r601-config.mjs';
import {decideGroupParticipation} from '../src/core/group-decision.mjs';
import {resolveRuntimeModelDependencies} from '../src/runtime/runtime-dependencies.mjs';

const messages=[{role:'system',content:'Do this worker task.'},{role:'user',content:'input'}];
const schema={type:'object',properties:{emotion:{type:'string',enum:['calm','happy']},pad:{type:'number',minimum:-1,maximum:1}},required:['emotion','pad'],additionalProperties:false};
const format={type:'json_schema',json_schema:{name:'worker_fixture',strict:false,schema}};
async function fixture(t,{api='openai-completions',output='plain output',source}={}){
 const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-worker-client-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 await mkdir(path.join(dataDir,'client-auth'));
 await writeFile(path.join(dataDir,'runtime-model.json'),JSON.stringify(source==='openai-auth'?{source,model:'gpt-6.1-sol'}:{provider:'client',model:'worker-model',apiKey:'CLIENT_SECRET',baseURL:'https://fixture.invalid/v1',api}));
 await writeFile(path.join(dataDir,'client-auth/client-openai.json'),JSON.stringify({kind:'grant',payload:{type:'oauth',access:'OAUTH_SECRET',expires:Date.now()+3600000,clientId:'fixture',scopes:['chatgpt.tokens.use.direct']}}));
 const calls=[];let text=output;
 const streamSimple=(model,context,options)=>{
  const payload=options.onPayload({model:model.id,text:{verbosity:'low'},output_config:{effort:'low'},config:{temperature:0.5}},model);
  calls.push({model,context,options,payload});return {result:async()=>({stopReason:'stop',content:[{type:'text',text}]})};
 };
 const dep={loadApi:async()=>({streamSimple}),openaiProvider:()=>({getModels:()=>[],auth:{oauth:{toAuth:async credential=>({apiKey:credential.access})}},streamSimple})};
 return {dataDir,calls,client:createWorkerClientRequest({dataDir,getDependencies:async()=>dep}),setOutput:value=>{text=value;}};
}

test('generic Client text output is one inference without tools/session or runtime',async t=>{
 const f=await fixture(t);assert.equal((await f.client.request({name:'dream',messages,responseFormat:{type:'text'}})).result,'plain output');assert.equal(f.calls.length,1);
 const call=f.calls[0];assert.equal(call.options.maxRetries,0);assert.equal(call.context.tools,undefined);assert.equal(call.options.sessionId,undefined);assert.equal(call.options.contextId,undefined);assert.deepEqual(call.context.messages.map(({role,content})=>({role,content})),messages);
});

test('all configured Client APIs receive protocol-native structured output fields',async t=>{
 for(const api of ['openai-completions','openai-responses','anthropic-messages','google-generative-ai']){
  const f=await fixture(t,{api,output:'{"emotion":"calm","pad":0}'});const response=await f.client.request({name:'emotion_update',messages,responseFormat:format});assert.deepEqual(response.result,{emotion:'calm',pad:0});assert.equal(f.calls.length,1);
  const payload=f.calls[0].payload;
  if(api==='openai-completions')assert.deepEqual(payload.response_format,{type:'json_schema',json_schema:{name:'worker_fixture',strict:false,schema}});
  if(api==='openai-responses'){assert.deepEqual(payload.text.format,{type:'json_schema',name:'worker_fixture',schema,strict:false});assert.equal(payload.text.verbosity,'low');}
  if(api==='anthropic-messages'){assert.deepEqual(payload.output_config.format,{type:'json_schema',schema});assert.equal(payload.output_config.effort,'low');}
  if(api==='google-generative-ai'){assert.equal(payload.config.responseMimeType,'application/json');assert.deepEqual(payload.config.responseJsonSchema,schema);assert.equal(payload.config.temperature,0.5);}
  assert.match(f.calls[0].context.messages[0].content,/JSON object/);assert.ok(!f.calls[0].context.messages.some(message=>message.content.includes(JSON.stringify(schema))));assert.equal(payload.tools,undefined);
 }
});

test('bare array and nullable schemas use an object JSON envelope and return original business values',async t=>{
 for(const [responseFormat,result] of [[{type:'array',items:{type:'integer'},minItems:1},[1,2]],[{schema:{anyOf:[{type:'null'},schema]}},null],[{type:'json_schema',json_schema:{schema:{type:'null'}}},null]]){
  const f=await fixture(t,{output:JSON.stringify({result})});const response=await f.client.request({messages,responseFormat});assert.deepEqual(response.result,result);
  const wire=f.calls[0].payload.response_format.json_schema.schema;assert.equal(wire.type,'object');assert.deepEqual(wire.required,['result']);assert.equal(wire.additionalProperties,false);assert.equal(f.calls[0].payload.tools,undefined);
 }
});

test('JSON object rejects array/null and invalid JSON without a retry',async t=>{
 const f=await fixture(t);
 for(const output of ['[]','null','```json\n{}\n```','oops']){f.setOutput(output);await assert.rejects(f.client.request({messages,responseFormat:{type:'json_object'}}),{code:'WORKER_CLIENT_RESULT'});}
 assert.equal(f.calls.length,4);
});

test('JSON Schema validates required, enum, properties, type unions and numeric ranges',()=>{
 assert.deepEqual(validateWorkerResponse({emotion:'calm',pad:1},format),{emotion:'calm',pad:1});
 for(const result of [{emotion:'other',pad:0},{emotion:'calm'},{emotion:'calm',pad:2},{emotion:'calm',pad:'0'},{emotion:'calm',pad:0,extra:true}])assert.throws(()=>validateWorkerResponse(result,format),{code:'WORKER_CLIENT_RESULT'});
 const nullable={type:'json_schema',schema:{anyOf:[{type:'null'},schema]}};assert.equal(validateWorkerResponse(null,nullable),null);
 assert.equal(validateWorkerResponse(null,{schema:{type:['string','null']}}),null);assert.throws(()=>validateWorkerResponse(4,{schema:{type:['string','null']}}),{code:'WORKER_CLIENT_RESULT'});
});

test('schema string/array/composition constraints are enforced and unsupported keywords fail explicitly',()=>{
 assert.equal(validateWorkerResponse('😀',{schema:{type:'string',minLength:1,maxLength:1,pattern:'😀'}}),'😀');
 assert.throws(()=>validateWorkerResponse('ab',{schema:{maxLength:1}}),{code:'WORKER_CLIENT_RESULT'});
 assert.throws(()=>validateWorkerResponse([1,1],{schema:{type:'array',uniqueItems:true}}),{code:'WORKER_CLIENT_RESULT'});
 assert.throws(()=>validateWorkerResponse([1],{schema:{type:'array',items:{type:'string'}}}),{code:'WORKER_CLIENT_RESULT'});
 assert.throws(()=>validateWorkerResponse(1,{schema:{oneOf:[{type:'number'},{type:'integer'}]}}),{code:'WORKER_CLIENT_RESULT'});
 assert.equal(validateWorkerResponse(0.3,{schema:{multipleOf:0.1}}),0.3);
 assert.throws(()=>validateWorkerResponse(1.00000000001,{schema:{multipleOf:1}}),{code:'WORKER_CLIENT_RESULT'});
 for(const schema of [{$ref:'#/x'},{format:'date'},{type:'object',properties:{unused:{patternProperties:{}}}},{anyOf:[{type:'null'},{$unknown:true}]},{minimum:'1'},{pattern:'['}])assert.throws(()=>validateWorkerResponse(null,{schema}),{code:'WORKER_CLIENT_FORMAT'});
});

test('unsupported schema fails before any inference and invalid returned schema data is not trusted',async t=>{
 const f=await fixture(t,{output:'{"emotion":"invalid","pad":0}'});
 await assert.rejects(f.client.request({messages,responseFormat:{schema:{$ref:'#/missing'}}}),{code:'WORKER_CLIENT_FORMAT'});assert.equal(f.calls.length,0);
 await assert.rejects(f.client.request({messages,responseFormat:format}),{code:'WORKER_CLIENT_RESULT'});assert.equal(f.calls.length,1);
});

test('all published worker schemas accept representative values and reject invalid data',async()=>{
 const config=JSON.parse(await readFile(new URL('../src/core/config/r601.json',import.meta.url),'utf8'));
 const samples={work_memory_convolution:'memory',dream:'dream',persona_dream:null,memory_dream:{memories:[],relations:[]},diary:{emotion:'calm',reasoning:'notes',diary:'today'},tone:'tone',speech:'speech',env_update:{description:'scene',terminate:false},emotion_update:{description:'feeling',pad:{p:0,a:0,d:0}},associate_memory:'association'};
 for(const worker of config.entries.filter(entry=>entry.scope==='worker')){
  const responseFormat=JSON.parse(worker.content).response_format;const sample=samples[worker.name];assert.deepEqual(validateWorkerResponse(sample,responseFormat),sample,worker.name);
  assert.throws(()=>validateWorkerResponse(undefined,responseFormat),{code:'WORKER_CLIENT_RESULT'},worker.name);
 }
});

function responseStream(text){
 const message={type:'message',id:'msg_fixture',role:'assistant',status:'completed',content:[{type:'output_text',text,annotations:[]}]};
 const events=[{type:'response.output_item.added',output_index:0,item:{...message,content:[]}},{type:'response.output_item.done',output_index:0,item:message},{type:'response.completed',response:{id:'resp_fixture',model:'gpt-6.1-sol',status:'completed',output:[message],usage:{input_tokens:5,output_tokens:3,total_tokens:8,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}}}];
 return new Response(events.map(event=>`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}});
}

test('native OpenAI OAuth Responses transmits structured schemas/envelopes and aggregates once per stage',async t=>{
 const dep=await resolveRuntimeModelDependencies(process.env.SUNA_TEST_RUNTIME_DIR||'runtime/dsh');const f=await fixture(t,{source:'openai-auth'});const requests=[];let output;
 const client=createWorkerClientRequest({dataDir:f.dataDir,getDependencies:async()=>dep,fetch:async(url,options)=>{requests.push({url:String(url),body:JSON.parse(options.body),headers:new Headers(options.headers)});return responseStream(output);}});
 output='{"emotion":"calm","pad":0}';assert.deepEqual((await client.request({messages,responseFormat:format})).result,{emotion:'calm',pad:0});assert.deepEqual(requests[0].body.text.format.schema,schema);
 output='{"result":null}';assert.equal((await client.request({messages,responseFormat:{schema:{anyOf:[{type:'null'},schema]}}})).result,null);
 output='{"result":["one","two"]}';assert.deepEqual((await client.request({messages,responseFormat:{type:'array',items:{type:'string'}}})).result,['one','two']);
 for(const request of requests){assert.equal(request.url,'https://api.openai.com/v1/responses');assert.equal(request.headers.get('authorization'),'Bearer OAUTH_SECRET');assert.equal(request.body.store,false);assert.ok(!request.body.tools?.length);assert.equal(request.body.previous_response_id,undefined);assert.equal(request.body.text.format.type,'json_schema');assert.equal(request.body.text.format.schema.type,'object');assert.equal(request.body.input.some(item=>item.type==='additional_tools'),false);}
 assert.equal(requests.length,3,'each worker stage makes exactly one inference');
});

test('native API-key Chat Completions injects response_format without submit-worker tools',async t=>{
 const dep=await resolveRuntimeModelDependencies(process.env.SUNA_TEST_RUNTIME_DIR||'runtime/dsh');const f=await fixture(t);const requests=[];
 const client=createWorkerClientRequest({dataDir:f.dataDir,getDependencies:async()=>dep,fetch:async(url,options)=>{
  requests.push({url:String(url),body:JSON.parse(options.body)});const chunk={id:'fixture',object:'chat.completion.chunk',created:0,model:'worker-model',choices:[{index:0,delta:{role:'assistant',content:'{"emotion":"happy","pad":0.3}'},finish_reason:'stop'}]};
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,{headers:{'content-type':'text/event-stream'}});
 }});
 assert.deepEqual((await client.request({messages,responseFormat:format})).result,{emotion:'happy',pad:0.3});assert.equal(requests.length,1);assert.deepEqual(requests[0].body.response_format,{type:'json_schema',json_schema:{name:'worker_fixture',schema,strict:false}});assert.equal(requests[0].body.tools,undefined);
});

test('strict Channel decision wire requests a nullable source while legacy provider output still participates once', async t => {
 const result={decisions:[{characterId:'role',shouldReply:true,reason:'fixture legacy decision',resolvedReferences:[]}]};
 const f=await fixture(t,{output:JSON.stringify(result)});
 const message={id:'source',conversationId:'group',sequence:1,text:'fixture question',sender:{id:'visitor',name:'Fixture',type:'human'}};
 const input={workerClient:f.client,conversationId:'group',batchId:'batch',sourceMessages:[message],
  candidates:[{characterId:'role',sourceIds:['source']}],decisionWindow:{anchorMessageId:'source',upperSequence:1,messages:[message]}};
 const decision=await decideGroupParticipation(input);
 assert.deepEqual(decision.characterIds,['role']);
 assert.equal(decision.decisions[0].replySourceId,null);
 assert.equal(f.calls.length,1);
 const wire=f.calls[0].payload.response_format.json_schema;
 assert.equal(wire.strict,true);
 const row=wire.schema.properties.decisions.items;
 assert(row.required.includes('replySourceId'));
 assert.deepEqual(row.properties.replySourceId.type,['string','null']);
 f.setOutput(JSON.stringify({decisions:[{...result.decisions[0],replySourceId:['source'] }]}));
 await assert.rejects(decideGroupParticipation(input));
 assert.equal(f.calls.length,2,'unrelated validation rules and retry policy still apply');
});


test('published persona instructions use the exact Client wire envelope for changes and no change', async t => {
 const f = await fixture(t);
 const entry = loadR601Config().entries.find(row => row.scope === 'worker' && row.name === 'persona_dream');
 const config = JSON.parse(entry.content);
 for (const result of [null, {trait:'原特质',habit:'阅读'}]) {
  f.setOutput(JSON.stringify({result}));
  assert.deepEqual((await f.client.request({name:entry.name,messages:config.messages,responseFormat:config.response_format})).result,result);
 }
 assert.equal(f.calls.length,2);
 const [format, instructions] = f.calls[0].context.messages;
 assert.match(format.content, /result property/);
 assert.match(instructions.content, /"result":null/);
 assert.doesNotMatch(instructions.content, /字面量|dialogue.*100% 原样返回|更新一些样例对话/);
 assert.deepEqual(f.calls[0].payload.response_format.json_schema.schema.properties.result.anyOf[1].required, ['trait','habit']);
});

test('default emotion schema on native Chat Completions rejects extra root and PAD fields',async t=>{
 const dep=await resolveRuntimeModelDependencies(process.env.SUNA_TEST_RUNTIME_DIR||'runtime/dsh');const f=await fixture(t),requests=[];
 const config=JSON.parse(loadR601Config().entries.find(entry=>entry.name==='emotion_update').content);
 let result={description:'fixture',pad:{p:0,a:0,d:0}};
 const client=createWorkerClientRequest({dataDir:f.dataDir,getDependencies:async()=>dep,fetch:async(url,options)=>{
  requests.push(JSON.parse(options.body));const chunk={id:'fixture',object:'chat.completion.chunk',created:0,model:'worker-model',choices:[{index:0,delta:{role:'assistant',content:JSON.stringify(result)},finish_reason:'stop'}]};
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,{headers:{'content-type':'text/event-stream'}});
 }});
 const input={name:'emotion_update',messages:config.messages,responseFormat:config.response_format};
 assert.deepEqual((await client.request(input)).result,result);
 assert.deepEqual(requests[0].response_format,config.response_format);
 assert.deepEqual(requests[0].messages.map(message=>message.role),['system','user','user']);
 result={...result,mood:'extra'};
 await assert.rejects(client.request(input),{code:'WORKER_CLIENT_RESULT'});
 result={description:'fixture',pad:{p:0,a:0,d:0,extra:1}};
 await assert.rejects(client.request(input),{code:'WORKER_CLIENT_RESULT'});
 assert.equal(requests.length,3);
});
