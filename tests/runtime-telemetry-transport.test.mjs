import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {normalizePricing,estimateCall} from '../src/models/model-pricing.mjs';
import {normalizeDshUsage} from '../plugins/suna-dsh/usage-telemetry.mjs';
import {createConversationObservability} from '../src/core/conversation-observability.mjs';
import {DatabaseSync} from 'node:sqlite';

async function fixture(t,{failed=false}={}){
  const root=await mkdtemp(path.join(os.tmpdir(),'suna-telemetry-transport-'));
  const price=(modelId,inputPer1M,outputPer1M)=>normalizePricing({modelId,basis:'custom',currency:'USD',inputPer1M,cacheReadPer1M:0.1,cacheWritePer1M:{'30m':2.5,'12h':5},outputPer1M,serviceTier:'standard',cacheWriteDefaultTTL:'30m'});
  const provider={id:'configured-dsh',kind:'dsh',models:[{id:'official::actual',upstreamProvider:'official',upstreamModel:'actual',pricing:price('official::actual',2,10)},{id:'official::summary',upstreamProvider:'official',upstreamModel:'summary',pricing:price('official::summary',1,3)}]};
  const base={category:'runtime-loop',kind:'model',sessionId:'session',status:'completed',upstreamProvider:'official',modelId:'actual',reasoningEffort:'high',usage:normalizeDshUsage({inputTokens:20,outputTokens:10,totalTokens:30}),timing:{ttftMs:5,generationMs:10,totalMs:15,tps:1000,scope:'dsh-llm-stream'}};
  const calls=[{...base,id:'call-main',raw:{apiKey:'must-not-cross'}},{...base,id:'call-summary',kind:'compaction',modelId:'summary'},{...base,id:'call-unconfigured',upstreamProvider:'foreign',modelId:'actual'}];
  let polls=0;
  const server=http.createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer telemetry-test-private-token');res.setHeader('content-type','application/json');
    if(req.url==='/health'){res.end(JSON.stringify({ok:true,pluginVersion:'0.3.8',apiVersion:1}));return;}
    if(req.url==='/runs'){for await(const _ of req){}res.end(JSON.stringify({id:'fixture-run'}));return;}
    if(req.url.startsWith('/runs/fixture-run/cancel')){res.end('{}');return;}
    if(req.url.startsWith('/runs/fixture-run?')){
      polls++;provider.models[0].pricing.inputPer1M=999;
      res.end(JSON.stringify({status:polls===1?'running':failed?'failed':'completed',settled:polls!==1,error:failed?'fixture failed':null,sessionId:'session',text:'',events:[{sequence:1,type:'model-call',call:calls[0],raw:'must-not-cross'}],modelCalls:polls===1?[calls[0]]:calls}));return;
    }
    res.statusCode=404;res.end('{}');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const discovery=path.join(root,'connection.json');await writeFile(discovery,JSON.stringify({endpoint:`http://127.0.0.1:${server.address().port}`,token:'telemetry-test-private-token',pid:process.pid}));
  const registry={internalState:async()=>({providers:[provider]}),resolve:async()=>({provider,model:provider.models[0],selection:{providerId:provider.id,modelId:provider.models[0].id,reasoningEffort:'high'}})};
  const runtime=createDshRuntime({dataDir:path.join(root,'client'),registry});
  t.after(async()=>{await runtime.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true});});
  await runtime.connectExternal({discoveryFile:discovery});return {runtime};
}

test('transport deduplicates stream/final replay, recovers truncated events and freezes exact route prices',async t=>{
  const f=await fixture(t),events=[];const result=await f.runtime.run({contextId:'context',input:'isolated',onEvent:event=>events.push(event)});
  assert.deepEqual(events.filter(event=>event.type==='model-call').map(event=>event.call.id),['call-main','call-summary','call-unconfigured']);
  assert.equal(result.modelCalls.length,3);const [main,summary,unknown]=result.modelCalls;
  assert.equal(main.providerId,'configured-dsh');assert.equal(main.pricingSnapshot.inputPer1M,2);
  assert.equal(summary.pricingSnapshot.inputPer1M,1);assert.equal(unknown.providerId,null);assert.equal(unknown.pricingSnapshot,null);
  assert.equal(JSON.stringify(result).includes('must-not-cross'),false);assert.equal(JSON.stringify(events).includes('must-not-cross'),false);
});

test('runtime exact compound-model binding and proven zero caches produce a complete custom price estimate',async t=>{
  const f=await fixture(t),result=await f.runtime.run({contextId:'pricing-context',input:'isolated'});
  const [main,summary,foreign]=result.modelCalls;
  assert.equal(main.modelId,'actual');assert.equal(main.configuredModelId,'official::actual');assert.equal(main.pricingSnapshot.modelId,'official::actual');
  assert.equal(summary.modelId,'summary');assert.equal(summary.configuredModelId,'official::summary');assert.equal(foreign.configuredModelId,null);
  const estimate=record=>estimateCall({usage:record.usage,pricing:record.pricingSnapshot,providerKind:record.providerKind,modelId:record.configuredModelId??record.modelId});
  assert.equal(estimate(main).status,'complete');assert.equal(estimate(main).amount,0.00014);assert.equal(estimate(summary).amount,0.00005);
  assert.equal(estimate(foreign).status,'unconfigured');
  assert.equal(estimateCall({usage:main.usage,pricing:main.pricingSnapshot,providerKind:main.providerKind,modelId:main.modelId}).status,'unconfigured','without the trusted registry binding the compound price must remain rejected');
  const partial=estimate({...main,usage:{...main.usage,coverage:'partial'}});assert.equal(partial.status,'partial');assert.equal(partial.amount,null);assert.equal(partial.knownSubtotal,0.00014);
  assert.equal(main.pricingSnapshot.unitTokens,1000000,'runtime numeric redaction must retain the normalized price unit');
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());const ledger=createConversationObservability({db,isDeveloper:()=>true});
  ledger.recordCall({...main,conversationId:'isolated-ledger',estimate:estimate(main)});
  const saved=ledger.query({conversationId:'isolated-ledger'}).items[0];
  assert.equal(saved.configuredModelId,'official::actual');assert.equal(saved.modelId,'actual');assert.equal(saved.usage.cacheWrite,0);assert.equal(saved.usage.coverage,'complete');
  assert.equal(saved.estimate.status,'complete');assert.equal(saved.estimate.amount,0.00014);assert.equal(saved.pricingSnapshot.modelId,'official::actual');
});

test('failed transport result preserves all finalized model attempts on the thrown error',async t=>{
  const f=await fixture(t,{failed:true}),events=[];
  await assert.rejects(f.runtime.run({contextId:'failed-context',input:'isolated',onEvent:event=>events.push(event)}),error=>{
    assert.equal(error.modelCalls.length,3);assert.equal(error.modelCalls[0].usage.total,30);return /fixture failed/.test(error.message);
  });
  assert.equal(events.filter(event=>event.type==='model-call').length,3);
});
