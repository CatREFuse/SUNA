import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {decideGroupParticipation} from '../src/core/group-decision.mjs';
import {createWorkerClientRequest} from '../src/client/worker-request.mjs';
import {resolveRuntimeModelDependencies} from '../src/runtime/runtime-dependencies.mjs';

const message=(id,sequence=1)=>({id,sequence,conversationId:'group',sender:{type:'human',id:'visitor',name:'访客'},text:'公开群消息',privateMemory:'PRIVATE_MEMORY',apiKey:'PRIVATE_KEY',blocks:[{type:'image',url:'file:///private'}]});
const input=()=>({conversationId:'group',batchId:'batch',sourceMessages:[message('source')],candidates:[{characterId:'a',name:'角色甲',sourceIds:['source'],persona:'PRIVATE_PERSONA'},{characterId:'b',name:'角色乙',sourceIds:['source']} ]});

test('one group batch makes exactly one Client call, sends bounded public context and accepts a candidate subset',async()=>{
  const calls=[],telemetry=()=>{};
  const result=await decideGroupParticipation({...input(),history:[message('old',0),message('source')],onTelemetry:telemetry,workerClient:{request:async request=>{calls.push(request);return {result:{characterIds:['b']}};}}});
  assert.deepEqual(result,{characterIds:['b']});assert.equal(calls.length,1);
  const call=calls[0];assert.equal(call.name,'group_scheduler');assert.equal(call.tools,undefined);assert.equal(call.onTelemetry,telemetry);
  assert.deepEqual(call.telemetryContext,{conversationId:'group',roundId:'batch',stage:'group_scheduler'});
  assert.equal(call.provider,undefined);assert.equal(call.model,undefined);
  const sent=JSON.parse(call.messages[1].content);
  assert.deepEqual(sent.candidates.map(c=>c.characterId),['a','b']);assert.equal(sent.history.length,1);
  for(const secret of ['PRIVATE_MEMORY','PRIVATE_KEY','PRIVATE_PERSONA','file:///private'])assert(!call.messages[1].content.includes(secret));
});

test('a silent group decision is valid and a textual JSON adapter is supported',async()=>{
  assert.deepEqual(await decideGroupParticipation({...input(),workerClient:{request:async()=>({text:'{"characterIds":[]}'})}}),{characterIds:[]});
});

test('native OAuth group decision sends supported strict schema and still rejects duplicate role output locally',async t=>{
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-group-schema-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
  await mkdir(path.join(dataDir,'client-auth'));
  await writeFile(path.join(dataDir,'runtime-model.json'),JSON.stringify({source:'openai-auth',model:'gpt-6.1-sol'}));
  await writeFile(path.join(dataDir,'client-auth/client-openai.json'),JSON.stringify({kind:'grant',payload:{type:'oauth',access:'FIXTURE_ONLY',expires:Date.now()+3600000,clientId:'fixture',scopes:['chatgpt.tokens.use.direct']}}));
  const dependencies=await resolveRuntimeModelDependencies(process.env.SUNA_TEST_RUNTIME_DIR||path.resolve('runtime/dsh'));
  let calls=0,characters=['b'];
  const workerClient=createWorkerClientRequest({dataDir,getDependencies:async()=>dependencies,fetch:async(_url,options)=>{
    calls++;const format=JSON.parse(options.body).text.format;
    if(Object.hasOwn(format.schema.properties.characterIds,'uniqueItems'))return new Response(JSON.stringify({error:{message:'uniqueItems is not permitted',type:'invalid_request_error',code:'invalid_json_schema',param:'text.format.schema'}}),{status:400,headers:{'content-type':'application/json'}});
    assert.equal(format.strict,true);assert.equal(format.schema.additionalProperties,false);assert.deepEqual(format.schema.required,['characterIds']);assert.equal(format.schema.properties.characterIds.maxItems,2);assert.deepEqual(format.schema.properties.characterIds.items.enum,['a','b']);
    const message={type:'message',id:'msg_fixture',role:'assistant',status:'completed',content:[{type:'output_text',text:JSON.stringify({characterIds:characters}),annotations:[]}]};
    const events=[{type:'response.output_item.added',output_index:0,item:{...message,content:[]}},{type:'response.output_item.done',output_index:0,item:message},{type:'response.completed',response:{id:'response_fixture',model:'gpt-6.1-sol',status:'completed',output:[message],usage:{input_tokens:10,output_tokens:5,total_tokens:15}}}];
    return new Response(events.map(event=>`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}});
  }});
  assert.deepEqual(await decideGroupParticipation({...input(),workerClient}),{characterIds:['b']});assert.equal(calls,1);
  characters=['a','a'];await assert.rejects(decideGroupParticipation({...input(),workerClient}),{code:'GROUP_DECISION_RESULT'});assert.equal(calls,2);
});

test('invented, duplicated, malformed and tool-bearing output fails without retry',async()=>{
  for(const result of [{characterIds:['outsider']},{characterIds:['a','a']},{characterIds:'a'},{characterIds:['a'],tools:[{name:'send_message'}]},null]){
    let calls=0;
    await assert.rejects(decideGroupParticipation({...input(),workerClient:{request:async()=>{calls++;return {result};}}}));
    assert.equal(calls,1);
  }
});

test('missing configuration and Client failures never fall back to a DSH or retry',async()=>{
  await assert.rejects(decideGroupParticipation(input()),{code:'GROUP_DECISION_UNAVAILABLE'});
  let calls=0;
  await assert.rejects(decideGroupParticipation({...input(),workerClient:{request:async()=>{calls++;throw Object.assign(new Error('missing model'),{code:'MODEL_NOT_CONFIGURED'});}}}),{code:'MODEL_NOT_CONFIGURED'});
  assert.equal(calls,1);
});

test('cross-conversation, omitted, duplicate and oversized source data fails before model use',async()=>{
  for(const patch of [{sourceMessages:[{...message('source'),conversationId:'other'}]},{sourceMessages:[message('source'),message('source')]},{candidates:[{characterId:'a',sourceIds:['missing']}]},{sourceMessages:[{...message('source'),text:'x'.repeat(33000)}]}]){
    let calls=0;await assert.rejects(decideGroupParticipation({...input(),...patch,workerClient:{request:async()=>{calls++;return {result:{characterIds:[]}};}}}));assert.equal(calls,0);
  }
});

test('abort wins even when an uncooperative adapter resolves late',async()=>{
  let resolve,request;const gate=new Promise(done=>{resolve=done;}),controller=new AbortController();
  const task=decideGroupParticipation({...input(),signal:controller.signal,workerClient:{request:async value=>{request=value;return gate;}}});
  await Promise.resolve();controller.abort(Object.assign(new Error('new message'),{code:'STALE_BATCH'}));
  await assert.rejects(task,{code:'STALE_BATCH'});assert.equal(request.signal.aborted,true);
  resolve({result:{characterIds:['a']}});await Promise.resolve();
});

test('timeout bounds an adapter that ignores abort and an already aborted request never starts',async()=>{
  await assert.rejects(decideGroupParticipation({...input(),timeoutMs:10,workerClient:{request:async()=>new Promise(()=>{})}}),{code:'GROUP_DECISION_TIMEOUT'});
  const controller=new AbortController();controller.abort(Object.assign(new Error('stopped'),{code:'STOPPED'}));let calls=0;
  await assert.rejects(decideGroupParticipation({...input(),signal:controller.signal,workerClient:{request:async()=>{calls++;}}}),{code:'STOPPED'});assert.equal(calls,0);
});
