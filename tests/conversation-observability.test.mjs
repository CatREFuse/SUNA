import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createConversationObservability,normalizeUsage} from '../src/core/conversation-observability.mjs';
import {createRuntimeUsageTelemetry} from '../plugins/suna-dsh/usage-telemetry.mjs';

const at='2026-10-31T10:00:00.000Z';
const call=(id,patch={})=>({id,category:'client-worker',conversationId:'conversation-a',characterId:'role-a',runId:'run-a',triggerId:'trigger-a',roundId:'trigger-a',modelId:'model-a',providerId:'provider-a',status:'completed',dispatchedAt:at,finishedAt:at,...patch});
const complete=(input,cacheRead,output=10)=>({input,cacheRead,cacheWrite:0,output,source:'provider'});
const fixture=()=>{const db=new DatabaseSync(':memory:');let dev=true;const events=[];return {db,events,setDeveloper:value=>{dev=value;},store:createConversationObservability({db,clock:()=>at,isDeveloper:()=>dev,emit:event=>events.push(event)})};};

test('round selection spans all sources, paginates only that round, and isolates unassigned records',()=>{
 const f=fixture();try{
  f.store.recordCall(call('old',{roundId:'old',triggerId:'old'}));
  for(let i=0;i<3;i++)f.store.recordFunction({id:`new-${i}`,conversationId:'conversation-a',triggerId:'new',status:'failed',name:'dispatch'});
  f.store.recordCall(call('late-old',{roundId:'old',triggerId:'old',finishedAt:'2026-11-08T00:00:00Z'}));
  f.store.recordFunction({id:'unassigned',conversationId:'conversation-a',status:'completed'});
  f.store.recordCall(call('foreign',{conversationId:'conversation-b',roundId:'foreign'}));
  const scope={conversationId:'conversation-a',roundScope:'latest'};
  const runtime=f.store.query({...scope,category:'runtime-loop'});
  assert.equal(runtime.selectedRoundId,'new');assert.equal(runtime.items.length,0);assert.deepEqual(runtime.rounds.map(round=>round.roundId),['new','old']);
  const first=f.store.query({...scope,limit:2}),last=f.store.query({...scope,limit:2,beforeSequence:first.nextBeforeSequence});
  assert.equal(first.hasMore,true);assert.equal(last.hasMore,false);assert.deepEqual([...first.items,...last.items].map(row=>row.id),['new-2','new-1','new-0']);
  const historical=f.store.query({...scope,roundScope:'round',roundId:'old'});assert.deepEqual(historical.items.map(row=>row.id),['late-old','old']);
  assert.equal(first.unassignedCount,1);assert.deepEqual(f.store.query({...scope,roundScope:'unassigned'}).items.map(row=>row.id),['unassigned']);
  assert.equal(f.store.query({conversationId:'empty',roundScope:'latest'}).items.length,0);
  assert.throws(()=>f.store.query({...scope,roundScope:'other'}),TypeError);
  f.setDeveloper(false);assert.throws(()=>f.store.query(scope),{code:'DEVELOPER_MODE_REQUIRED'});
 }finally{f.db.close();}
});

test('an abandoned DSH attempt remains unknown through the ledger and query',()=>{
  const f=fixture();try{
    const collector=createRuntimeUsageTelemetry({runId:'abandoned-run',sessionId:'abandoned-session',provider:'fixture',model:'fixture-model',clock:()=>1000,onCall:record=>f.store.recordCall({...record,conversationId:'conversation-a'})});
    collector.activate();collector.frame({type:'start',attemptId:'abandoned-session:1',turn:1,step:1});
    collector.frame({type:'end',attemptId:'abandoned-session:1',outcome:{kind:'abandoned'}});
    const item=f.store.query({conversationId:'conversation-a'}).items[0];
    assert.equal(item.status,'unknown');assert.equal(item.usage.coverage,'unknown');assert.notEqual(item.status,'failed');
  }finally{f.db.close();}
});

test('unknown counters differ from reported zero and reasoning never adds to total',()=>{
  const unknown=normalizeUsage();assert.equal(unknown.total,null);assert.equal(unknown.coverage,'unknown');
  const zero=normalizeUsage(complete(0,0,0));assert.equal(zero.total,0);assert.equal(zero.coverage,'complete');
  const usage=normalizeUsage({...complete(100,80,30),cacheWrite:20,reasoning:25});assert.equal(usage.total,230);
  assert.equal(normalizeUsage({input:100,output:0,cacheRead:0,cacheWrite:0,observedFields:['input']}).output,null);
  assert.equal(normalizeUsage({outputTokens:3,reasoningTokens:4}).reasoning,null);
  const conflict=normalizeUsage({...complete(100,20),total:1000});assert.equal(conflict.total,null);assert.deepEqual(conflict.issues,['total-mismatch']);assert.equal(normalizeUsage(conflict).total,null);
});

