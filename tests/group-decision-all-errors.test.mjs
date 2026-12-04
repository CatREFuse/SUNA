import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createWorkerClientRequest} from '../src/client/worker-request.mjs';
import {decideGroupParticipation} from '../src/core/group-decision.mjs';
import {resolveRuntimeModelDependencies} from '../src/runtime/runtime-dependencies.mjs';
const runtime=process.env.SUNA_TEST_RUNTIME_DIR||'runtime/dsh';
const deps=await resolveRuntimeModelDependencies(runtime);
const marker='PRIVATE_BODY_SECRET';
const sse=events=>events.map(event=>`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
const failed=code=>({type:'response.failed',response:{status:'failed',error:{code,message:marker}}});
const complete=content=>[
 {type:'response.output_item.added',output_index:0,item:{type:'message',id:'item',status:'in_progress',role:'assistant',content:[]}},
 {type:'response.content_part.added',item_id:'item',output_index:0,content_index:0,part:{type:'output_text',text:'',annotations:[]}},
 {type:'response.output_text.delta',item_id:'item',output_index:0,content_index:0,delta:content},
 {type:'response.output_item.done',output_index:0,item:{type:'message',id:'item',status:'completed',role:'assistant',content:[{type:'output_text',text:content,annotations:[]}]}},
 {type:'response.completed',response:{id:'fixture-response',status:'completed',model:'fixture-model',output:[],usage:{input_tokens:2,output_tokens:3,total_tokens:5,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}}},
];
async function fixture(t,responses){
 const dataDir=await mkdtemp(path.join(tmpdir(),'worker-stream-test-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 let calls=0;const diagnostics=[],telemetry=[],fetchOptions=[];
 const model={id:'fixture-model'},provider={id:'fixture',kind:'api-key',api:'openai-responses',apiKey:'PRIVATE_KEY',baseURL:'https://fixture.invalid/PRIVATE_URL',models:[model]};
 const client=createWorkerClientRequest({dataDir,registry:{resolve:async()=>({provider,selection:{modelId:model.id,reasoningEffort:''},model,revision:1})},getDependencies:async()=>deps,fetch:async(_url,options)=>{
  fetchOptions.push(options);const entry=responses[Math.min(calls++,responses.length-1)];
  return new Response(entry.status>=400?JSON.stringify({error:{code:'invalid_api_key',message:marker}}):sse(entry.events??entry),{status:entry.status??200,headers:{'content-type':'text/event-stream',...(entry.headers??{})}});
 }});
 return {client,diagnostics,telemetry,fetchOptions,get calls(){return calls;},request:(patch={})=>client.request({name:'group_scheduler',messages:[{role:'user',content:marker}],onDiagnostic:x=>diagnostics.push(x),onTelemetry:x=>telemetry.push(x),...patch})};
}
async function rejection(p){try{await p;assert.fail('expected failure');}catch(e){if(e.code==='ERR_ASSERTION')throw e;return e;}}
function assertPrivate(f,error){
 const text=JSON.stringify({error:{message:error.message,code:error.code,retryable:error.retryable,httpStatus:error.httpStatus},diagnostics:f.diagnostics,telemetry:f.telemetry});
 for(const value of [marker,'PRIVATE_KEY','PRIVATE_URL'])assert(!text.includes(value));
}

const decisionInput=client=>({workerClient:client,conversationId:'isolated-group',batchId:'isolated-batch',sourceMessages:[{id:'source',conversationId:'isolated-group',sequence:1,sender:{type:'human',id:'visitor'},text:'fixture public text'}],candidates:[{characterId:'a',name:'candidate',sourceIds:['source']}],timeoutMs:5000,maxRetries:3,retryDelayMs:1});
for(const code of [undefined,'WORKER_CLIENT_FAILED','WORKER_CLIENT_AUTH','WORKER_CLIENT_CONFIG','WORKER_CLIENT_FORMAT','WORKER_CLIENT_RESULT','WORKER_CLIENT_PROVIDER','WORKER_CLIENT_TEMPERATURE_UNSUPPORTED','GROUP_DECISION_RESULT','GROUP_DECISION_UNAVAILABLE','UNKNOWN_CUSTOM_ERROR'])test(`all failures retry four attempts regardless of false flag: ${code}`,async()=>{
 let calls=0;const diagnostics=[],retries=[];
 const e=await rejection(decideGroupParticipation({...decisionInput({request:async()=>{calls++;throw Object.assign(new Error('fixture failure'),{...(code?{code}:{}),retryable:false});}}),onDiagnostic:x=>diagnostics.push(x),onRetry:x=>retries.push(x)}));
 assert.equal(calls,4);assert.equal(retries.length,3);assert.equal(e.attemptCount,4);assert.equal(e.retryExhausted,true);assert.deepEqual(diagnostics.map(x=>x.attemptNumber),[1,2,3,4]);assert(diagnostics.every(x=>x.retryable===true));
});
for(const [label,responses]of [
 ['unknown HTTP200 stream error',[[failed('PRIVATE_UNKNOWN_CODE')]]],
 ['HTTP401',[{status:401,events:[]}]],
 ['HTTP403',[{status:403,events:[]}]],
 ['invalid JSON',[complete('invalid JSON')]],
 ['empty output',[complete('   ')]],
])test(`real SDK ${label} consumes all three retries`,async t=>{
 const f=await fixture(t,responses),telemetry=[],diagnostics=[];
 const e=await rejection(decideGroupParticipation({...decisionInput(f.client),onTelemetry:x=>telemetry.push(x),onDiagnostic:x=>diagnostics.push(x)}));
 assert.equal(f.calls,4);assert.equal(e.attemptCount,4);assert.equal(e.retryExhausted,true);assert.equal(telemetry.length,4);assert.equal(new Set(telemetry.map(x=>x.attemptId)).size,4);assert.equal(new Set(telemetry.map(x=>x.roundId)).size,1);assert(diagnostics.every(x=>x.retryable===true));assert(!JSON.stringify(diagnostics).includes(marker));
});
test('real SDK mixed failures recover on fourth attempt without changing input or accounting identities',async t=>{
 const f=await fixture(t,[{status:401,events:[]},complete('invalid JSON'),[failed('PRIVATE_UNKNOWN_CODE')],complete('{"characterIds":["a"]}')]),telemetry=[],diagnostics=[];
 assert.deepEqual(await decideGroupParticipation({...decisionInput(f.client),onTelemetry:x=>telemetry.push(x),onDiagnostic:x=>diagnostics.push(x)}),{characterIds:['a']});
 assert.equal(f.calls,4);assert.equal(telemetry.length,4);assert.equal(telemetry.at(-1).status,'completed');assert.equal(new Set(f.fetchOptions.map(x=>x.body)).size,1);assert.equal(new Set(telemetry.map(x=>x.attemptId)).size,4);assert.deepEqual(diagnostics.map(x=>x.attemptNumber),[1,2,3,4]);
});
test('an ordinary Worker request still invokes once for unknown HTTP200 error',async t=>{
 const f=await fixture(t,[[failed('PRIVATE_UNKNOWN_CODE')]]),e=await rejection(f.request({name:'fixture-worker'}));assert.equal(f.calls,1);assert.equal(e.retryable,false);assertPrivate(f,e);
});
test('explicit retry overrides still limit all failures at zero, one, two or three retries',async()=>{
 for(let maxRetries=0;maxRetries<=3;maxRetries++){let calls=0;await rejection(decideGroupParticipation({...decisionInput({request:async()=>{calls++;throw new Error('unknown');}}),maxRetries}));assert.equal(calls,maxRetries+1);}
});
test('parent cancellation stops immediately even when the failed error itself is unknown',async()=>{
 const controller=new AbortController();let calls=0;
 const e=await rejection(decideGroupParticipation({...decisionInput({request:async()=>{calls++;throw new Error('unknown');}}),signal:controller.signal,onRetry:()=>controller.abort(Object.assign(new Error('user cancelled'),{code:'RUN_CANCELLED'}))}));assert.equal(e.code,'RUN_CANCELLED');assert.equal(calls,1);
});
test('batch eligibility loss stops unknown failures before another request',async()=>{
 let current=true,calls=0;
 const e=await rejection(decideGroupParticipation({...decisionInput({request:async()=>{calls++;current=false;throw new Error('unknown');}}),isCurrent:()=>current}));assert.equal(e.code,'GROUP_DECISION_STALE');assert.equal(calls,1);
});
test('pinned model selection invalidation stops the obsolete retry batch',async()=>{
 let calls=0;const e=await rejection(decideGroupParticipation(decisionInput({request:async()=>{calls++;throw Object.assign(new Error('changed'),{code:'WORKER_CLIENT_SELECTION_CHANGED',retryable:false});}})));assert.equal(e.code,'WORKER_CLIENT_SELECTION_CHANGED');assert.equal(calls,1);
});
