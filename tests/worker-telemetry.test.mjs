import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorkerClientRequest} from '../src/client/worker-request.mjs';
import {createWorkerEngine} from '../src/core/worker-engine.mjs';
import {estimateCall} from '../src/models/model-pricing.mjs';
import {resolveRuntimeModelDependencies} from '../src/runtime/runtime-dependencies.mjs';

const price={currency:'USD',unitTokens:1000000,inputPer1M:1,cacheReadPer1M:0.1,cacheWritePer1M:{'30m':2,'12h':3},outputPer1M:4,serviceTier:'standard',cacheWriteDefaultTTL:'30m'};
const scope={conversationId:'conversation',characterId:'role',taskId:'task',stage:'stage',runId:'run',triggerId:'trigger',roundId:'trigger'};
const raw={prompt_tokens:100,completion_tokens:20,total_tokens:120,prompt_tokens_details:{cached_tokens:30,cache_write_tokens:10},completion_tokens_details:{reasoning_tokens:5}};
const sdkUsage={input:60,cacheRead:30,cacheWrite:10,output:20,reasoning:5,totalTokens:120};
const messages=[{role:'user',content:'PRIVATE USER CONTENT'}];
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function clientFixture({output='done',usage=raw,adapterUsage=sdkUsage,pending=false}={}){
  const records=[],calls=[];let chosen=structuredClone(price),enteredResolve;const entered=new Promise(resolve=>enteredResolve=resolve);
  const registry={resolve:async()=>({provider:{id:'api',kind:'api-key',api:'openai-completions',apiKey:'PRIVATE_API_SECRET',baseURL:'https://fixture.invalid/v1',models:[{id:'model',pricing:chosen}]},selection:{modelId:'model',reasoningEffort:'high'}})};
  const streamSimple=(model,context,options)=>{
    calls.push({model,context,options});if(usage)options.onProviderStreamEvent({usage});enteredResolve();
    const result={content:[{type:'text',text:output}],usage:adapterUsage,stopReason:'stop'};
    return {
      result:async()=>{if(pending)await new Promise((_,reject)=>{options.signal.addEventListener('abort',()=>reject(Error('transport aborted')),{once:true});});else await wait(4);return result;},
      async *[Symbol.asyncIterator](){yield {type:'start',partial:{}};yield {type:'thinking_delta',delta:'hidden'};if(!pending){await wait(1);yield {type:'done',message:result};}}
    };
  };
  const client=createWorkerClientRequest({registry,getDependencies:async()=>({loadApi:async()=>({streamSimple})})});
  return {client,records,calls,entered,setPrice:value=>{chosen=value;},request:patch=>client.request({name:'dream',messages,responseFormat:{type:'text'},telemetryContext:scope,onTelemetry:record=>records.push(record),...patch})};
}

test('single Client call reports real disjoint usage, timing and frozen request-time price without content',async()=>{
  const f=clientFixture();const pending=f.request();await f.entered;f.setPrice({...price,inputPer1M:100});const result=await pending;
  assert.equal(f.records.length,1);const call=f.records[0];assert.equal(call.usage.input,60);assert.equal(call.usage.total,120);assert.equal(call.usage.source,'derived-provider');assert.equal(call.reasoningEffort,'high');assert.equal(call.timing.ttftMs>=0,true);assert.equal(call.timing.generationMs>=0,true);
  assert.equal(call.pricingSnapshot.inputPer1M,1);assert.equal(call.estimate.amount,estimateCall({usage:call.usage,pricing:price,modelId:'model'}).amount);assert.equal(result.telemetry.id,call.id);
  assert.doesNotMatch(JSON.stringify(call),/PRIVATE USER CONTENT|PRIVATE_API_SECRET|hidden|messages/);assert.equal(f.calls.length,1);
});

test('Client schema failure retains already billed usage and does not retry',async()=>{
  const f=clientFixture({output:'invalid JSON'});await assert.rejects(f.request({responseFormat:{type:'json_object'}}),error=>{assert.equal(error.code,'WORKER_CLIENT_RESULT');assert.equal(error.telemetry.usage.output,20);return true;});
  assert.equal(f.records.length,1);assert.equal(f.records[0].status,'failed');assert.equal(f.calls.length,1);
});

test('cancel and timeout preserve usage already reported before abort exactly once',async()=>{
  for(const timeout of [false,true]){
    const f=clientFixture({pending:true}),controller=new AbortController();const pending=f.request({signal:controller.signal,timeoutMs:timeout?12:30000});await f.entered;if(!timeout)controller.abort();
    await assert.rejects(pending,{code:timeout?'WORKER_CLIENT_TIMEOUT':'WORKER_CLIENT_CANCELLED'});assert.equal(f.records.length,1);assert.equal(f.records[0].status,timeout?'timeout':'cancelled');assert.equal(f.records[0].usage.total,120);assert.equal(f.records[0].usage.coverage,'partial');
  }
});

