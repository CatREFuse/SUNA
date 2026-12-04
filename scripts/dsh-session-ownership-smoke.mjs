// Integration tests run the complete official DSH core against a deterministic
// local OpenAI-compatible fixture. The fixture is test-only, never an app fallback.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdir,readFile,writeFile,readdir,cp} from 'node:fs/promises';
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
const testPlugin=path.join(dataDir,'test-plugin');await cp(path.join(root,'plugins/suna-dsh'),testPlugin,{recursive:true});
const productionIndex=await readFile(path.join(testPlugin,'index.mjs'),'utf8');await writeFile(path.join(testPlugin,'production.mjs'),productionIndex);
await writeFile(path.join(testPlugin,'index.mjs'),`import * as bridge from './production.mjs';
import http from 'node:http';import {writeFile} from 'node:fs/promises';
export const name=bridge.name;export const inject=[...bridge.inject,'sessionController'];
export async function apply(ctx,config){await bridge.apply(ctx,config);
const server=http.createServer(async(req,res)=>{try{const url=new URL(req.url,'http://localhost'),id=url.searchParams.get('id');let value;
if(url.pathname==='/resume'){let handle;try{handle=await ctx.agents.resume({resumeSessionId:id,agentOptions:{provider:'suna-fixture',model:'suna-fixture'}});value={created:true};}catch(error){value={created:false,code:error.code,message:error.message};}finally{await handle?.dispose();}}
if(url.pathname==='/follow'){const abort=new AbortController(),it=ctx.sessionController.follow({address:{kind:'session',sessionId:id}},abort.signal)[Symbol.asyncIterator]();const first=await it.next();const next=it.next().catch(()=>({}));await new Promise(r=>setTimeout(r,300));value={snapshot:first.value?.type,records:first.value?.records?.length,live:!!ctx.agents.get(id)};abort.abort();await next;await it.return();}
res.setHeader('content-type','application/json');res.end(JSON.stringify(value));}catch(e){res.statusCode=500;res.end(JSON.stringify({error:e.message}));}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));await writeFile(${JSON.stringify(path.join(dataDir,'control.json'))},JSON.stringify({port:server.address().port}));ctx.on('dispose',()=>new Promise(r=>{server.close(r);server.closeAllConnections();}));}`);
const runtime=createDshRuntime({projectRoot:appResources,dataDir,runtimeDir:path.resolve(runtimeDirectory || path.join(root,'runtime/dsh')),pluginDir:testPlugin});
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
  const {port}=JSON.parse(await readFile(path.join(dataDir,'control.json'),'utf8'));const control=async(action,id)=>(await fetch(`http://127.0.0.1:${port}/${action}?id=${encodeURIComponent(id)}`)).json();
  const foreign=await control('resume',first.sessionId);assert.equal(foreign.code,'SUNA_SESSION_MANAGED');pass('foreign writer rejected');
  const observed=await control('follow',first.sessionId);assert.equal(observed.snapshot,'snapshot');assert(observed.records>0);assert.equal(observed.live,false);pass('real GUI history read does not retain writer',observed);
  const second=await runtime.run({...request,messages:[{text:'second turn'}]});assert.equal(second.sessionId,first.sessionId);pass('same-process resume after GUI follow');await mkdir(path.join(root,'artifacts'),{recursive:true});await writeFile(path.join(root,'artifacts/dsh-session-ownership-smoke.json'),JSON.stringify({checkedAt:new Date().toISOString(),checks,evidence:'Real DSH core and GUI session controller, isolated home and local model fixture; no real account messages.'},null,2));
}finally{await runtime.stop();fixture.closeAllConnections();await new Promise(resolve=>fixture.close(resolve));}
