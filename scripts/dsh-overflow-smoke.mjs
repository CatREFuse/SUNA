// Real official DSH against a localhost-only fixture. No user account or messages.
// Runs separately from node:test to avoid DSH/native async-hook teardown conflicts.
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {resolveRuntimeModelDependencies} from '../src/runtime/runtime-dependencies.mjs';
async function sdk(){
  let runtimeDir=process.env.SUNA_TEST_RUNTIME_DIR;
  if(!runtimeDir){try{runtimeDir=JSON.parse(await readFile('.suna-dev/runtime/dsh-selected.json','utf8')).path;}catch(error){if(error.code!=='ENOENT')throw error;}}
  runtimeDir=path.resolve(runtimeDir||'runtime/dsh');
  const dependencies=await resolveRuntimeModelDependencies(runtimeDir);
  return {runtimeDir,...dependencies};
}

const cleanups=[];const t={after:fn=>cleanups.push(fn)};
try{

  const {runtimeDir}=await sdk(),dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-overflow-recovery-'));
  const counts={overflow:0,summary:0,reply:0};let overflowed=false;
  const server=http.createServer(async(req,res)=>{try{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=JSON.parse(Buffer.concat(chunks).toString());
    const last=[...body.messages].reverse().find(message=>message.role==='user'),text=JSON.stringify(last?.content);
    const summary=text?.includes('Output only the checkpoint text');
    const target=body.tools?.length&&text?.includes('trigger-overflow');
    if(target&&!overflowed){overflowed=true;counts.overflow++;res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({id:'overflow-fixture',object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta:{role:'assistant',content:''},finish_reason:'length'}],usage:{prompt_tokens:128000,completion_tokens:0,total_tokens:128000}})+'\n\ndata: [DONE]\n\n');return;}
    res.writeHead(200,{'content-type':'text/event-stream'});const base={id:'isolated-fixture',object:'chat.completion.chunk',created:1,model:body.model};
    const frame=(delta,finish_reason=null)=>res.write(`data: ${JSON.stringify({...base,choices:[{index:0,delta,finish_reason}]})}\n\n`);
    if(summary){counts.summary++;frame({role:'assistant',content:'Earlier fixture turns established a request to continue. No private data.'});frame({},'stop');}
    else if(body.tools?.length){counts.reply++;frame({role:'assistant',tool_calls:[{index:0,id:'call-fixture-'+counts.reply,type:'function',function:{name:'send_message',arguments:JSON.stringify({text:'isolated reply'})}}]});frame({},'tool_calls');}
    else{frame({role:'assistant',content:'Isolated fixture title'});frame({},'stop');}
    res.end('data: [DONE]\n\n');
  }catch(error){res.writeHead(500,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:error.message}}));}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const runtime=createDshRuntime({projectRoot:path.resolve('.'),runtimeDir,dataDir});
  t.after(async()=>{await runtime.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(dataDir,{recursive:true,force:true});});
  await runtime.setModelConfig({provider:'suna-overflow-fixture',model:'fixture',baseURL:`http://127.0.0.1:${server.address().port}/v1`,apiKey:'isolated-fixture-not-a-real-key'});
  let delivered=0;const request={contextId:'isolated-overflow-recovery',prompt:'Use send_message for the requested reply.',tools:{send_message:async()=>{delivered++;return {status:'accepted',task_id:'isolated-fixture'};}},toolDefinitions:[{name:'send_message',description:'Reply',terminate:true}],testMode:true,workspace:path.join(dataDir,'workspace')};
  for(let i=0;i<8;i++)assert.equal((await runtime.run({...request,inputPrompt:`seed-${i} `+'fixture '.repeat(3500)})).status,'completed');
  const events=[];const result=await runtime.run({...request,inputPrompt:'trigger-overflow',onEvent:event=>events.push(event)});
  assert.equal(result.status,'completed');assert.equal(counts.overflow,1);assert.ok(counts.summary>=1,'overflow must invoke actual compaction summarizer');assert.equal(delivered,9);assert.equal(counts.reply,9);
  assert.ok(events.some(event=>JSON.stringify(event).includes('CONTEXT_WINDOW_EXCEEDED')),'provider overflow must be classified by DSH');
  assert.equal(events.some(event=>JSON.stringify(event).includes("reading 'includes'")),false);
  console.log('overflow recovery fixture',JSON.stringify(counts));

}finally{for(const cleanup of cleanups.reverse())await cleanup();}
