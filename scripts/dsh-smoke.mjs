// Integration tests run the complete official DSH core against a deterministic
// local OpenAI-compatible fixture. The fixture is test-only, never an app fallback.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdir,readFile,writeFile,readdir} from 'node:fs/promises';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const dataDir=path.join(root,'.qa/dsh-integration-'+Date.now());
const requests=[];let hold=false,leakKey=false;const fixtureKey='fixture-key-not-a-real-credential';
const fixture=http.createServer(async(req,res)=>{
  const chunks=[];for await(const b of req)chunks.push(b);const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);
  if(leakKey){res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'Provider rejected '+fixtureKey+' in unstructured response'}}));return;}
  if(hold)return;
  res.writeHead(200,{'content-type':'text/event-stream'});
  const afterTool=body.messages.at(-1)?.role==='tool';
  const base={id:'fixture-'+requests.length,object:'chat.completion.chunk',created:1,model:'suna-fixture'};
  const frame=(delta,finish_reason=null)=>res.write(`data: ${JSON.stringify({...base,choices:[{index:0,delta,finish_reason}]})}\n\n`);
  if(!afterTool){const worker=body.tools?.find(t=>t.function.name==='submit_worker_result');const value=worker?(worker.function.parameters.properties?.text?{text:'a quiet dream'}:{summary:'schema-validated worker result',score:7}):{text:'来自真实 DSH 工具循环的测试消息'};frame({role:'assistant',tool_calls:[{index:0,id:'call_'+requests.length,type:'function',function:{name:worker?'submit_worker_result':'send_message',arguments:JSON.stringify(value)}}]});frame({},'tool_calls');}
  else{frame({role:'assistant',content:'internal completion'});frame({},'stop');}
  res.end('data: [DONE]\n\n');
});
await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
const runtimeDirectory=process.argv[2];
const appResources=path.join(dataDir,'Sandbook.app/Contents/Resources/backend');await mkdir(appResources,{recursive:true});
const runtime=createDshRuntime({projectRoot:appResources,dataDir,runtimeDir:path.resolve(runtimeDirectory || path.join(root,'runtime/dsh')),pluginDir:path.join(root,'plugins/suna-dsh')});
const checks=[];const pass=(name,value=true)=>{checks.push({name,passed:true,value});console.log('PASS '+name);};
try{
  const initial=await runtime.start();assert.match(initial.version,/^0\.2\./);pass('official distribution boot');
  const probe=await runtime.probe();assert.deepEqual(probe.tools,['no_reply','send_message']);pass('real core agent + prompt + tools + persistence',probe);
  const gui=await runtime.openGui();const auth=await fetch(gui,{redirect:'manual'});assert.equal(auth.status,303);const cookie=auth.headers.get('set-cookie').split(';')[0];const clean=new URL(gui);clean.search='';const page=await fetch(clean,{headers:{cookie}});assert.equal(page.status,200);assert.match(await page.text(),/<html/);pass('official GUI authenticated HTML');
  const connection=JSON.parse(await readFile(path.join(dataDir,'dsh-home/suna-bridge/connection.json'),'utf8'));
  assert.equal((await fetch(connection.endpoint+'/health')).status,401);pass('unauthenticated bridge rejected');
  await runtime.setModelConfig({provider:'suna-fixture',model:'suna-fixture',baseURL:`http://127.0.0.1:${fixture.address().port}/v1`,api:'openai-completions',apiKey:fixtureKey});
  const visible=[];
  const request={contextId:'character-a/conversation-a',prompt:'You are 助手. Use send_message to answer.',messages:[{text:'你好'}],tools:{send_message:async args=>{visible.push(args.text);return {ok:true};},no_reply:async()=>({ok:true})}};
  const first=await runtime.run(request);assert.equal(first.status,'completed');assert.equal(first.text,'internal completion');assert.equal(visible.length,1);assert(requests[0].tools.some(t=>t.function.name==='send_message'));assert(!requests[0].tools.some(t=>/bash|exec/.test(t.function.name)));pass('real core model loop + tool callback + internal text separation');
  await runtime.stop();await runtime.start();const second=await runtime.run({...request,messages:[{text:'再次见面'}]});assert.equal(second.sessionId,first.sessionId);assert.equal(visible.length,2);assert(requests.at(-1).messages.some(m=>m.role==='user'&&m.content==='你好'));pass('durable context resumed after process restart');
  const beforeWorkerRequests=requests.length;for(const name of ['tone','memory','dream'])await assert.rejects(runtime.runWorker({name}),{code:'WORKER_CLIENT_REQUIRED'});assert.equal(requests.length,beforeWorkerRequests);pass('LLM workers cannot enter the DSH model loop');
  await runtime.run({...request,contextId:'isolated-agent',workspace:path.join(dataDir,'isolated-workspace'),testMode:true,messages:[{text:'isolated Agent workspace'}]});
  const cacheDir=path.join(dataDir,'dsh-home/storages/session_projcache/sessions');const cached=await Promise.all((await readdir(cacheDir)).map(async name=>JSON.parse(await readFile(path.join(cacheDir,name),'utf8'))));const sessionCwds=cached.map(value=>value.record.identity.cwd);assert(sessionCwds.length>=3);assert(sessionCwds.every(cwd=>[path.join(dataDir,'workspace'),path.join(dataDir,'isolated-workspace')].includes(cwd)));assert(sessionCwds.includes(path.join(dataDir,'workspace')));assert(sessionCwds.includes(path.join(dataDir,'isolated-workspace')));assert.deepEqual(await readdir(appResources,{recursive:true}),[]);pass('process and agent default workspace stays outside app resources; test workspace preserved',{defaultWorkspace:path.join(dataDir,'workspace'),sessionCount:sessionCwds.length,appResourcesUnchanged:true});
  leakKey=true;const errorEvents=[];await assert.rejects(runtime.run({...request,contextId:'redaction',onEvent:event=>errorEvents.push(event)}),error=>{assert(!error.message.includes(fixtureKey));return true;});assert(!JSON.stringify(errorEvents).includes(fixtureKey));leakKey=false;pass('provider raw API key redacted in errors and run events');
  hold=true;const controller=new AbortController();const running=runtime.run({...request,contextId:'cancellation',messages:[{text:'cancel'}],signal:controller.signal});const timer=setTimeout(()=>controller.abort(),450);await assert.rejects(running,/Cancel/i);clearTimeout(timer);pass('active model request cancellation');
  await runtime.stop();assert.equal((await runtime.health()).status,'stopped');pass('owned runtime shutdown');
  await mkdir(path.join(root,'artifacts'),{recursive:true});await writeFile(path.join(root,`artifacts/dsh-smoke${runtimeDirectory?'-updated':''}.json`),JSON.stringify({createdAt:new Date().toISOString(),version:initial.version,platform:process.platform,arch:process.arch,checks,modelEvidence:'Deterministic local protocol fixture through official DSH; no real provider credentials were used.'},null,2));
}finally{await runtime.stop();fixture.closeAllConnections();await new Promise(resolve=>fixture.close(resolve));}