test('SDK default zero usage stays unknown; raw explicit zero is retained',async()=>{
  const zeros={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0};
  const missing=clientFixture({usage:null,adapterUsage:zeros});await missing.request();assert.equal(missing.records[0].usage.total,null);assert.equal(missing.records[0].usage.coverage,'unknown');
  const explicit=clientFixture({usage:{prompt_tokens:0,completion_tokens:0,total_tokens:0,prompt_tokens_details:{cached_tokens:0,cache_write_tokens:0}},adapterUsage:zeros});await explicit.request();assert.equal(explicit.records[0].usage.total,0);assert.equal(explicit.records[0].usage.coverage,'complete');
  const partial=clientFixture({usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},adapterUsage:sdkUsage});await partial.request();assert.equal(partial.records[0].usage.input,null);assert.equal(partial.records[0].usage.cacheRead,null);assert.equal(partial.records[0].usage.output,20);
});

function timedSSE(events){
  const encoder=new TextEncoder();
  return new Response(new ReadableStream({start(controller){let index=0;const push=()=>{if(index===events.length){controller.close();return;}const event=events[index++];controller.enqueue(encoder.encode(`event: ${event.type??'message'}\ndata: ${JSON.stringify(event)}\n\n`));setTimeout(push,4);};push();}}),{headers:{'content-type':'text/event-stream'}});
}
test('actual bundled SDK raw observer sees Completions, Responses and Anthropic accounting and timed SSE',async t=>{
  const dep=await resolveRuntimeModelDependencies(process.env.SUNA_TEST_RUNTIME_DIR||'runtime/dsh');
  for(const api of ['openai-completions','openai-responses','anthropic-messages'])await t.test(api,async()=>{
    const message={type:'message',id:'msg-fixture',role:'assistant',status:'completed',content:[{type:'output_text',text:'fixture',annotations:[]}]};
    const events=api==='openai-completions'?[
      {id:'fixture',object:'chat.completion.chunk',model:'model',choices:[{index:0,delta:{role:'assistant',content:'fixture'},finish_reason:null}]},
      {id:'fixture',object:'chat.completion.chunk',model:'model',choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:4,total_tokens:14,prompt_tokens_details:{cached_tokens:0,cache_write_tokens:0}}},
    ]:api==='openai-responses'?[
      {type:'response.output_item.added',output_index:0,item:{...message,content:[]}},
      {type:'response.output_text.delta',output_index:0,content_index:0,delta:'fixture'},
      {type:'response.output_item.done',output_index:0,item:message},
      {type:'response.completed',response:{id:'resp-fixture',model:'model',status:'completed',output:[message],usage:{input_tokens:10,output_tokens:4,total_tokens:14,input_tokens_details:{cached_tokens:0,cache_write_tokens:0}}}},
    ]:[
      {type:'message_start',message:{id:'msg-fixture',type:'message',role:'assistant',model:'model',content:[],usage:{input_tokens:10,output_tokens:0,cache_read_input_tokens:0,cache_creation_input_tokens:0}}},
      {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
      {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'fixture'}},
      {type:'content_block_stop',index:0},
      {type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:4}},
      {type:'message_stop'},
    ];
    let count=0;const records=[];
    const registry={resolve:async()=>({provider:{id:'fixture',kind:'api-key',api,apiKey:'LOCAL_FIXTURE_KEY',baseURL:'https://fixture.invalid/v1',models:[{id:'model',pricing:price}]},selection:{modelId:'model',reasoningEffort:''}})};
    const client=createWorkerClientRequest({registry,getDependencies:async()=>dep,fetch:async()=>{count++;return timedSSE(events);}});
    const result=await client.request({name:'dream',messages,responseFormat:{type:'text'},telemetryContext:scope,onTelemetry:record=>records.push(record)});
    assert.equal(result.text,'fixture');assert.equal(count,1);assert.equal(records.length,1);const record=records[0];
    assert.equal(record.usage.input,10);assert.equal(record.usage.cacheRead,0);assert.equal(record.usage.cacheWrite,0);assert.equal(record.usage.output,4);assert.equal(record.usage.total,14);assert.equal(record.usage.source,'derived-provider');assert.equal(record.usage.coverage,'complete');
    assert.ok(record.timing.ttftMs>=0);assert.ok(record.timing.generationMs>0);assert.ok(record.timing.tps>0);
  });
});

