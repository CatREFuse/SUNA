import test from 'node:test';
import assert from 'node:assert/strict';
import {createRuntimeUsageTelemetry,normalizeDshUsage} from '../plugins/suna-dsh/usage-telemetry.mjs';

const measured={inputTokens:20,cacheReadTokens:50,cacheWriteTokens:10,outputTokens:20,totalTokens:100,reasoningTokens:12};
function fixture(runId='run-a') {
  let time=1000; const calls=[];
  const telemetry=createRuntimeUsageTelemetry({runId,sessionId:'session',provider:'configured',model:'configured-model',clock:()=>time,onCall:call=>calls.push(call)});
  return {telemetry,calls,at(value){time=value;}};
}
async function consume(telemetry,chunks,options={}) {
  const result=[];
  for await (const value of telemetry.stream({sessionId:'session',provider:'observed',model:'observed-model',reasoningEffort:'high',...options},async function*(){for(const value of chunks)yield value;}))result.push(value);
  return result;
}

test('disjoint provider accounting never adds reasoning twice or subtracts cache twice',()=>{
  const usage=normalizeDshUsage(measured);
  assert.equal(usage.input,20); assert.equal(usage.total,100); assert.equal(usage.reasoning,12);
  assert.equal(usage.coverage,'complete'); assert.equal(usage.source,'provider');
  assert.equal(usage.input+usage.cacheRead+usage.cacheWrite+usage.output,usage.total);
});

test('SDK default zeros stay unknown; authoritative totals infer only omitted zero caches',()=>{
  const unknown=normalizeDshUsage({inputTokens:0,outputTokens:0,totalTokens:0});
  assert.equal(unknown.input,null); assert.equal(unknown.total,null); assert.equal(unknown.coverage,'unknown');
  const inferred=normalizeDshUsage({inputTokens:5,outputTokens:0,totalTokens:5});
  assert.equal(inferred.output,0); assert.equal(inferred.cacheRead,0); assert.equal(inferred.cacheWrite,0);
  assert.equal(inferred.source,'derived-provider'); assert.equal(inferred.coverage,'complete');
  assert.deepEqual(inferred.observedFields,['input','output','total','cacheRead','cacheWrite']);
  const partial=normalizeDshUsage({inputTokens:5,outputTokens:2});
  assert.equal(partial.cacheRead,null); assert.equal(partial.total,null); assert.equal(partial.coverage,'partial');
  assert.equal(normalizeDshUsage({inputTokens:5,outputTokens:NaN,totalTokens:-1}).output,null);
});

test('a streaming call and its durable settlement produce one terminal record and true token timing',async()=>{
  const f=fixture();f.telemetry.activate();f.telemetry.frame({type:'start',attemptId:'session:1',turn:3,step:2});
  const chunks=[{type:'block-start',index:0,blockType:'reasoning'},{type:'reasoning-delta',index:0,text:'reasoning'},{type:'usage',usage:measured},{type:'finish',reason:{kind:'stop'}}];
  await consume(f.telemetry,chunks);
  f.telemetry.frame({type:'chunk',attemptId:'session:1',time:1050,chunk:{type:'reasoning-delta',text:'reasoning'}});
  f.telemetry.session({type:'assistant/message',seq:6,data:{turn:3,step:2,message:{source:{provider:'observed',model:'observed-model'}},usage:measured,stream:[]}});
  f.at(1200);f.telemetry.frame({type:'end',attemptId:'session:1',outcome:{kind:'committed',seq:6}});
  f.telemetry.session({type:'assistant/message',seq:6,data:{turn:3,step:2,usage:measured}});
  f.telemetry.finish('completed');
  assert.equal(f.calls.length,1); const call=f.calls[0];
  assert.equal(call.id,'dsh:run-a:attempt:session:1'); assert.equal(call.modelId,'observed-model');assert.equal(call.reasoningEffort,'high');
  assert.equal(call.sessionSequence,6);assert.equal(call.timing.scope,'dsh-llm-stream');
  assert.equal(call.usage.total,100);assert.equal(call.status,'completed');
  assert.equal(JSON.stringify(call).includes('reasoning\"'),true);
  assert.equal(JSON.stringify(call).includes('reasoning-delta'),false);
});

test('tool argument output counts for TTFT while control frames do not; TPS uses output not chunk count',async()=>{
  const f=fixture();f.telemetry.activate();f.telemetry.frame({type:'start',attemptId:'session:1',turn:1,step:1});
  for await(const _ of f.telemetry.stream({sessionId:'session',provider:'p',model:'m'},async function*(){
    f.at(1010);yield {type:'block-start',index:0,blockType:'tool-call'};
    f.at(1050);yield {type:'tool-call-delta',index:0,name:'send_message',argumentsDelta:''};
    f.at(1100);yield {type:'tool-call-delta',index:0,argumentsDelta:'{}'};
    f.at(1250);yield {type:'usage',usage:measured};yield {type:'finish',reason:{kind:'tool-calls'}};
  })){}
  f.telemetry.frame({type:'end',attemptId:'session:1',outcome:{kind:'committed',seq:4}});
  assert.equal(f.calls[0].timing.ttftMs,50);assert.equal(f.calls[0].timing.generationMs,200);assert.equal(f.calls[0].timing.tps,100);
});

