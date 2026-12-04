// Real DSH and Client transports against local fixtures; no real account traffic.
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,readFile,rm,writeFile,mkdir} from 'node:fs/promises';
import path from 'node:path';import os from 'node:os';
import {createProviderRegistry} from '../src/models/provider-registry.mjs';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createWorkerClientRequest} from '../src/client/worker-request.mjs';
const selected=JSON.parse(await readFile('.suna-dev/runtime/dsh-selected.json','utf8'));
const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-provider-routing-')),calls=[];
const server=http.createServer(async(req,res)=>{
 const chunks=[];for await(const c of req)chunks.push(c);const body=JSON.parse(Buffer.concat(chunks).toString());
 const actor=body.tools?.length?'agent':'worker';calls.push({key:req.headers.authorization,model:body.model,effort:body.reasoning_effort,actor});
 const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'routing-fixture',object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
 res.writeHead(200,{'content-type':'text/event-stream'});
 if(actor==='agent'){frame({role:'assistant',tool_calls:[{index:0,id:'call-routing',type:'function',function:{name:'send_message',arguments:'{"text":"routing passed"}'}}]});frame({},'tool_calls');}
 else {frame({role:'assistant',content:'routing passed'});frame({},'stop');}res.end('data: [DONE]\n\n');
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const registry=createProviderRegistry({dataDir}),runtime=createDshRuntime({projectRoot:path.resolve('.'),dataDir,runtimeDir:selected.path,registry});
const worker=createWorkerClientRequest({dataDir,runtimeDir:selected.path,registry,getDshProviderConfig:runtime.getClientModelConfig});
const pick=(id,effort)=>({providerId:id,modelId:'shared-model',reasoningEffort:effort});
try{
 for(const id of ['provider-a','provider-b'])await registry.saveProvider({id,name:id,kind:'api-key',baseURL:`http://127.0.0.1:${server.address().port}/v1`,apiKey:id+'-fixture-key',models:[{id:'shared-model',reasoningEfforts:['low','high']}]});
 await registry.saveAssignments({assignments:{conversation:pick('provider-a','low'),tone:pick('provider-a','low'),worker:pick('provider-b','high'),workerOverrides:{diary:pick('provider-a','high')}}});
 let sent=0;
 const request={contextId:'provider-routing',prompt:'Use send_message.',input:'Test routing',testMode:true,workspace:path.join(dataDir,'workspace'),tools:{send_message:async()=>{sent++;return {ok:true};}},toolDefinitions:[{name:'send_message',description:'Reply',terminate:true}]};
 assert.equal((await runtime.run(request)).status,'completed');
 await runtime.configureModelProviders(()=>registry.saveAssignments({assignments:{conversation:pick('provider-b','high')}}));
 assert.equal((await runtime.run({...request,contextId:'provider-routing-b'})).status,'completed');assert.equal(sent,2);
 for(const name of ['tone','emotion_update','diary'])assert.equal((await worker.request({name,messages:[{role:'user',content:'Test routing'}]})).text,'routing passed');
 const agents=calls.filter(c=>c.actor==='agent'),workers=calls.filter(c=>c.actor==='worker');
 assert.deepEqual(agents.map(c=>[c.key,c.effort]),[['Bearer provider-a-fixture-key','low'],['Bearer provider-b-fixture-key','high']]);
 // DSH may make independent title calls, so inspect the final three direct Worker calls.
 assert.deepEqual(workers.slice(-3).map(c=>[c.key,c.effort]),[['Bearer provider-a-fixture-key','low'],['Bearer provider-b-fixture-key','high'],['Bearer provider-a-fixture-key','high']]);
 const evidence={checkedAt:new Date().toISOString(),runtimeVersion:(await runtime.health()).version,pluginVersion:(await runtime.health()).pluginVersion,agentReplies:sent,checks:['two API providers sharing a model keep separate keys','Agent selections pass low/high to real DSH','Tone/default Worker/diary override direct Client requests pass correct keys and depths'],fixtureOnly:true};
 await mkdir('artifacts',{recursive:true});await writeFile('artifacts/provider-routing-smoke.json',JSON.stringify(evidence,null,2));console.log(evidence);
}finally{await runtime.close();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(dataDir,{recursive:true,force:true});}
