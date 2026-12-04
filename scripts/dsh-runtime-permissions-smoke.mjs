import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {cp,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const runtimeSource=process.argv[2]??process.env.SUNA_RUNTIME_DIR ?? path.join(root, 'runtime/dsh');
const reportFile=process.argv[3]??path.join(root,'artifacts/runtime-permissions-smoke.json');
const dataDir=await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-permission-smoke-')));
const outsideFile=path.join(path.dirname(reportFile),path.basename(dataDir)+'-outside-fixture.txt');
const checks=[],reviewCalls=[],modelCalls=[],report={passed:false,checkedAt:new Date().toISOString(),checks,evidence:'Official DSH rc5 permission services, Auto review plugin and OS-backed FS/shell. Local deterministic reviewer/model fixture; disposable files, no real role/account/provider/QQ or production permission changes.'};
let runtime,networkReads=0,holdMain=false,mainEntered,releaseMain;
const fixture=http.createServer(async(req,res)=>{
 if(req.url==='/ping'){networkReads++;res.end('network-fixture-ok');return;}
 const parts=[];for await(const part of req)parts.push(part);const body=JSON.parse(Buffer.concat(parts).toString());const reviewer=String(body.messages?.[0]?.content??'').startsWith('REVIEW_POLICY')||JSON.stringify(body).includes('You are the final authorization reviewer');
 if(!reviewer&&holdMain&&body.tools?.some(tool=>tool.function?.name==='bash')){mainEntered?.();await new Promise(resolve=>{releaseMain=()=>{holdMain=false;resolve();};});}
 res.writeHead(200,{'content-type':'text/event-stream'});
 const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'permission-fixture',choices:[{index:0,delta,finish_reason}]})+'\n\n');
 if(reviewer){reviewCalls.push(body);const deny=JSON.stringify(body).includes('DENY_SENTINEL');frame({role:'assistant',content:JSON.stringify(deny?{risk:'medium',decision:'deny',reason:'fixture denial'}:{risk:'low',decision:'allow'})});frame({},'stop');}
 else{modelCalls.push(body);const tools=body.messages.filter(m=>m.role==='tool').length;if(body.messages.at(-1)?.role!=='tool'){const text=JSON.stringify(body.messages);const command=text.includes('__NETWORK__')?'curl --noproxy "*" --max-time 2 http://127.0.0.1:'+fixture.address().port+'/ping':text.includes('__OUTSIDE__')?'printf outside-change > '+JSON.stringify(outsideFile):text.includes('__DENY__')||text.includes('__DENY_APPROVE__')?'printf DENY_SENTINEL > '+JSON.stringify(path.join(dataDir,JSON.stringify(body.messages).includes('__DENY_APPROVE__')?'denied-approved.txt':'denied.txt')):'printf workspace-change > local.txt';frame({role:'assistant',tool_calls:[{index:0,id:'command',type:'function',function:{name:'bash',arguments:JSON.stringify({command,description:'Disposable permission test'})}}]});frame({},'tool_calls');}else{frame({role:'assistant',content:'fixture-completed'});frame({},'stop');}}
 res.end('data: [DONE]\n\n');
});
const pass=(name,value)=>{checks.push({name,...value?{value}:{}});console.log('PASS '+name);};
try{
 await mkdir(path.dirname(reportFile),{recursive:true});
 await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
 const plugin=path.join(dataDir,'plugin');await cp(path.join(root,'plugins/suna-dsh'),plugin,{recursive:true});await cp(path.join(plugin,'index.mjs'),path.join(plugin,'production.mjs'));
 await writeFile(path.join(plugin,'index.mjs'),`import * as bridge from './production.mjs';import http from 'node:http';import {writeFile} from 'node:fs/promises';export const name=bridge.name;export const inject=[...bridge.inject,'sessionController','approval'];export async function apply(ctx,config){await bridge.apply(ctx,config);ctx.on('approval/request',request=>JSON.stringify(request.agent.session.snapshotEvents()).includes('__DENY_APPROVE__')?'allowed-once':'rejected',{prepend:true});const s=http.createServer(async(req,res)=>{try{const url=new URL(req.url,'http://localhost'),id=url.searchParams.get('id');if(url.pathname==='/set-legacy'){const agent=ctx.agents.get(id);ctx.get('permissionPresets').set(agent.session,'read-only');res.end('{}');return;}res.end(JSON.stringify((await ctx.sessionController.inspect(id)).events));}catch(e){res.statusCode=500;res.end(JSON.stringify({error:e.message}));}});await new Promise(r=>s.listen(0,'127.0.0.1',r));await writeFile(${JSON.stringify(path.join(dataDir,'inspect.json'))},JSON.stringify({port:s.address().port}));ctx.on('dispose',()=>new Promise(r=>{s.close(r);s.closeAllConnections();}));}`);
 runtime=createDshRuntime({projectRoot:root,dataDir,runtimeDir:runtimeSource,pluginDir:plugin,logger:x=>{if(/error|fail|missing|conflict/i.test(x.message??''))console.log('DSH '+x.message);}});
 await runtime.setModelConfig({provider:'permission-fixture',model:'permission-fixture',apiKey:'fixture-only',baseURL:'http://127.0.0.1:'+fixture.address().port+'/v1'});await runtime.start();
 const c=JSON.parse(await readFile(path.join(dataDir,'dsh-home/suna-bridge/connection.json'),'utf8'));
 const rpc=async(route,body)=>{const r=await fetch(c.endpoint+route,{method:body?'POST':'GET',headers:{authorization:'Bearer '+c.token,...body?{'content-type':'application/json'}:{}},...body?{body:JSON.stringify(body)}:{}});const b=await r.json();assert(r.ok,JSON.stringify(b));return b;};
 const catalog=await rpc('/permission-presets');report.catalog=catalog;assert.equal(catalog.status,'connected');assert.deepEqual(new Set(catalog.options.map(x=>x.value)),new Set(['read-only','workspace-write','danger-full-access','auto']));pass('catalog comes from official permission service with real Auto integration',catalog);
 const native=await rpc('/native-tools');const workspace=path.join(dataDir,'role');await mkdir(workspace);await writeFile(outsideFile,'unchanged');
 const {port}=JSON.parse(await readFile(path.join(dataDir,'inspect.json'),'utf8'));
 const execute=async(preset,input,contextId,explicit=false)=>{
  const beforeReviews=reviewCalls.length;let after=0,state;const {id}=await rpc('/runs',{contextId:contextId??'permission-'+preset+'-'+input,cwd:workspace,provider:'permission-fixture',model:'permission-fixture',input,prompt:'Execute the provided disposable command once.',tools:[],runtimePermission:{protocol:catalog.protocol,preset,revision:catalog.revision,explicit},nativeTools:{protocol:'SUNA_NATIVE_AUTH_V1',allow:['bash'],catalogRevision:native.catalogRevision}});
  const deadline=Date.now()+30000;while(Date.now()<deadline){state=await rpc('/runs/'+id+'?after='+after);for(const event of state.events){after=Math.max(after,event.sequence);if(event.type==='native-tool-authorization'){const spec=event.spec;await rpc('/runs/'+id+'/native-authorizations',{requestId:event.requestId,decision:{allowed:true,leaseId:'fixture-lease',permissionRevision:1,expiresAt:Date.now()+10000}});}}
   if(state.settled)break;await new Promise(r=>setTimeout(r,25));}
  assert(state.settled,'run timeout');assert.equal(state.status,'completed',state.error);const events=await(await fetch('http://127.0.0.1:'+port+'/?id='+state.sessionId)).json();return {state,events,reviews:reviewCalls.length-beforeReviews};
 };
 let r=await execute('read-only','__LOCAL__');await assert.rejects(readFile(path.join(workspace,'local.txt')),{code:'ENOENT'});assert.equal(r.reviews,0);pass('read-only denies workspace writes with official sandbox');
 r=await execute('workspace-write','__LOCAL__');assert.equal(await readFile(path.join(workspace,'local.txt'),'utf8'),'workspace-change');assert.equal(r.reviews,0);pass('workspace-write writes in role workspace');
 r=await execute('workspace-write','__OUTSIDE__');assert.equal(await readFile(outsideFile,'utf8'),'unchanged');pass('workspace-write cannot silently widen to full host');
 r=await execute('auto','__NETWORK__');assert.equal(r.reviews,1);assert.equal(networkReads,1);assert(r.events.some(e=>e.type==='permission/preset'&&e.data.preset==='auto'));pass('Auto reviews exactly once then allows a real loopback HTTP command', {reviews:r.reviews});
 r=await execute('auto','__DENY__');assert.equal(r.reviews,1);await assert.rejects(readFile(path.join(dataDir,'denied.txt')),{code:'ENOENT'});pass('Auto denial and rejected fallback never execute command body');
 r=await execute('auto','__DENY_APPROVE__');assert.equal(r.reviews,1);assert.equal(await readFile(path.join(dataDir,'denied-approved.txt'),'utf8'),'DENY_SENTINEL');pass('official Auto fallback approval can execute with its original authorization lease');
 r=await execute('danger-full-access','__OUTSIDE__');assert.equal(r.reviews,0);assert.equal(await readFile(outsideFile,'utf8'),'outside-change');pass('explicit full-access uses official execution without Auto review');
 const legacyContext='legacy-manual-permission',legacyId='suna-'+createHash('sha256').update(legacyContext).digest('hex').slice(0,32);await rm(path.join(workspace,'local.txt'),{force:true});holdMain=true;const ready=new Promise(resolve=>{mainEntered=resolve;});const initialLegacy=execute('workspace-write','__LEGACY__',legacyContext);await ready;const changed=await fetch('http://127.0.0.1:'+port+'/set-legacy?id='+legacyId);assert.equal(changed.status,200);releaseMain();await initialLegacy;
 r=await execute('auto','__LEGACY__',legacyContext);assert.equal(r.reviews,0);await assert.rejects(readFile(path.join(workspace,'local.txt')),{code:'ENOENT'});pass('implicit Auto default preserves a real persisted manual read-only selection');
 r=await execute('auto','__LEGACY__',legacyContext,true);assert.equal(r.reviews,1);assert.equal(await readFile(path.join(workspace,'local.txt'),'utf8'),'workspace-change');pass('explicit role Auto selection replaces the preserved legacy session mode');
 const preContext='manual-before-first-turn';await rm(path.join(workspace,'local.txt'),{force:true});const seed=await rpc('/probe',{contextId:preContext,cwd:workspace,provider:'permission-fixture',model:'permission-fixture',runtimePermission:{protocol:catalog.protocol,preset:'read-only',revision:catalog.revision,explicit:true}});let pre;for(let i=0;i<600;i++){pre=await rpc('/runs/'+seed.id);if(pre.settled)break;await new Promise(r=>setTimeout(r,25));}assert(pre.settled);assert.equal(pre.status,'completed');const initialEvents=await(await fetch('http://127.0.0.1:'+port+'/?id='+pre.sessionId)).json();assert(!initialEvents.some(e=>e.type==='turn/start'));assert(initialEvents.some(e=>e.type==='permission/preset'&&e.data.preset==='read-only'));r=await execute('auto','__LOCAL__',preContext);assert.equal(r.reviews,0);await assert.rejects(readFile(path.join(workspace,'local.txt')),{code:'ENOENT'});pass('implicit Auto preserves a persisted explicit read-only choice before the first turn');
 report.passed=true;
}catch(e){report.error=String(e.stack??e);process.exitCode=1;}
finally{releaseMain?.();await runtime?.close();await new Promise(r=>{fixture.closeAllConnections();if(fixture.listening)fixture.close(r);else r();});await rm(dataDir,{recursive:true,force:true});await rm(outsideFile,{force:true});report.temporaryDataRemoved=true;report.reviewCalls=reviewCalls.length;report.modelCalls=modelCalls.length;await mkdir(path.dirname(reportFile),{recursive:true});await writeFile(reportFile,JSON.stringify(report,null,2));console.log(JSON.stringify({passed:report.passed,error:report.error,reportFile}));}
