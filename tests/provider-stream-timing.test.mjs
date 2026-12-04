import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {observeProviderDelta,safeProviderRequests,startProviderRequest,summarizeProviderRequests} from '../src/runtime/provider-stream-timing.mjs';
import {markHarnessDelta,timingHeaders,tracedStream} from '../plugins/suna-dsh/stream-timing.mjs';

test('provider timing excludes metadata, separates semantic delta types and never captures content',()=>{
  const traces=new Map(), wire=startProviderRequest(traces,randomUUID(),true);
  observeProviderDelta(wire,{type:'response.created',response:{text:'secret'}});
  observeProviderDelta(wire,{type:'response.output_text.delta',delta:''});
  assert.deepEqual(wire.first,{});
  for(const event of [{type:'response.output_item.added',item:{type:'function_call',name:'secret'}},{type:'response.function_call_arguments.delta',delta:'secret'},{type:'response.reasoning_summary_text.delta',delta:'secret'},{type:'response.output_text.delta',delta:'secret'}])observeProviderDelta(wire,event);
  const harness={};
  markHarnessDelta(harness,{type:'tool-call-delta',name:'secret',argumentsDelta:'secret'});
  markHarnessDelta(harness,{type:'text-delta',text:'secret'});
  const safe=safeProviderRequests(summarizeProviderRequests([wire],harness));
  assert(!JSON.stringify(safe).includes('secret'));
  const [row]=safe.providerRequests;
  assert.equal(row.imageBuffered,true);
  assert(row.stages.toolArguments.harnessMs>=row.stages.toolArguments.providerMs);
  assert.equal(row.stages.reasoning.harnessMs,null);
});

test('retry with no prior delta pairs exactly, ambiguous retry deltas remain unattributed',()=>{
  const make=(dispatch,first)=>({dispatched:dispatch,first,bodySent:dispatch+1,status:200,outcome:'completed',imageBuffered:false});
  const first=make(100,{}),second=make(200,{text:202});
  assert.deepEqual(summarizeProviderRequests([first,second],{text:205})[1].stages.text,{providerMs:2,harnessMs:5});
  first.first.text=102;
  const rows=summarizeProviderRequests([first,second],{text:205});
  assert(rows.every(row=>row.stages.text.harnessMs===null));
  assert.equal(rows[1].bodySentOffsetMs,1);
  assert(!('unexpected' in safeProviderRequests([{unexpected:'secret'}]).providerRequests[0]));
});

test('per-stream trace survives async iteration and closes early without crossing concurrent attempts',async()=>{
  const ids=[randomUUID(),randomUUID()], cleaned=[];
  const streams=ids.map(id=>tracedStream(id,async function*(){
    try{await Promise.resolve();yield timingHeaders()['x-suna-stream-trace'];}
    finally{cleaned.push(timingHeaders()['x-suna-stream-trace']);}
  }));
  assert.deepEqual((await Promise.all(streams.map(stream=>stream.next()))).map(item=>item.value),ids);
  await Promise.all(streams.map(stream=>stream.return()));
  assert.deepEqual(cleaned,ids);
  assert.deepEqual(timingHeaders(),{});
});
