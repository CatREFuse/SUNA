import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {createBookServer} from '../src/server.mjs';
import {DatabaseSync} from 'node:sqlite';

function modelCall(patch={}) {
  return {id:'attempt-one',category:'runtime-loop',conversationId:'forged-scope',characterId:'forged-role',status:'completed',stage:'model',providerId:'fixture',providerKind:'api-key',modelId:'fixture-model',reasoningEffort:'low',
    usage:{input:10,cacheRead:30,cacheWrite:0,output:5,total:45,source:'provider'},
    timing:{ttftMs:20,generationMs:100,totalMs:120,tps:50,scope:'isolated-fixture'},
    estimate:{amount:0.01,knownSubtotal:0.01,currency:'USD',status:'complete',coverage:'complete',basis:'custom',basisLabel:'API 参考估算',billingMode:'api-estimate'},...patch};
}
function fixtureRuntime({fail=false,callPatch={}}={}) {
  return {async health(){return {ok:true,status:'running',mode:'external'};},async getModelConfig(){return {model:'fixture-model'};},async close(){},
    async run(input){
      const call=modelCall({...(fail?{status:'failed'}:{}),...callPatch});
      input.onEvent?.({type:'model-call',call});input.onEvent?.({type:'model-call',call});
      if(fail)throw Object.assign(new Error('isolated failure'),{code:'FIXTURE_FAILURE',modelCalls:[call]});
      await input.tools.send_message({content:'已发送合成信息\n第二行 Bearer fixture-secret-abcdefgh'});
      return {sessionId:'fixture-session',modelCalls:[call]};
    }};
}
async function directory(t){const root=await mkdtemp(path.join(tmpdir(),'suna-conversation-integration-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}

test('Book binds call scope, keeps one charge across replay/result, and persists actual send summaries',async t=>{
  const root=await directory(t);let book=createBookService({dataDir:root,runtime:fixtureRuntime(),testMode:true});
  t.after(()=>book.close());book.setSettings({developerMode:true,toneEnabled:false});
  const result=await book.sendMessage({conversationId:'welcome',text:'isolated input'});
  assert.equal(result.runs[0].status,'completed');
  const dto=book.getConversationObservability({conversationId:'welcome'});
  assert.equal(dto.summary.runtime.calls,1);assert.equal(dto.summary.runtime.usage.total,45);assert.equal(dto.summary.runtime.usage.cacheRate,0.75);
  assert.equal(dto.summary.historyCoverage,'tracked');assert.equal(dto.summary.rounds[0].roundId,result.message.id);
  assert.ok(dto.items.every(item=>item.conversationId==='welcome'));
  const sent=dto.items.find(item=>item.kind==='send'&&item.receiptStatus==='delivered');
  assert.match(sent.summary,/已发送合成信息 第二行/);assert.doesNotMatch(JSON.stringify(dto),/fixture-secret|forged-scope|forged-role/);
  const person=book.createCharacter({name:'其他角色'}),other=book.createConversation({participantIds:[person.id]});
  await book.sendMessage({conversationId:other.id,text:'another isolated input'});
  assert.equal(book.getConversationObservability({conversationId:other.id}).summary.runtime.calls,1);
  assert.equal(book.getConversationObservability({conversationId:'welcome'}).summary.runtime.calls,1);
  const started=dto.summary.trackingStartedAt;await book.close();
  book=createBookService({dataDir:root,runtime:fixtureRuntime(),testMode:true});
  const reopened=book.getConversationObservability({conversationId:'welcome'});
  assert.equal(reopened.summary.runtime.calls,1);assert.equal(reopened.summary.trackingStartedAt,started);assert.equal(reopened.summary.historyCoverage,'tracked');
  book.setSettings({developerMode:false});assert.throws(()=>book.getConversationObservability({conversationId:'welcome'}),{code:'DEVELOPER_MODE_REQUIRED'});
});

test('a failed Runtime attempt remains billed once through streamed and thrown settlement paths',async t=>{
  const root=await directory(t),book=createBookService({dataDir:root,runtime:fixtureRuntime({fail:true}),testMode:true});t.after(()=>book.close());
  book.setSettings({developerMode:true,toneEnabled:false});const result=await book.sendMessage({conversationId:'welcome',text:'fail without external transmission'});
  assert.equal(result.runs[0].status,'failed');const dto=book.getConversationObservability({conversationId:'welcome'});
  assert.equal(dto.summary.runtime.calls,1);assert.equal(dto.summary.runtime.cost.byCurrency[0].amount,0.01);assert.equal(dto.items.find(item=>item.category==='runtime-loop').status,'failed');
});

test('Book estimates a frozen, explicitly mapped compound-model snapshot when no estimate is supplied',async t=>{
  const root=await directory(t),pricing={schemaVersion:1,modelId:'fixture::fixture-model',currency:'USD',unitTokens:1000000,inputPer1M:1,cacheReadPer1M:0,cacheWritePer1M:{'30m':0,'12h':0},outputPer1M:2,serviceTier:'standard',cacheWriteDefaultTTL:'30m',basis:'custom',origin:'custom'};
  const book=createBookService({dataDir:root,runtime:fixtureRuntime({callPatch:{estimate:undefined,configuredModelId:'fixture::fixture-model',pricingSnapshot:pricing}}),testMode:true});t.after(()=>book.close());
  book.setSettings({developerMode:true,toneEnabled:false});await book.sendMessage({conversationId:'welcome',text:'no precomputed charge'});
  const dto=book.getConversationObservability({conversationId:'welcome'}),call=dto.items.find(item=>item.category==='runtime-loop');
  assert.equal(dto.summary.runtime.cost.byCurrency[0].amount,0.00002);assert.equal(call.estimate.status,'complete');
  assert.equal(call.modelId,'fixture-model');assert.equal(call.configuredModelId,'fixture::fixture-model');assert.equal(call.pricingSnapshot.modelId,'fixture::fixture-model');assert.equal(call.pricingSnapshot.unitTokens,1000000);
});

test('a diagnostic-ledger failure cannot turn an already published message into a failed or duplicate send',async t=>{
  const root=await directory(t),book=createBookService({dataDir:root,runtime:fixtureRuntime(),testMode:true});t.after(()=>book.close());
  book.setSettings({developerMode:true,toneEnabled:false});
  const fault=new DatabaseSync(path.join(root,'book.sqlite'));
  fault.exec("CREATE TRIGGER fixture_reject_function_telemetry BEFORE INSERT ON conversation_telemetry WHEN NEW.category='client-function' BEGIN SELECT RAISE(FAIL,'isolated telemetry failure'); END;");fault.close();
  const result=await book.sendMessage({conversationId:'welcome',text:'send remains authoritative'});
  assert.equal(result.runs[0].status,'completed');assert.equal(book.snapshot().messages.filter(message=>message.role==='assistant').length,1);
  assert.ok(book.getLogs().some(entry=>entry.event==='observability.failed'));
});

test('HTTP conversation observability is developer-only and numeric usage survives redaction boundaries',async t=>{
  const root=await directory(t);await mkdir(path.join(root,'dist'));await writeFile(path.join(root,'dist/index.html'),'<title>isolated test</title>');
  const app=await createBookServer({projectRoot:root,dataDir:path.join(root,'data'),port:0,runtime:fixtureRuntime()});t.after(()=>app.close());
  const endpoint=app.url+'/api/developer/conversations/welcome/observability';
  const usageEndpoint=app.url+'/api/developer/conversations/welcome/usage';assert.equal((await fetch(usageEndpoint)).status,403);
  assert.equal((await fetch(endpoint)).status,403);
  app.book.setSettings({developerMode:true,toneEnabled:false});await app.book.sendMessage({conversationId:'welcome',text:'HTTP fixture only'});
  const usage=await (await fetch(usageEndpoint+'?range=all')).json();assert.equal(usage.requests,1);assert.equal(usage.runtime.usage.total,45);assert.equal(usage.rounds.length,1);
  const response=await fetch(endpoint);assert.equal(response.status,200);const dto=await response.json();assert.equal(dto.summary.runtime.usage.total,45);
  const latest=await (await fetch(endpoint+'?roundScope=latest&limit=1')).json();assert.equal(latest.rounds.length,1);assert.equal(latest.selectedRoundId,dto.summary.rounds[0].roundId);assert.ok(latest.items.every(item=>(item.roundId??item.triggerId)===latest.selectedRoundId));
  const fixed=await (await fetch(endpoint+'?roundScope=round&roundId='+encodeURIComponent(latest.selectedRoundId))).json();assert.equal(fixed.selectedRoundId,latest.selectedRoundId);assert.ok(fixed.items.every(item=>(item.roundId??item.triggerId)===latest.selectedRoundId));assert.equal(fixed.summary.runtime.usage.total,45);
  assert.equal((await fetch(endpoint+'?category=runtime-loop&limit=1')).status,200);
  assert.equal((await fetch(app.url+'/api/developer/conversations/missing/observability')).status,404);
  app.book.setSettings({developerMode:false});assert.equal((await fetch(usageEndpoint)).status,403);assert.equal((await fetch(endpoint)).status,403);
  assert.equal((await fetch(endpoint+'?roundScope=latest')).status,403);
  assert.equal((await fetch(app.url+'/api/developer/diagnostics')).status,403);
});

test('an existing SSE connection respects developer flips and only receives telemetry invalidation scopes',async t=>{
  const root=await directory(t);await mkdir(path.join(root,'dist'));await writeFile(path.join(root,'dist/index.html'),'<title>isolated SSE</title>');
  const app=await createBookServer({projectRoot:root,dataDir:path.join(root,'data'),port:0,runtime:fixtureRuntime()});t.after(()=>app.close());app.book.setSettings({toneEnabled:false});
  const group=app.book.createConversation({kind:'group',participantIds:['aiko']});
  const abort=new AbortController(),response=await fetch(app.url+'/api/events',{signal:AbortSignal.any([abort.signal,AbortSignal.timeout(10000)])}),reader=response.body.getReader(),decoder=new TextDecoder();
  t.after(async()=>{abort.abort();await reader.cancel().catch(()=>{});});const events=[];let pending='';
  async function readUntil(predicate){while(!predicate()){
    const {value,done}=await reader.read();assert.equal(done,false);pending+=decoder.decode(value,{stream:true});let boundary;
    while((boundary=pending.indexOf('\n\n'))!==-1){const chunk=pending.slice(0,boundary);pending=pending.slice(boundary+2);for(const line of chunk.split('\n'))if(line.startsWith('data: '))events.push(JSON.parse(line.slice(6)));}
  }}
  await readUntil(()=>events.some(event=>event.type==='connected'));
  await app.book.sendMessage({conversationId:group.id,mentionIds:['aiko'],text:'developer disabled'});app.book.createCharacter({name:'barrier off'});
  await readUntil(()=>events.filter(event=>event.type==='characters.changed').length===1);
  assert.equal(events.some(event=>event.type==='conversation-observability.changed'),false);
  app.book.setSettings({developerMode:true});await app.book.sendMessage({conversationId:group.id,mentionIds:['aiko'],text:'developer enabled'});app.book.createCharacter({name:'barrier on'});
  await readUntil(()=>events.filter(event=>event.type==='characters.changed').length===2);
  const notifications=events.filter(event=>event.type==='conversation-observability.changed');assert.ok(notifications.length>0);assert.ok(notifications.every(event=>event.conversationId===group.id&&Object.keys(event).sort().join(',')==='conversationId,type'));
  app.book.setSettings({developerMode:false});await app.book.sendMessage({conversationId:group.id,mentionIds:['aiko'],text:'developer disabled again'});app.book.createCharacter({name:'barrier off again'});
  await readUntil(()=>events.filter(event=>event.type==='characters.changed').length===3);
  assert.equal(events.filter(event=>event.type==='conversation-observability.changed').length,notifications.length);
});
