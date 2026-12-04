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
const dataDir=await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-dsh-gui-ownership-')));
const runtimeSource=path.resolve(process.argv[2] || path.join(root,'runtime/dsh'));
const reportPath=path.resolve(process.argv[3] || path.join(root,'artifacts/dsh-gui-ownership-smoke.json'));
const checks=[];const pass=(name,value=true)=>{checks.push({name,passed:true,value});console.log('PASS '+name);};
const report={checkedAt:new Date().toISOString(),passed:false,runtimeVersion:null,pluginVersion:null,runtimeSource,temporaryDataRemoved:false,checks,evidence:'Real DSH core and GUI session controller, isolated home and local model fixture; no real account messages.'};
let runtime;
const requests=[];let hold=false,releaseHeld;let heldReady;let leakKey=false;const fixtureKey='fixture-key-not-a-real-credential';
const fixture=http.createServer(async(req,res)=>{
  const chunks=[];for await(const b of req)chunks.push(b);const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);
  if(leakKey){res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'Provider rejected '+fixtureKey+' in unstructured response'}}));return;}
  if(hold){heldReady?.();await new Promise(resolve=>{releaseHeld=()=>{hold=false;resolve();};});}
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
export const name=bridge.name;export const inject=[...bridge.inject,'sessionController','workspaceRegistry','typertGateway'];
export async function apply(ctx,config){await bridge.apply(ctx,config);
const server=http.createServer(async(req,res)=>{try{const url=new URL(req.url,'http://localhost'),id=url.searchParams.get('id');let value;
if(url.pathname==='/attack'){const mode=url.searchParams.get('mode')||'queue',action=url.searchParams.get('action')||'prompt';const requests={prompt:{sessionId:id,requestId:'gui-'+mode+'-'+Date.now(),mode,content:[{type:'text',text:'GUI_UNTRUSTED_'+mode}]},cancel:{sessionId:id},rename:{sessionId:id,title:'GUI_UNTRUSTED_RENAME'},selectModel:{sessionId:id,provider:'suna-fixture',model:'suna-fixture'},create:{sessionId:id},fork:{sessionId:id},updateQueue:{sessionId:id,itemId:'nonexistent-gui-item',action:{kind:'remove'}}};try{value=await ctx.typertGateway.invoke({namespace:'session',method:action,args:{request:requests[action]},peer:{id:'test-owner',ctx,principal:{kind:'owner'},signal:new AbortController().signal,interactions:'none',dispose:async()=>{}}});}catch(error){value={rejected:true,code:error.code,message:error.message};}}
if(url.pathname==='/unmanaged'){const peer={id:'test-unmanaged-owner',ctx,principal:{kind:'owner'},signal:new AbortController().signal,interactions:'none',dispose:async()=>{}};const invoke=(method,request)=>ctx.typertGateway.invoke({namespace:'session',method,args:{request},peer});const created=await invoke('create',{cwd:${JSON.stringify(dataDir)}});await invoke('selectModel',{sessionId:created.sessionId,provider:'suna-fixture',model:'suna-fixture'});const prompt=await invoke('prompt',{sessionId:created.sessionId,requestId:'unmanaged-input',mode:'queue',content:[{type:'text',text:'GUI_UNMANAGED'}]});const cancel=await invoke('cancel',{sessionId:created.sessionId});await ctx.agents.get(created.sessionId)?.whenIdle();value={sessionId:created.sessionId,prompt,cancel};}
if(url.pathname==='/state'){const state=await ctx.sessionController.inspect(id);value={events:state.events.map(e=>({type:e.type,data:e.data})),live:!!ctx.agents.get(id)};}
if(url.pathname==='/workspaces'){value={items:ctx.workspaceRegistry.list().map(w=>({id:w.id,title:w.title,path:w.path,sessionIds:[...w.sessionIds]}))};}
if(url.pathname==='/detach'){for(const w of ctx.workspaceRegistry.list())if(w.sessionIds.includes(id))await w.detachSession(id);value={ok:true};}
if(url.pathname==='/resume'){let handle;try{handle=await ctx.agents.resume({resumeSessionId:id,agentOptions:{provider:'suna-fixture',model:'suna-fixture'}});value={created:true};}catch(error){value={created:false,code:error.code,message:error.message};}finally{await handle?.dispose();}}
if(url.pathname==='/follow'){const lifecycle=[];const hooks=['session/created','session/disposed','api-session/removed'].map(name=>ctx.on(name,subject=>{if((typeof subject==='string'?subject:subject.id)===id)lifecycle.push(name);},{global:true}));const abort=new AbortController(),stream=await ctx.typertGateway.stream({namespace:'session',method:'follow',args:{request:{address:{kind:'session',sessionId:id}}},signal:abort.signal,peer:{id:'test-reader',ctx,principal:{kind:'owner'},signal:abort.signal,interactions:'none',dispose:async()=>{}}}),it=stream[Symbol.asyncIterator]();const first=await it.next();const next=it.next().catch(()=>({}));await new Promise(r=>setTimeout(r,300));value={snapshot:first.value?.type,records:first.value?.records?.length,live:!!ctx.agents.get(id),lifecycle};abort.abort();await next;await it.return();for(const hook of hooks)await hook();}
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
  if(process.env.SUNA_DSH_BROWSER_CONTROL){await runtime.openGui({workspaces:[{cwd:workspaceA,title:'助手-workbench'}]});const controlPath=process.env.SUNA_DSH_BROWSER_CONTROL;await writeFile(controlPath,JSON.stringify({url:await runtime.openGui(),sessionId:first.sessionId}),{mode:0o600});const deadline=Date.now()+180000;while(true){try{await stat(controlPath+'.done');break;}catch(error){if(error.code!=='ENOENT')throw error;}if(Date.now()>deadline)throw new Error('Browser verification timeout');await new Promise(resolve=>setTimeout(resolve,200));}await rm(controlPath,{force:true});await rm(controlPath+'.done',{force:true});}
  const {port}=JSON.parse(await readFile(path.join(dataDir,'control.json'),'utf8'));const control=async(action,id)=>(await fetch(`http://127.0.0.1:${port}/${action}?id=${encodeURIComponent(id.split('&')[0])}${id.includes('&')?'&'+id.split('&').slice(1).join('&'):''}`)).json();
  const foreign=await control('resume',first.sessionId);assert.equal(foreign.code,'SUNA_SESSION_MANAGED');pass('foreign writer rejected');
  const historyBefore=await control('state',first.sessionId);
  const observed=await control('follow',first.sessionId);assert.equal(observed.snapshot,'snapshot');assert(observed.records>0);assert.equal(observed.live,false);pass('real GUI history read does not retain writer',observed);assert.deepEqual(observed.lifecycle,[],'cold GUI history must not emit session create/dispose/remove events');pass('cold GUI read preserves sidebar membership with no session lifecycle churn',observed);assert.deepEqual((await control('state',first.sessionId)).events,historyBefore.events);pass('cold GUI read leaves persisted history unchanged');
  let reached;const entered=new Promise(resolve=>{reached=resolve;});heldReady=reached;hold=true;
  const pending=runtime.run({...request,messages:[{text:'hold bridge model response'}]});void pending.catch(()=>{});
  await Promise.race([entered,new Promise((_,reject)=>setTimeout(()=>reject(new Error('fixture hold timeout')),15000))]);
  const before=await control('state',first.sessionId);
  const queue=await control('attack',first.sessionId+'&mode=queue');
  const steer=await control('attack',first.sessionId+'&mode=steer');
  const mutationResults=[];if(process.argv[4]!=='reproduce')for(const action of ['cancel','rename','selectModel','create','fork','updateQueue']){const result=await control('attack',first.sessionId+'&action='+action);assert.equal(result.rejected,true,action);assert.match(result.message,/沙之书/,action);mutationResults.push({action,...result});}
  const after=await control('state',first.sessionId);
  const reproduction=process.argv[4]==='reproduce';
  if(reproduction){assert.equal(queue.accepted,true);assert.equal(steer.accepted,true);assert.notDeepEqual(after.events,before.events);pass('reproduced live GUI prompt and steer bypass',{queue,steer,beforeCount:before.events.length,afterCount:after.events.length});}
  else{assert.equal(queue.rejected,true);assert.equal(steer.rejected,true);assert.match(queue.message,/沙之书/);assert.deepEqual(after.events,before.events);pass('active GUI queue and steer rejected without any log or inbox writes',{queue,steer,mutations:mutationResults,eventCount:after.events.length});}
  releaseHeld();await pending;
  if(!reproduction){const idleBefore=await control('state',first.sessionId),idle=await control('attack',first.sessionId);const idleAfter=await control('state',first.sessionId);assert.equal(idle.rejected,true);assert.deepEqual(idleAfter.events,idleBefore.events);pass('idle GUI input rejected without writes',idle);const next=await runtime.run({...request,messages:[{text:'bridge still owns this context'}]});assert.equal(next.sessionId,first.sessionId);pass('bridge still resumes and sends after blocked GUI writes');const unmanaged=await control('unmanaged','');assert.equal(unmanaged.prompt.accepted,true);assert.equal(unmanaged.cancel.accepted,true);assert.notEqual(unmanaged.sessionId,first.sessionId);pass('unmanaged GUI session can create, select model, prompt and cancel',unmanaged);}
  report.passed=true;
}catch(error){
  report.error=String(error?.stack || error).split(fixtureKey).join('[redacted]');process.exitCode=1;
}finally{
  const cleanup=await Promise.allSettled([
    (releaseHeld?.(),runtime?.close()),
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