test('SQLite ledger separates scopes and gates every query independently of diagnostic logs',()=>{
  const f=fixture();try{
    f.store.recordCall(call('one',{usage:complete(50,50)}));f.store.recordCall(call('other',{conversationId:'conversation-b',runId:'run-b',usage:complete(1,999)}));
    f.store.recordFunction({id:'sent',conversationId:'conversation-a',kind:'send',name:'send_message',status:'delivered',messageId:'message-a',receiptStatus:'delivered',summary:'已送达',raw:{apiKey:'DO_NOT_STORE'}});
    const rows=f.store.query({conversationId:'conversation-a'});assert.equal(rows.items.length,2);assert.equal(rows.items[0].raw,undefined);assert.equal(rows.items[0].receiptStatus,'delivered');
    assert.equal(f.store.summary({conversationId:'conversation-a'}).worker.calls,1);
    f.setDeveloper(false);assert.throws(()=>f.store.query({conversationId:'conversation-a'}),{code:'DEVELOPER_MODE_REQUIRED'});assert.throws(()=>f.store.summary({conversationId:'conversation-a'}),{code:'DEVELOPER_MODE_REQUIRED'});
    assert.equal(f.events[0].type,'conversation-observability.changed');assert.equal(f.events[0].conversationId,'conversation-a');
  }finally{f.db.close();}
});

test('cache ratios are input-weighted; totals remain partial when one call has missing usage',()=>{
  const f=fixture();try{
    f.store.recordCall(call('one',{usage:complete(50,50)}));f.store.recordCall(call('two',{usage:complete(100,900)}));f.store.recordCall(call('missing',{usage:null}));
    f.store.recordCall(call('runtime',{category:'runtime-loop',usage:complete(20,0)}));
    const result=f.store.summary({conversationId:'conversation-a'});
    assert.equal(result.worker.usage.cacheRate,950/1100);assert.equal(result.worker.usage.total,1120);
    assert.deepEqual(result.worker.usageCoverage,{complete:2,partial:0,unknown:1});assert.deepEqual(result.worker.fieldCoverage.total,{known:2,unknown:1});
    assert.equal(result.runtime.calls,1);assert.equal(result.rounds.length,1);assert.equal(result.rounds[0].worker.calls,3);
  }finally{f.db.close();}
});

test('replay is idempotent, terminal records cannot reprice, and another scope cannot reuse a call id',()=>{
  const f=fixture();try{
    const estimate={amount:1,knownSubtotal:1,currency:'USD',coverage:'complete',status:'complete'};
    f.store.recordCall(call('stable',{usage:complete(100,0),estimate}));f.store.recordCall(call('stable',{usage:complete(900,0),estimate:{...estimate,amount:9}}));
    assert.equal(f.store.summary({conversationId:'conversation-a'}).worker.usage.input,100);
    assert.equal(f.store.query({conversationId:'conversation-a'}).items[0].estimate.amount,1);
    assert.throws(()=>f.store.recordCall(call('stable',{conversationId:'conversation-b'})),{code:'OBSERVABILITY_ID_CONFLICT'});
    f.store.recordCall(call('pending',{status:'running'}));f.store.recordCall(call('pending',{usage:complete(10,0)}));assert.equal(f.store.query({conversationId:'conversation-a'}).items.find(row=>row.id==='pending').usage.input,10);
  }finally{f.db.close();}
});

test('ledger preserves a strict compound configured identity independently of the actual model id',()=>{
  const f=fixture();try{
    f.store.recordCall(call('compound',{modelId:'actual-model',configuredModelId:'official::actual-model',usage:{...complete(10,0),coverage:'partial'}}));
    const item=f.store.query({conversationId:'conversation-a'}).items[0];assert.equal(item.modelId,'actual-model');assert.equal(item.configuredModelId,'official::actual-model');assert.equal(item.usage.coverage,'partial');
    f.store.recordCall(call('oversized',{configuredModelId:'x'.repeat(2049)}));assert.equal(f.store.query({conversationId:'conversation-a'}).items[0].configuredModelId,null);
  }finally{f.db.close();}
});

test('function telemetry only accepts safe summary/check/receipt fields and cursor uses durable sequence',()=>{
  const f=fixture();try{
    for(let i=0;i<4;i++)f.store.recordFunction({id:`function-${i}`,conversationId:'conversation-a',kind:'check',status:'passed',summary:'api_key=VERY_PRIVATE',checks:[{name:'schema',passed:true,raw:'SECRET'}],prompt:'NEVER_PERSIST',args:{password:'SECRET'}});
    const first=f.store.query({conversationId:'conversation-a',limit:2}),second=f.store.query({conversationId:'conversation-a',limit:2,beforeSequence:first.nextBeforeSequence});
    assert.equal(first.hasMore,true);assert.equal(second.hasMore,false);assert.equal(new Set([...first.items,...second.items].map(row=>row.id)).size,4);
    const encoded=JSON.stringify(first);assert.doesNotMatch(encoded,/VERY_PRIVATE|NEVER_PERSIST|password|SECRET/);assert.match(encoded,/已隐藏/);
  }finally{f.db.close();}
});