test('failed and canceled attempts keep reported usage, and restored Agent attempt ids do not collide',async()=>{
  const f=fixture();f.telemetry.activate();
  for(const [index,kind]of ['error','aborted'].entries()){
    const attemptId=`session:${index+1}`; f.telemetry.frame({type:'start',attemptId,turn:1,step:1});
    await consume(f.telemetry,[{type:'usage',usage:measured},{type:'finish',reason:{kind}}]);
    f.telemetry.session({type:'assistant/attempt',seq:index+5,data:{turn:1,step:1,stream:[]}});
    f.telemetry.frame({type:'end',attemptId,outcome:{kind:'committed',seq:index+5}});
  }
  assert.deepEqual(f.calls.map(call=>call.status),['failed','canceled']); assert.deepEqual(f.calls.map(call=>call.usage.total),[100,100]);
  const next=fixture('run-b');next.telemetry.activate();next.telemetry.frame({type:'start',attemptId:'session:1',turn:2,step:1});next.telemetry.finish('failed');
  assert.notEqual(f.calls[0].id,next.calls[0].id);
});

test('compaction streams preserve failures and successful durable summary never bills twice',async()=>{
  const f=fixture();f.telemetry.activate();f.telemetry.session({type:'compaction/start',seq:1,data:{compactionId:'compact',turn:2}});
  await consume(f.telemetry,[{type:'usage',usage:measured},{type:'finish',reason:{kind:'error'}}],{purpose:'compaction',model:'summary-model'});
  await consume(f.telemetry,[{type:'text-delta',text:'summary'},{type:'usage',usage:measured},{type:'finish',reason:{kind:'stop'}}],{purpose:'compaction',model:'summary-model'});
  f.telemetry.session({type:'compaction/summary',seq:2,data:{compactionId:'compact',provider:'observed',model:'summary-model',usage:measured}});
  f.telemetry.session({type:'compaction/end',seq:3,data:{compactionId:'compact'}});
  assert.equal(f.calls.length,2);assert.deepEqual(f.calls.map(call=>call.status),['failed','completed']);
  assert.ok(f.calls.every(call=>call.kind==='compaction'&&call.compactionId==='compact'&&call.modelId==='summary-model'));
});

test('historical and foreign-session reads cannot create or replay current-run accounting',async()=>{
  const f=fixture();const historical={type:'compaction/summary',seq:4,data:{provider:'historical',model:'old',usage:measured}};
  f.telemetry.session(historical);f.telemetry.frame({type:'start',attemptId:'old',turn:1,step:1});
  await consume(f.telemetry,[{type:'usage',usage:measured},{type:'finish',reason:{kind:'stop'}}]);
  assert.equal(f.calls.length,0);f.telemetry.activate();
  await consume(f.telemetry,[{type:'usage',usage:measured},{type:'finish',reason:{kind:'stop'}}],{sessionId:'other'});
  assert.equal(f.calls.length,0);f.telemetry.finish('completed');f.telemetry.session(historical);assert.equal(f.calls.length,0);
});

test('durable-only recovery has unknown dispatch/TTFT and retains a failed usage record without text',()=>{
  const f=fixture();f.telemetry.activate();
  const event={type:'assistant/attempt',seq:10,data:{turn:4,step:1,stream:[{type:'reasoning-chunks',time0:1020,index:0,dt:[10],texts:['','first']},{type:'chunk',time:1100,chunk:{type:'usage',usage:measured}},{type:'chunk',time:1100,chunk:{type:'finish',reason:{kind:'error'}}}]}};
  f.telemetry.session(event);f.telemetry.session(event);
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].status,'failed');assert.equal(f.calls[0].timing.ttftMs,null);assert.ok(Math.abs(f.calls[0].timing.tps-20/0.07)<1e-9);
  assert.equal(JSON.stringify(f.calls[0]).includes('first'),false);
});

test('usage snapshots followed by transport failure or cancellation stay partial without a terminal finish',async()=>{
  for(const canceled of [false,true]){
    const f=fixture(),controller=new AbortController();f.telemetry.activate();f.telemetry.frame({type:'start',attemptId:'session:1',turn:1,step:1});
    try{for await(const _ of f.telemetry.stream({sessionId:'session',provider:'p',model:'m',signal:controller.signal},async function*(){
      yield {type:'usage',usage:measured};if(canceled)controller.abort();throw new Error('isolated partial transport');
    })){} }catch{}
    f.telemetry.frame({type:'end',attemptId:'session:1',outcome:{kind:'abandoned'}});
    assert.equal(f.calls[0].status,canceled?'canceled':'failed');assert.equal(f.calls[0].usage.total,100);assert.equal(f.calls[0].usage.coverage,'partial');
  }
});
