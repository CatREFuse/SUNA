// Real official DSH + local model fixture. Never reads the application's home.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {cp,mkdir,mkdtemp,readFile,realpath,rm,stat,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const runtimeSource=path.resolve(process.argv[2]||path.join(root,'runtime/dsh'));
const reportPath=path.resolve(process.argv[3]||path.join(root,'artifacts/dsh-session-visibility.json'));
const dataDir=await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-session-visibility-')));
const report={checkedAt:new Date().toISOString(),passed:false,checks:[],evidence:'Official DSH core, Gateway and real persisted sessions; local model fixture, no account or QQ traffic.'};
const check=(name,value=true)=>{report.checks.push({name,value});console.log('PASS '+name);};
let runtime,release,entered,holding=false,fail=false,fixtureRequests=0;
const deliberateFailureInput='VISIBILITY_DELIBERATE_FAILURE_CURRENT_RUN',failedRequests=[];
const fixture=http.createServer(async(req,res)=>{
  try{
    const parts=[];for await(const part of req)parts.push(part);const body=JSON.parse(Buffer.concat(parts).toString());const requestNumber=++fixtureRequests;
    if(holding){entered?.();await new Promise(resolve=>{release=()=>{holding=false;resolve();};});}
    if(fail){
      const content=body.messages.filter(message=>message.role==='user').at(-1)?.content;
      const input=typeof content==='string'?content:(content??[]).filter(block=>block.type==='text').map(block=>block.text).join('');
      failedRequests.push({requestNumber,method:req.method,path:req.url,model:body.model,stream:body.stream,input});
      res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'fixture deliberate failure'}}));return;
    }
    res.writeHead(200,{'content-type':'text/event-stream'});
    const frame=(delta,finish_reason=null)=>res.write(`data: ${JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'visibility',choices:[{index:0,delta,finish_reason}]})}\n\n`);
    if(body.messages.at(-1)?.role==='tool'){frame({role:'assistant',content:'internal completion'});frame({},'stop');}
    else{frame({role:'assistant',tool_calls:[{index:0,id:'send',type:'function',function:{name:'send_message',arguments:JSON.stringify({text:'visibility fixture reply'})}}]});frame({},'tool_calls');}
    res.end('data: [DONE]\n\n');
  }catch{res.destroy();}
});
async function browserCheckpoint(stage,sessionId,controlPort){
  const file=process.env.SUNA_DSH_VISIBILITY_BROWSER;if(!file)return;
  await writeFile(file,JSON.stringify({stage,url:await runtime.openGui(),sessionId,controlPort}),{mode:0o600});
  const deadline=Date.now()+300000;
  while(true){try{await stat(file+'.'+stage);break;}catch(error){if(error.code!=='ENOENT')throw error;}if(Date.now()>deadline)throw new Error('Browser checkpoint timeout: '+stage);await new Promise(resolve=>setTimeout(resolve,200));}
  await rm(file+'.'+stage,{force:true});
}
try{
  await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
  const plugin=path.join(dataDir,'plugin');await cp(path.join(root,'plugins/suna-dsh'),plugin,{recursive:true});
  const production=await readFile(path.join(plugin,'index.mjs'),'utf8');await writeFile(path.join(plugin,'production.mjs'),production);
  await writeFile(path.join(plugin,'index.mjs'),`import * as bridge from './production.mjs';
import http from 'node:http';import {writeFile,readFile,mkdir} from 'node:fs/promises';
export const name=bridge.name;export const inject=[...bridge.inject,'sessionController','typertGateway','sessions'];
export async function apply(ctx,config){await bridge.apply(ctx,config);
const events=[],followers=new Map();
for(const event of ['api-session/added','api-session/removed','api-session/status','session/disposed'])ctx.on(event,(subject,running)=>{const id=typeof subject==='string'?subject:subject.sessionId??subject.id;events.push({event,id,...typeof running==='boolean'?{running}:{}});},{global:true});
const server=http.createServer(async(req,res)=>{try{const u=new URL(req.url,'http://localhost'),id=u.searchParams.get('id');let value;
const peer=signal=>({id:'visibility-owner',ctx,principal:{kind:'owner'},signal,interactions:'none',dispose:async()=>{}});
const invoke=(method,request)=>ctx.typertGateway.invoke({namespace:'session',method,args:method==='list'?{_request:request}:{request},peer:peer(new AbortController().signal)});
if(u.pathname==='/state'){const mappings=JSON.parse(await readFile(${JSON.stringify(path.join(dataDir,'dsh-home/suna-bridge/contexts.json'))},'utf8'));value={events:events.filter(e=>e.id===id),live:!!ctx.agents.get(id),attached:!!ctx.sessions.get(id),persisted:(await ctx.sessionPersistence.list()).some(x=>x.header.id===id),mapped:Object.values(mappings).includes(id),list:await invoke('list',{})};}
else if(u.pathname==='/follow'){const abort=new AbortController();const stream=await ctx.typertGateway.stream({namespace:'session',method:'follow',args:{request:{address:{kind:'session',sessionId:id},assistantStream:true}},signal:abort.signal,peer:peer(abort.signal)});const it=stream[Symbol.asyncIterator](),first=await it.next(),frames=[];const done=(async()=>{try{for await(const frame of {[Symbol.asyncIterator]:()=>it})frames.push({type:frame.type,cursor:frame.cursor});}catch(e){if(!abort.signal.aborted)frames.push({error:e.message});}})();followers.set(id,{abort,it,done,frames});value={snapshot:first.value?.type,records:first.value?.records?.length};}
else if(u.pathname==='/unfollow'){const f=followers.get(id);if(f){f.abort.abort();await f.done;await f.it.return();followers.delete(id);}value={frames:f?.frames??[]};}
else if(u.pathname==='/clear'){events.length=0;value={ok:true};}
else if(u.pathname==='/unmanaged'){const handle=await ctx.agents.create({sessionId:'visibility-unmanaged',meta:{cwd:${JSON.stringify(dataDir)}},agentOptions:{provider:'visibility',model:'visibility'}});await handle.dispose();value={events:events.filter(e=>e.id==='visibility-unmanaged'),live:!!ctx.agents.get('visibility-unmanaged')};}
else if(u.pathname==='/block-persist'){await mkdir(${JSON.stringify(path.join(dataDir,'dsh-home/suna-bridge/contexts.json.tmp'))});value={ok:true};}
res.setHeader('content-type','application/json');res.end(JSON.stringify(value));}catch(e){res.statusCode=500;res.end(JSON.stringify({error:e.message}));}});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));await writeFile(${JSON.stringify(path.join(dataDir,'control.json'))},JSON.stringify({port:server.address().port}));
ctx.on('dispose',async()=>{for(const f of followers.values())f.abort.abort();await Promise.allSettled([...followers.values()].map(f=>f.done));await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});});}`);
  runtime=createDshRuntime({projectRoot:root,dataDir,runtimeDir:runtimeSource,pluginDir:plugin});
  const started=await runtime.start();report.runtimeVersion=started.version;report.pluginVersion=started.pluginVersion;
  await runtime.setModelConfig({provider:'visibility',model:'visibility',api:'openai-completions',baseURL:`http://127.0.0.1:${fixture.address().port}/v1`,apiKey:'fixture-only'});
  let {port}=JSON.parse(await readFile(path.join(dataDir,'control.json'),'utf8'));
  const control=async(action,id='')=>{const r=await fetch(`http://127.0.0.1:${port}/${action}?id=${encodeURIComponent(id)}`);const b=await r.json();assert.equal(r.status,200,JSON.stringify(b));return b;};
  const workspace=path.join(dataDir,'role');await mkdir(workspace);
  let replies=0;
  const request={workspace,character:{id:'visibility-a',name:'Visibility A'},contextId:'visibility-a/conversation-a',prompt:'Reply using send_message.',messages:[{text:'visibility input'}],tools:{send_message:async()=>{replies++;return {ok:true};},no_reply:async()=>({ok:true})}};
  const first=await runtime.run(request),id=first.sessionId;assert.equal(first.status,'completed');
  await runtime.openGui({workspaces:[{cwd:workspace,title:'Visibility A-workbench'}]});
  const firstState=await control('state',id);report.initialLifecycle=firstState.events;assert(firstState.list.items.some(item=>item.sessionId===id));assert.equal(firstState.mapped,true);
  // This assertion deliberately exposes the old false-removal event, even if a
  // later full list pull repairs the sidebar before an observer sees it.
  assert(!firstState.events.some(e=>e.event==='api-session/removed'),'bridge writer disposal must not remove its durable sidebar identity');
  check('completed run releases Agent and Session without removing durable sidebar identity',firstState);
  await browserCheckpoint('cold',id,port);
  for(let round=0;round<3;round++){
    await control('clear');const followed=await control('follow',id);assert.equal(followed.snapshot,'snapshot');
    const ready=new Promise(resolve=>{entered=resolve;});holding=true;
    const pending=runtime.run({...request,messages:[{text:'round '+round}]});void pending.catch(()=>{});
    await Promise.race([ready,new Promise((_,reject)=>setTimeout(()=>reject(new Error('model hold timeout')),15000))]);
    if(round===0)await browserCheckpoint('active',id,port);
    release();const result=await pending;assert.equal(result.sessionId,id);assert.equal(result.status,'completed');
    const state=await control('state',id);assert.equal(state.persisted,true);assert.equal(state.mapped,true);assert(state.list.items.some(item=>item.sessionId===id));assert.equal(state.live,false);assert.equal(state.attached,false);assert(!state.events.some(e=>e.event==='api-session/removed'));
    const stopped=await control('unfollow',id);assert(!stopped.frames.some(f=>f.error));
    check('follow survives writer handoff and disposal, round '+round,{state,frames:stopped.frames.length});
    if(round===0)await browserCheckpoint('settled',id,port);
  }
  const requestsBeforeFailure=fixtureRequests,failuresBefore=failedRequests.length,repliesBeforeFailure=replies;
  let deliberateError;
  fail=true;
  try{await assert.rejects(runtime.run({...request,messages:[{text:deliberateFailureInput}]}),error=>{
    deliberateError=String(error.message);
    return /fixture deliberate failure|MODEL_RETRY_EXHAUSTED/.test(deliberateError);
  });}finally{fail=false;}
  const failureHits=failedRequests.slice(failuresBefore);
  assert(failureHits.length>0,'this run must reach the deliberate-failure fixture branch');
  assert.equal(failureHits.length,fixtureRequests-requestsBeforeFailure,'all requests in this run must hit the intended failure branch');
  for(const hit of failureHits){
    assert(hit.requestNumber>requestsBeforeFailure);assert.equal(hit.method,'POST');assert.equal(hit.path,'/v1/chat/completions');
    assert.equal(hit.model,'visibility');assert.equal(hit.stream,true);assert.equal(hit.input,deliberateFailureInput);
  }
  assert.equal(replies,repliesBeforeFailure,'deliberate failure must not invoke a visible reply callback');
  report.deliberateFailure={acceptedError:deliberateError,expectedInput:deliberateFailureInput,requestsBeforeFailure,branchHits:failureHits.length,requests:failureHits};
  const failedState=await control('state',id);assert.equal(failedState.live,false);assert.equal(failedState.persisted,true);assert(!failedState.events.some(e=>e.event==='api-session/removed'));check('failed model run releases writer and retains durable identity');
  const ac=new AbortController(),ready=new Promise(resolve=>{entered=resolve;});holding=true;const canceled=runtime.run({...request,signal:ac.signal});void canceled.catch(()=>{});await ready;ac.abort();release();await assert.rejects(canceled);
  const cancelState=await control('state',id);assert.equal(cancelState.live,false);assert.equal(cancelState.persisted,true);assert(!cancelState.events.some(e=>e.event==='api-session/removed'));check('canceled run releases writer and retains durable identity');
  const continued=await runtime.run(request);assert.equal(continued.sessionId,id);assert.equal(continued.status,'completed');check('same context resumes after failure and cancellation',{replies});
  const otherWorkspace=path.join(dataDir,'other-role');await mkdir(otherWorkspace);
  const parallel=await Promise.all([runtime.run(request),runtime.run({...request,workspace:otherWorkspace,character:{id:'visibility-b',name:'Visibility B'},contextId:'visibility-b/conversation-b'})]);
  assert.notEqual(parallel[0].sessionId,parallel[1].sessionId);
  for(const result of parallel){assert.equal(result.status,'completed');const state=await control('state',result.sessionId);assert.equal(state.persisted,true);assert.equal(state.live,false);assert(!state.events.some(e=>e.event==='api-session/removed'));}
  check('concurrent roles retain independent durable identities and release both writers');
  const unmanaged=await control('unmanaged');assert.equal(unmanaged.live,false);assert(unmanaged.events.some(e=>e.event==='api-session/removed'));check('unmanaged lifecycle removal remains unchanged',unmanaged);
  await control('block-persist');const failedContext='visibility-a/uncommitted',failedId='suna-'+createHash('sha256').update(failedContext).digest('hex').slice(0,32);
  await assert.rejects(runtime.run({...request,contextId:failedContext}),/EISDIR|directory/);
  const uncommitted=await control('state',failedId);assert.equal(uncommitted.mapped,false);assert.equal(uncommitted.live,false);assert.equal(uncommitted.attached,false);assert(uncommitted.events.some(e=>e.event==='api-session/removed'));check('real context mapping write failure does not retain an uncommitted identity',uncommitted);
  // persistTail remains rejected in the official bridge after this deliberate
  // filesystem failure. Restart only this disposable instance after clearing it.
  await rm(path.join(dataDir,'dsh-home/suna-bridge/contexts.json.tmp'),{recursive:true});
  await runtime.close();runtime=createDshRuntime({projectRoot:root,dataDir,runtimeDir:runtimeSource,pluginDir:plugin});await runtime.start();
  ({port}=JSON.parse(await readFile(path.join(dataDir,'control.json'),'utf8')));
  const reopened=await control('follow',id);assert.equal(reopened.snapshot,'snapshot');assert(reopened.records>0);await control('unfollow',id);
  const afterRestart=await runtime.run(request);assert.equal(afterRestart.sessionId,id);assert.equal(afterRestart.status,'completed');
  const restartedState=await control('state',id);assert.equal(restartedState.persisted,true);assert.equal(restartedState.mapped,true);assert(restartedState.list.items.some(item=>item.sessionId===id));assert.equal(restartedState.live,false);assert(!restartedState.events.some(e=>e.event==='api-session/removed'));check('restart reopens original history and resumes same identity without writer contention');
  report.passed=true;
}catch(error){report.error=String(error.stack||error);process.exitCode=1;}
finally{
  release?.();await runtime?.close();await new Promise(resolve=>{fixture.closeAllConnections();if(fixture.listening)fixture.close(resolve);else resolve();});
  await rm(dataDir,{recursive:true,force:true});report.temporaryDataRemoved=true;
  report.sourceSha256={};for(const file of ['plugins/suna-dsh/session-ownership.mjs','tests/session-ownership.test.mjs','scripts/dsh-session-visibility-smoke.mjs'])report.sourceSha256[file]=createHash('sha256').update(await readFile(path.join(root,file))).digest('hex');
  await mkdir(path.dirname(reportPath),{recursive:true});await writeFile(reportPath,JSON.stringify(report,null,2));console.log(JSON.stringify({passed:report.passed,reportPath,error:report.error}));
}