test('DSH Client Worker binds compound price identity only through the frozen exact registry route',async()=>{
  const dep=await resolveRuntimeModelDependencies(process.env.SUNA_TEST_RUNTIME_DIR||'runtime/dsh');
  const configuredId='official::actual-model',row={id:configuredId,upstreamProvider:'official',upstreamModel:'actual-model',pricing:{...price,modelId:configuredId}};
  for(const matches of [true,false]){
    let requests=0;const registry={resolve:async()=>({provider:{id:'dsh',kind:'dsh',models:[structuredClone(row)]},selection:{modelId:configuredId,reasoningEffort:''},model:{...structuredClone(row),...(matches?{}:{upstreamProvider:'different-provider'})}})};
    const client=createWorkerClientRequest({registry,getDependencies:async()=>dep,getDshProviderConfig:async()=>({provider:'official',model:'actual-model',api:'openai-completions',apiKey:'LOCAL_FIXTURE_KEY',baseURL:'https://fixture.invalid/v1',models:[{id:'actual-model'}]}),fetch:async()=>{requests++;return timedSSE([
      {id:'fixture',object:'chat.completion.chunk',model:'actual-model',choices:[{index:0,delta:{role:'assistant',content:'fixture'},finish_reason:null}]},
      {id:'fixture',object:'chat.completion.chunk',model:'actual-model',choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:4,total_tokens:14,prompt_tokens_details:{cached_tokens:0,cache_write_tokens:0}}},
    ]);}});
    const result=await client.request({name:'dream',messages,telemetryContext:scope});assert.equal(requests,1);assert.equal(result.telemetry.modelId,'actual-model');assert.equal(result.telemetry.pricingSnapshot.modelId,configuredId);
    assert.equal(result.telemetry.configuredModelId,matches?configuredId:null);assert.equal(result.telemetry.estimate.status,matches?'complete':'unconfigured');assert.equal(typeof result.telemetry.estimate.amount,matches?'number':'object');
  }
});

function engineFixture({request,seed=[]}={}){
  const tasks=new Map(seed.map(task=>[task.id,structuredClone(task)])),records=[],calls=[];
  const engine=createWorkerEngine({workerClient:{request:async input=>{calls.push(input);return request?request(input):{result:'result',usage:{input:5,cacheRead:0,cacheWrite:0,output:3,totalTokens:8}};}},
    getConfig:name=>({messages:[{role:'user',content:'{{worker_input}}'}],response_format:{type:['diary','emotion_update','env_update'].includes(name)?'json_object':'text'},metadata:{enabled:true}}),getSnapshot:()=>({variables:{},sourceMessages:[],versions:{},workMemory:{in_time:[]}}),recall:async()=>({memories:[]}),
    commit:async()=>{},saveTask:async task=>tasks.set(task.id,structuredClone(task)),listTasks:()=>[...tasks.values()],onTelemetry:record=>records.push(record)});
  return {engine,tasks,records,calls};
}

test('non-Tone Worker persists usage and bound stage/round identities on success and schema failure',async()=>{
  const f=engineFixture();const task=await f.engine.run('dream',{characterId:'role',conversationId:'conversation',input:'PRIVATE',source:{runId:'run',triggerId:'trigger'}});
  assert.equal(task.status,'completed');assert.equal(task.usage.input,5);assert.equal(task.modelCalls.length,1);assert.equal(task.steps[0].usage.total,8);assert.equal(f.records[0].runId,'run');assert.equal(f.records[0].roundId,'trigger');await f.engine.close();
  const bad=engineFixture({request:async()=>({result:4,usage:{input:7,output:2}})});const failed=await bad.engine.run('dream',{characterId:'role',conversationId:'conversation'});assert.equal(failed.status,'failed');assert.equal(failed.modelCalls[0].usage.input,7);await bad.engine.close();
});

test('Client preflight failures create no fictitious billed model call',async()=>{
  const client=createWorkerClientRequest({registry:{resolve:async()=>{throw Error('not configured');}}});
  const f=engineFixture({request:input=>client.request(input)});const task=await f.engine.run('dream',{characterId:'role',conversationId:'conversation'});
  assert.equal(task.status,'failed');assert.equal(task.modelCalls?.length??0,0);assert.equal(f.records.length,0);await f.engine.close();
});

test('multi-stage Worker records each real model stage once; durable ready resume does not create another call',async()=>{
  const f=engineFixture({request:async input=>({result:input.name==='diary'?{emotion:'calm',reasoning:'fact',diary:'entry'}:input.name==='emotion_update'?{description:'calm',pad:{p:0,a:0,d:0}}:input.name==='env_update'?{description:'scene',terminate:false}:'memory',usage:{input:5,cacheRead:0,cacheWrite:0,output:3,totalTokens:8}})});
  // A dream uses several workers with structured outputs; a two-date diary also
  // proves that repeated worker names are separate stage invocations.
  const task=await f.engine.run('diary_cycle',{characterId:'role',conversationId:'conversation',dates:['2026-10-29','2026-10-30'],source:{triggerId:'trigger'}});
  assert.equal(task.status,'completed');assert.equal(task.modelCalls.length,f.calls.length);assert.ok(task.modelCalls.length>2);assert.equal(new Set(task.modelCalls.map(call=>call.id)).size,task.modelCalls.length);assert.equal(task.usage.input,5*f.calls.length);await f.engine.close();
  const seed={id:'ready',engine:'suna-worker-v1',type:'dream',args:{characterId:'role',conversationId:'conversation'},status:'interrupted',steps:[{name:'dream',stage:'dream',status:'ready',result:'saved',persistedResult:'saved',base:{},source:{}}],modelCalls:[{id:'old-call'}]};
  const resumed=engineFixture({seed:[seed]});const result=await resumed.engine.resume('ready');assert.equal(result.status,'completed');assert.equal(resumed.calls.length,0);assert.equal(result.modelCalls.length,1);await resumed.engine.close();
});
