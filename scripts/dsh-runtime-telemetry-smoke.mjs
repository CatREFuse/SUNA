// Actual official DSH, temporary home/workspace, localhost protocol fixture.
// This proves collector integration, never real-provider billing or account QA.
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,readFile,writeFile,mkdir,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const runtimeDir=path.resolve(process.argv[2] || 'runtime/dsh');
const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-runtime-telemetry-'));
const counters={overflow:0,summary:0,reply:0}; let overflowed=false;
const fixture=http.createServer(async(req,res)=>{try{
  const buffers=[];for await(const value of req)buffers.push(value);const body=JSON.parse(Buffer.concat(buffers).toString());
  const text=JSON.stringify(body.messages);
  const summary=text?.includes('Output only the checkpoint text');
  res.writeHead(200,{'content-type':'text/event-stream'});
  const base={id:'isolated-telemetry',object:'chat.completion.chunk',created:1,model:body.model};
  const frame=(delta,finish_reason=null,usage)=>{if(!res.destroyed)res.write(`data: ${JSON.stringify({...base,choices:[{index:0,delta,finish_reason}],...(usage?{usage}:{})})}\n\n`);};
  if(body.tools?.length&&text?.includes('trigger-overflow')&&!overflowed){overflowed=true;counters.overflow++;frame({role:'assistant',content:''},'length',{prompt_tokens:128000,completion_tokens:0,total_tokens:128000});res.end('data: [DONE]\n\n');return;}
  await wait(15);
  if(text?.includes('cancel-stream')){frame({role:'assistant',content:'isolated partial prefix'});await wait(800);frame({},'stop');res.end('data: [DONE]\n\n');return;}
  if(summary){counters.summary++;frame({role:'assistant',content:'Fixture history: earlier turns requested a short reply. No private data.'});}
  else if(body.tools?.length){counters.reply++;frame({role:'assistant',tool_calls:[{index:0,id:'call-fixture-'+counters.reply,type:'function',function:{name:'send_message',arguments:JSON.stringify({text:'isolated reply'})}}]});}
  else frame({role:'assistant',content:'isolated title'});
  await wait(15);
  frame({},summary||!body.tools?.length?'stop':'tool_calls',text?.includes('usage-absent')?undefined:{prompt_tokens:120,completion_tokens:20,total_tokens:140,prompt_tokens_details:{cached_tokens:40},completion_tokens_details:{reasoning_tokens:5}});
  res.end('data: [DONE]\n\n');
}catch(error){if(!res.headersSent)res.writeHead(500);res.end(JSON.stringify({error:{message:error.message}}));}});
await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
const runtime=createDshRuntime({projectRoot:path.resolve('.'),runtimeDir,dataDir});
const checks=[],pass=(name,value)=>{checks.push({name,passed:true,value});console.log('PASS '+name);};
try{
  await runtime.setModelConfig({provider:'suna-telemetry-fixture',model:'fixture',baseURL:`http://127.0.0.1:${fixture.address().port}/v1`,apiKey:'local-protocol-fixture'});
  const health=await runtime.health();let delivered=0;
  const request={contextId:'isolated-runtime-telemetry',prompt:'Use send_message for the requested reply.',tools:{send_message:async()=>{delivered++;return {status:'accepted'};}},toolDefinitions:[{name:'send_message',terminate:true}],testMode:true,workspace:path.join(dataDir,'workspace')};
  const events=[];const first=await runtime.run({...request,input:'normal',onEvent:event=>events.push(event)});
  const calls=first.modelCalls.filter(call=>call.kind==='model'&&!call.stage);assert.equal(calls.length,1,JSON.stringify(first.modelCalls));assert.equal(calls[0].usage.input,80);assert.equal(calls[0].usage.cacheRead,40);assert.equal(calls[0].usage.total,140);
  assert.ok(calls[0].timing.ttftMs>=0);assert.ok(calls[0].timing.generationMs>0);assert.ok(calls[0].timing.tps>0);assert.equal(calls[0].timing.scope,'dsh-llm-stream');
  assert.equal(events.filter(event=>event.type==='model-call').length,first.modelCalls.length);pass('live plus final accounting is unique, disjoint, timed',calls[0]);
  const second=await runtime.run({...request,input:'same session restored'});assert.equal(second.sessionId,first.sessionId);assert.notEqual(second.modelCalls[0].id,first.modelCalls[0].id);pass('resumed lifecycle cannot reuse a billed attempt id');
  const absent=await runtime.run({...request,contextId:'isolated-absent',input:'usage-absent'});const absentMain=absent.modelCalls.find(call=>call.attemptId);assert.equal(absentMain.usage.total,null,JSON.stringify(absent.modelCalls));assert.equal(absentMain.usage.coverage,'unknown');pass('missing provider usage remains unknown');
  for(let index=0;index<8;index++)await runtime.run({...request,input:`seed-${index} `+'fixture '.repeat(3500)});
  const recovered=await runtime.run({...request,input:'trigger-overflow'});assert.equal(counters.overflow,1);assert.ok(counters.summary>=1);
  const failed=recovered.modelCalls.filter(call=>call.status==='failed'),compactions=recovered.modelCalls.filter(call=>call.kind==='compaction');
  assert.equal(failed.length,1);assert.equal(failed[0].usage.total,128000);assert.equal(compactions.length,counters.summary);assert.ok(compactions.every(call=>call.usage.total===140));
  assert.equal(new Set(recovered.modelCalls.map(call=>call.id)).size,recovered.modelCalls.length);pass('failed overflow, compaction and successful retry all count once',{calls:recovered.modelCalls.map(call=>({id:call.id,kind:call.kind,status:call.status,total:call.usage.total})),counters});
  const controller=new AbortController();let canceled;
  try{await runtime.run({...request,contextId:'isolated-cancel',input:'cancel-stream',signal:controller.signal,onEvent:event=>{if(event.type==='stream'&&event.chunk.type==='text-delta')controller.abort();}});}catch(error){canceled=error;}
  assert.ok(canceled);assert.ok(canceled.modelCalls?.some(call=>call.status==='canceled'));assert.ok(canceled.modelCalls.filter(call=>call.status==='canceled').every(call=>call.usage.total===null));pass('canceled live attempt is retained without fabricated usage');
  const post=await runtime.run({...request,input:'after canceled foreign session'});assert.equal(post.modelCalls.length,1);assert.ok(post.modelCalls.every(call=>call.sessionId===first.sessionId));pass('canceled foreign context does not leak accounting');
  const hashes={};for(const filename of ['plugins/suna-dsh/index.mjs','plugins/suna-dsh/usage-telemetry.mjs','src/runtime/dsh-runtime.mjs'])hashes[filename]=createHash('sha256').update(await readFile(filename)).digest('hex');
  const manifest=JSON.parse(await readFile(path.join(runtimeDir,'manifest.json'),'utf8'));
  await mkdir('artifacts',{recursive:true});await writeFile(`artifacts/runtime-telemetry-${manifest.version}.json`,JSON.stringify({createdAt:new Date().toISOString(),runtimeVersion:manifest.version,bridgeVersion:health.pluginVersion,hashes,checks,evidence:'Local protocol fixture through official DSH; no real provider, account, QQ, or production configuration used.'},null,2));
}finally{await runtime.close();fixture.closeAllConnections();await new Promise(resolve=>fixture.close(resolve));await rm(dataDir,{recursive:true,force:true});}