test('costs preserve multiple currencies and unpriced coverage without zero-filling',()=>{
  const f=fixture();try{
    for(const [id,currency,amount]of [['usd','USD',0.25],['cny','CNY',1.5]])f.store.recordCall(call(id,{usage:complete(0,0),estimate:{amount,knownSubtotal:amount,currency,coverage:'complete',status:'complete'}}));
    f.store.recordCall(call('unpriced',{usage:complete(0,0)}));
    const cost=f.store.summary({conversationId:'conversation-a'}).worker.cost;assert.equal(cost.byCurrency.length,2);assert.equal(cost.unpricedCalls,1);assert.equal(cost.coverage,'partial');assert.equal(cost.byCurrency.find(row=>row.currency==='USD').knownSubtotal,0.25);assert.ok(cost.byCurrency.every(row=>row.amount===null));
  }finally{f.db.close();}
});

test('multiline and long send summaries redact before truncation, including URL userinfo and token queries',()=>{
  const f=fixture();try{
    f.store.recordFunction({id:'summary',conversationId:'conversation-a',kind:'send',status:'delivered',summary:'第一段\n第二段\thttps://user:privatepass@example.invalid/path?access_token=PRIVATE_ACCESS&refresh_token=PRIVATE_REFRESH&api_key=PRIVATE_KEY '+ 'x'.repeat(330)+' api_key='+ 'PREFIX_SECRET'.repeat(100)});
    const item=f.store.query({conversationId:'conversation-a'}).items[0];assert.match(item.summary,/第一段 第二段/);assert.ok(item.summary.length<=500);assert.doesNotMatch(JSON.stringify(item),/privatepass|PRIVATE_ACCESS|PRIVATE_REFRESH|PRIVATE_KEY|PREFIX_SECRET/);assert.match(item.summary,/已隐藏/);
  }finally{f.db.close();}
});

test('JSON quoted keys and values, escaped quotes and quoted query secrets are log-only redacted',()=>{
  const f=fixture();try{
    const samples=['{"api_key":"fixture-secret-json"}', 'tool failed: {"access_token": "fixture-access-json"}', "{'refresh_token': 'fixture-refresh-json'}", '{"apiKey":"fixture-escaped-\\\"-secret"}', 'https://fixture.invalid/?access_token="fixture-query-value"&key=\'fixture-key-value\''];
    for(let index=0;index<samples.length;index++)f.store.recordFunction({id:`quoted-${index}`,conversationId:'conversation-a',kind:'function',status:'failed',summary:samples[index]});
    const rows=f.store.query({conversationId:'conversation-a'});assert.equal(rows.items.length,samples.length);assert.doesNotMatch(JSON.stringify(rows),/fixture-secret-json|fixture-access-json|fixture-refresh-json|fixture-escaped|fixture-query-value|fixture-key-value/);assert.ok(rows.items.every(row=>row.summary.includes('[已隐藏]')));
    assert.ok(samples[0].includes('fixture-secret-json'),'source/business text is untouched');
  }finally{f.db.close();}
});

test('tracking start and first history boundary persist through a real SQLite close/reopen',async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'suna-observability-'));t.after(()=>rm(directory,{recursive:true,force:true}));const filename=path.join(directory,'book.sqlite');
  let db=new DatabaseSync(filename),store=createConversationObservability({db,clock:()=>at,isDeveloper:()=>true});
  store.setHistoryBoundary({conversationId:'new-conversation',hadPriorActivity:false});store.setHistoryBoundary({conversationId:'conversation-a',hadPriorActivity:true});store.recordCall(call('durable',{usage:complete(10,0)}));db.close();
  db=new DatabaseSync(filename);try{
    store=createConversationObservability({db,clock:()=> '2026-11-02T12:00:00.000Z',isDeveloper:()=>true});store.setHistoryBoundary({conversationId:'new-conversation',hadPriorActivity:true});store.setHistoryBoundary({conversationId:'conversation-a',hadPriorActivity:false});
    const prior=store.summary({conversationId:'conversation-a'});assert.equal(prior.trackingStartedAt,at);assert.equal(prior.historyCoverage,'partial');assert.equal(prior.worker.calls,1);
    assert.equal(store.summary({conversationId:'new-conversation'}).historyCoverage,'tracked');assert.equal(store.summary({conversationId:'unknown'}).historyCoverage,'unknown');
  }finally{db.close();}
});

test('provider timing round-trips numeric same-request observations and drops payload fields',()=>{
  const f=fixture();
  try{
    f.store.recordCall(call('wire',{category:'runtime-loop',timing:{providerRequests:[{
      sequence:1,dispatchOffsetMs:0,bodySentOffsetMs:1.23,status:200,outcome:'completed',imageBuffered:false,
      stages:{toolArguments:{providerMs:102.345,harnessMs:103.456,content:'private'},headers:'private'},
      credential:'private',
    }]}}));
    const row=f.store.query({conversationId:'conversation-a'}).items[0].timing.providerRequests[0];
    assert.deepEqual(row,{sequence:1,dispatchOffsetMs:0,bodySentOffsetMs:1.23,status:200,outcome:'completed',imageBuffered:false,stages:{toolArguments:{providerMs:102.345,harnessMs:103.456}}});
  }finally{f.db.close();}
});
