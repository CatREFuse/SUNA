// Integration tests run the complete official DSH core against a deterministic
// local OpenAI-compatible fixture. The fixture is test-only, never an app fallback.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {mkdir,readFile,writeFile,mkdtemp,realpath,rm,stat,cp} from 'node:fs/promises';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const dataDir=await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-dsh-workspaces-')));
const runtimeSource=path.resolve(process.argv[2] || path.join(root,'runtime/dsh'));
const reportPath=path.resolve(process.argv[3] || path.join(root,'artifacts/dsh-workspaces-smoke.json'));
const checks=[];const pass=(name,value=true)=>{checks.push({name,passed:true,value});console.log('PASS '+name);};
const report={checkedAt:new Date().toISOString(),passed:false,runtimeVersion:null,pluginVersion:null,runtimeSource,temporaryDataRemoved:false,checks,evidence:'Real DSH core and GUI session controller, isolated home and local model fixture; no real account messages.'};
let runtime;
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
try{
  report.pluginVersion=JSON.parse(await readFile(path.join(root,'plugins/suna-dsh/package.json'),'utf8')).version;
  report.runtimeVersion=JSON.parse(await readFile(path.join(runtimeSource,'manifest.json'),'utf8')).version ?? null;
  await new Promise((resolve,reject)=>{fixture.once('error',reject);fixture.listen(0,'127.0.0.1',()=>{fixture.off('error',reject);resolve();});});
const appResources=path.join(dataDir,'Sandbook.app/Contents/Resources/backend');await mkdir(appResources,{recursive:true});
const testPlugin=path.join(dataDir,'test-plugin');await cp(path.join(root,'plugins/suna-dsh'),testPlugin,{recursive:true});
const productionIndex=await readFile(path.join(testPlugin,'index.mjs'),'utf8');await writeFile(path.join(testPlugin,'production.mjs'),productionIndex);
await writeFile(path.join(testPlugin,'index.mjs'),`import * as bridge from './production.mjs';
import http from 'node:http';import {writeFile} from 'node:fs/promises';
export const name=bridge.name;export const inject=[...bridge.inject,'sessionController','workspaceRegistry'];
export async function apply(ctx,config){await bridge.apply(ctx,config);
const server=http.createServer(async(req,res)=>{try{const url=new URL(req.url,'http://localhost'),id=url.searchParams.get('id');let value;
if(url.pathname==='/workspaces'){value={items:ctx.workspaceRegistry.list().map(w=>({id:w.id,title:w.title,path:w.path,sessionIds:[...w.sessionIds]}))};}
if(url.pathname==='/detach'){for(const w of ctx.workspaceRegistry.list())if(w.sessionIds.includes(id))await w.detachSession(id);value={ok:true};}
if(url.pathname==='/resume'){let handle;try{handle=await ctx.agents.resume({resumeSessionId:id,agentOptions:{provider:'suna-fixture',model:'suna-fixture'}});value={created:true};}catch(error){value={created:false,code:error.code,message:error.message};}finally{await handle?.dispose();}}
if(url.pathname==='/follow'){const abort=new AbortController(),it=ctx.sessionController.follow({address:{kind:'session',sessionId:id}},abort.signal)[Symbol.asyncIterator]();const first=await it.next();const next=it.next().catch(()=>({}));await new Promise(r=>setTimeout(r,300));value={snapshot:first.value?.type,records:first.value?.records?.length,live:!!ctx.agents.get(id)};abort.abort();await next;await it.return();}
res.setHeader('content-type','application/json');res.end(JSON.stringify(value));}catch(e){res.statusCode=500;res.end(JSON.stringify({error:e.message}));}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));await writeFile(${JSON.stringify(path.join(dataDir,'control.json'))},JSON.stringify({port:server.address().port}));ctx.on('dispose',()=>new Promise(r=>{server.close(r);server.closeAllConnections();}));}`);
runtime=createDshRuntime({projectRoot:appResources,dataDir,runtimeDir:runtimeSource,pluginDir:testPlugin});
const initial=await runtime.start();report.runtimeVersion=initial.version;report.pluginVersion=initial.pluginVersion ?? report.pluginVersion;assert.match(initial.version,/^0\.2\./);pass('official distribution boot');
  const probe=await runtime.probe();assert.deepEqual(probe.tools,['no_reply','send_message']);pass('real core agent + prompt + tools + persistence',probe);
  const gui=await runtime.openGui();const auth=await fetch(gui,{redirect:'manual'});assert.equal(auth.status,303);const cookie=auth.headers.get('set-cookie').split(';')[0];const clean=new URL(gui);clean.search='';const page=await fetch(clean,{headers:{cookie}});assert.equal(page.status,200);assert.match(await page.text(),/<html/);pass('official GUI authenticated HTML');
  const connection=JSON.parse(await readFile(path.join(dataDir,'dsh-home/suna-bridge/connection.json'),'utf8'));
  assert.equal((await fetch(connection.endpoint+'/health')).status,401);pass('unauthenticated bridge rejected');
  await runtime.setModelConfig({provider:'suna-fixture',model:'suna-fixture',baseURL:`http://127.0.0.1:${fixture.address().port}/v1`,api:'openai-completions',apiKey:fixtureKey});
  const visible=[];
  const workspaceA=path.join(dataDir,'roles/a/workbench'),workspaceB=path.join(dataDir,'roles/b/workbench');await mkdir(workspaceA,{recursive:true});await mkdir(workspaceB,{recursive:true});
  const request={workspace:workspaceA,character:{id:'a',name:'助手'},contextId:'character-a/conversation-a',prompt:'You are 助手. Use send_message to answer.',messages:[{text:'你好'}],tools:{send_message:async args=>{visible.push(args.text);return {ok:true};},no_reply:async()=>({ok:true})}};
  const first=await runtime.run(request);assert.equal(first.status,'completed');assert.equal(first.text,'internal completion');assert.equal(visible.length,1);assert(requests[0].tools.some(t=>t.function.name==='send_message'));assert(!requests[0].tools.some(t=>/bash|exec/.test(t.function.name)));pass('real core model loop + tool callback + internal text separation');
  const {port}=JSON.parse(await readFile(path.join(dataDir,'control.json'),'utf8'));const control=async(action,id)=>(await fetch(`http://127.0.0.1:${port}/${action}?id=${encodeURIComponent(id)}`)).json();
  const foreign=await control('resume',first.sessionId);assert.equal(foreign.code,'SUNA_SESSION_MANAGED');pass('foreign writer rejected');
  const observed=await control('follow',first.sessionId);assert.equal(observed.snapshot,'snapshot');assert(observed.records>0);assert.equal(observed.live,false);pass('real GUI history read does not retain writer',observed);
  await control('detach',first.sessionId);
  const specs=[{cwd:workspaceA,title:'助手-workbench'},{cwd:workspaceB,title:'同行者B-workbench'}];
  await runtime.openGui({workspaces:specs});
  let groups=(await control('workspaces','')).items;
  const a=groups.find(w=>w.path===workspaceA),b=groups.find(w=>w.path===workspaceB);assert(a.sessionIds.includes(first.sessionId));assert.equal(a.title,'助手-workbench');assert.deepEqual(b.sessionIds,[]);pass('existing session reattached and empty character registered',groups);
  await runtime.openGui({workspaces:[{...specs[0],title:'改名-workbench'},specs[1]]});groups=(await control('workspaces','')).items;assert.equal(groups.find(w=>w.path===workspaceA).id,a.id);assert.equal(groups.find(w=>w.id===a.id).title,'改名-workbench');pass('rename preserves workspace identity and history');
  const second=await runtime.run({...request,messages:[{text:'second turn'}]});assert.equal(second.sessionId,first.sessionId);pass('same-process resume after GUI follow');const third=await runtime.run({...request,contextId:'character-a/conversation-b'});assert.notEqual(third.sessionId,first.sessionId);const fourth=await runtime.run({...request,workspace:workspaceB,character:{id:'b',name:'同行者B'},contextId:'character-b/conversation-a'});groups=(await control('workspaces','')).items;assert.deepEqual(new Set(groups.find(w=>w.path===workspaceA).sessionIds),new Set([first.sessionId,third.sessionId]));assert.deepEqual(groups.find(w=>w.path===workspaceB).sessionIds,[fourth.sessionId]);pass('multiple conversations stay independent and characters stay isolated',groups);await runtime.stop();await runtime.start();await runtime.openGui({workspaces:specs});const nextControl=JSON.parse(await readFile(path.join(dataDir,'control.json'),'utf8'));const restarted=await (await fetch(`http://127.0.0.1:${nextControl.port}/workspaces`)).json();assert(restarted.items.find(w=>w.path===workspaceA).sessionIds.includes(first.sessionId));pass('workspace and sessions survive restart',restarted);report.passed=true;
}catch(error){
  report.error=String(error?.stack || error).split(fixtureKey).join('[redacted]');process.exitCode=1;
}finally{
  const cleanup=await Promise.allSettled([
    runtime?.close(),
    new Promise(resolve=>{fixture.closeAllConnections();if(fixture.listening)fixture.close(resolve);else resolve();}),
  ]);
  const failure=cleanup.find(item=>item.status==='rejected');
  if(failure){report.passed=false;report.cleanupError=String(failure.reason);process.exitCode=1;}
  try{await rm(dataDir,{recursive:true,force:true});try{await stat(dataDir);}catch(error){if(error.code!=='ENOENT')throw error;report.temporaryDataRemoved=true;}}
  catch(error){report.passed=false;report.cleanupError=String(error);process.exitCode=1;}
  if(!report.temporaryDataRemoved){report.passed=false;process.exitCode=1;}
  report.finishedAt=new Date().toISOString();
  await mkdir(path.dirname(reportPath),{recursive:true});await writeFile(reportPath,JSON.stringify(report,null,2));
  console.log(JSON.stringify({passed:report.passed,runtimeVersion:report.runtimeVersion,pluginVersion:report.pluginVersion,temporaryDataRemoved:report.temporaryDataRemoved,reportPath}));
  if(report.error)console.error(report.error);
}
