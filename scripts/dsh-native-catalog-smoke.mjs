// Real, isolated DSH catalog integration. Never creates an Agent or executes a tool.
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
import {cp,mkdir,mkdtemp,readFile,realpath,rm,stat,writeFile} from 'node:fs/promises';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const reportPath=path.resolve(process.argv[2] || path.join(root,'artifacts/dsh-native-catalog-smoke.json'));
const sources=process.argv.slice(3);
if(!sources.length)sources.push(path.join(root,'runtime/dsh'),path.join(root,'.suna-dev/runtime/runtimes/0.2.1-rc.5-bf774be7'));
const checks=[];
const report={checkedAt:new Date().toISOString(),passed:false,evidence:'Real official DSH runtimes; isolated temporary HOME/DSH_HOME; catalog RPC only; no model configuration, Agent, Session, native tool execution or real account.',limitations:['Guard module activation is observed through public composition metadata; execution denial is not exercised because this smoke never invokes tools.','The loopback-only network interceptor is installed before Bridge apply; earlier official bootstrap is not instrumented.'],checks,runtimes:[]};
const pass=(name,value=true)=>{checks.push({name,passed:true,value});console.log('PASS '+name);};
const originalHome=process.env.HOME,originalTmp=process.env.TMPDIR;

function wrapper(controlFile,controlToken){return `
import * as bridge from './production.mjs';
import {createNativeToolCatalog} from './native-tools.mjs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import {writeFile} from 'node:fs/promises';
export const name=bridge.name;
export const inject=bridge.inject;
export async function apply(ctx,config){
  const agentPresets=ctx.get('agentPresets');
  const lifecycle=[],blockedNetwork=[];
  const local=host=>['127.0.0.1','localhost','::1','[::1]'].includes(String(host).toLowerCase());
  const reject=host=>{blockedNetwork.push(String(host));throw Error('CATALOG_SMOKE_EXTERNAL_NETWORK_BLOCKED');};
  const originalFetch=globalThis.fetch;
  globalThis.fetch=(input,options)=>{const url=new URL(typeof input==='string'||input instanceof URL?input:input.url);if(!local(url.hostname))reject(url.hostname);return originalFetch(input,options);};
  for(const api of [http,https])for(const method of ['request','get']){const original=api[method];api[method]=function(...args){const a=args[0];const host=typeof a==='string'||a instanceof URL?new URL(a).hostname:a?.hostname||a?.host||'localhost';if(!local(host))reject(host);return original.apply(this,args);};}
  for(const [api,method] of [[net,'connect'],[net,'createConnection'],[tls,'connect']]){const original=api[method];api[method]=function(...args){const a=args[0];const host=typeof a==='object'?(a.path?null:a.host||a.hostname||'localhost'):typeof a==='number'?(typeof args[1]==='string'?args[1]:'localhost'):null;if(host&&!local(host))reject(host);return original.apply(this,args);};}
  ctx.on('agent/created',()=>{lifecycle.push('agent/created');});
  ctx.on('session/created',()=>{lifecycle.push('session/created');});
  ctx.on('tools/pre-execute',async(_exec,next)=>{lifecycle.push('tools/pre-execute');return next();});
  ctx.on('tools/execute',async(_exec,next)=>{lifecycle.push('tools/execute');return next();});
  const snapshot=async()=>({
    lifecycle:[...lifecycle],blockedNetwork:[...blockedNetwork],agents:ctx.agents.list().length,
    sessions:(await ctx.sessionPersistence.list()).length,
    hostTools:ctx.tools.schemas().map(tool=>tool.name).sort(),
    compositions:agentPresets.inspectCompositions().map(item=>({id:item.id,modules:item.modules.map(m=>m.moduleName).sort(),leakedServices:[...item.leakedServices].sort()})).sort((a,b)=>a.id.localeCompare(b.id)),
    inventory:(await agentPresets.compositionInventory()).map(item=>({id:item.id,broken:!!item.broken,rows:item.rows.map(row=>({moduleName:row.moduleName,enabled:row.enabled}))})).sort((a,b)=>a.id.localeCompare(b.id)),
  });
  await bridge.apply(ctx,config);
  const server=http.createServer(async(req,res)=>{try{if(req.headers.authorization!==${JSON.stringify('Bearer '+controlToken)}){res.writeHead(401);res.end('{}');return;}let value;if(req.url==='/observe')value=await snapshot();else if(req.url==='/close-catalog'){const before=await snapshot(),probe=createNativeToolCatalog(ctx,{namespace:'suna-native-catalog-probe'});let during,closedCode;try{await probe.read();during=await snapshot();}finally{await probe.close();}try{await probe.read();}catch(error){closedCode=error.code;}value={before,during,after:await snapshot(),closedCode};}else{res.writeHead(404);res.end('{}');return;}res.setHeader('content-type','application/json');res.end(JSON.stringify(value));}catch(error){res.writeHead(500,{'content-type':'application/json'});res.end(JSON.stringify({error:error.message}));}});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  await writeFile(${JSON.stringify(controlFile)},JSON.stringify({port:server.address().port}));
  ctx.on('dispose',()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
}
`;}

function entriesOf(catalog){
  assert.equal(catalog.protocolVersion,1);assert(Array.isArray(catalog.tools));
  assert.match(catalog.catalogRevision,/^[a-f0-9]{64}$/);return catalog.tools;
}
function stable(value){return JSON.stringify(value);}

try{
  for(const source of sources){
    const runtimeSource=path.resolve(source);
    const dataDir=await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-native-catalog-')));
    const result={runtimeVersion:JSON.parse(await readFile(path.join(runtimeSource,'manifest.json'),'utf8')).version,pluginVersion:null,passed:false,temporaryDataRemoved:false};report.runtimes.push(result);
    let runtime;
    try{
      const appResources=path.join(dataDir,'Sandbook.app/Contents/Resources/backend');
      const testPlugin=path.join(dataDir,'test-plugin');
      const controlFile=path.join(dataDir,'control.json');
      const controlToken=randomBytes(32).toString('hex');
      await mkdir(appResources,{recursive:true});
      await cp(path.join(root,'plugins/suna-dsh'),testPlugin,{recursive:true});
      await writeFile(path.join(testPlugin,'production.mjs'),await readFile(path.join(testPlugin,'index.mjs'),'utf8'));
      await writeFile(path.join(testPlugin,'index.mjs'),wrapper(controlFile,controlToken));
      process.env.HOME=path.join(dataDir,'empty-home');process.env.TMPDIR=path.join(dataDir,'tmp');
      await mkdir(process.env.HOME,{recursive:true});await mkdir(process.env.TMPDIR,{recursive:true});
      runtime=createDshRuntime({projectRoot:appResources,dataDir,runtimeDir:runtimeSource,pluginDir:testPlugin});
      const initial=await runtime.start();
      result.runtimeVersion=initial.version;result.pluginVersion=initial.pluginVersion;
      pass(initial.version+': official isolated boot');
      const connection=JSON.parse(await readFile(path.join(dataDir,'dsh-home/suna-bridge/connection.json'),'utf8'));
      const {port}=JSON.parse(await readFile(controlFile,'utf8'));
      const control=async route=>{const r=await fetch('http://127.0.0.1:'+port+route,{headers:{authorization:'Bearer '+controlToken},signal:AbortSignal.timeout(60000)});assert.equal(r.status,200,await r.clone().text());return r.json();};
      const observe=()=>control('/observe');
      const before=await observe();assert.deepEqual(before.lifecycle,[]);assert.equal(before.agents,0);assert.equal(before.sessions,0);
      assert.equal((await fetch(new URL('/native-tools',connection.endpoint),{signal:AbortSignal.timeout(15000)})).status,401);
      pass(initial.version+': native catalog requires bridge authentication');
      let first;
      for(let i=0;i<3;i++){
        const response=await fetch(new URL('/native-tools',connection.endpoint),{headers:{authorization:'Bearer '+connection.token},signal:AbortSignal.timeout(60000)});
        assert.equal(response.status,200,await response.clone().text());
        const catalog=await response.json(),entries=entriesOf(catalog);
        assert(entries.length>0,'Native catalog must declare tools');
        const reasons=new Set(['native.dependencies_unavailable','native.catalog_api_unavailable','native.not_registered','native.transport_reserved','native.client_owned','native.execution_not_connected']);
        for(const entry of entries){assert.equal(entry.enableAllowed,false);assert.equal(entry.available,false);assert.equal(typeof entry.registered,'boolean');assert.equal(entry.declared,true);if(entry.registered)assert.match(entry.schemaDigest,/^[a-f0-9]{64}$/);else assert.equal(entry.schemaDigest,null);assert(reasons.has(entry.reason));}
        for(const name of ['read','bash'])assert.equal(entries.find(entry=>entry.name===name)?.registered,true,name+' must have real scoped registration');
        if(first)assert.deepEqual(catalog,first,'Repeated reads must preserve the catalog DTO');else first=catalog;
        const observation=await observe();
        assert.deepEqual(observation.lifecycle,[]);assert.deepEqual(observation.blockedNetwork,[]);assert.equal(observation.agents,0);assert.equal(observation.sessions,0);assert.deepEqual(observation.hostTools,before.hostTools,'Catalog registrations must stay outside host tool scope');
        const catalogCompositions=observation.compositions.filter(item=>item.id.startsWith('suna-native-catalog-'));
        assert(catalogCompositions.length>0);
        for(const item of catalogCompositions){assert(item.modules.some(name=>name.endsWith('/native-tools.mjs')),'Every mounted catalog composition must include the guard module');assert.deepEqual(item.leakedServices,[]);}
        if(i===0)result.afterFirstRead=observation;
        else assert.equal(stable(observation),stable(result.afterFirstRead),'Repeated reads must retain no new composition');
      }
      const entries=entriesOf(first);
      result.catalog=first;result.before=before;
      result.counts={declared:entries.filter(e=>e.declared).length,registered:entries.filter(e=>e.registered).length,available:entries.filter(e=>e.available).length};
      pass(initial.version+': repeated catalog reads are stable and unavailable',result.counts);
      pass(initial.version+': no Agent, Session, tool lifecycle or external network');
      const probe=await control('/close-catalog');
      assert(probe.during.compositions.some(item=>item.id.startsWith('suna-native-catalog-probe-')));
      assert.deepEqual(probe.after,probe.before,'Catalog close must release its own compositions without changing production registrations');
      assert.equal(probe.closedCode,'NATIVE_CATALOG_CLOSED');
      result.closeProbe={retainedDuring:probe.during.compositions.length-probe.before.compositions.length,retainedAfter:probe.after.compositions.length-probe.before.compositions.length,closedCode:probe.closedCode};
      pass(initial.version+': helper close releases compositions and rejects further reads',result.closeProbe);
      result.finalObservation=await observe();
      assert.deepEqual(result.finalObservation,result.afterFirstRead);
      await runtime.close();const stopped=await runtime.health();runtime=undefined;
      assert.equal(stopped.status,'stopped');assert.equal(stopped.ok,false);
      result.closed={status:stopped.status,ok:stopped.ok};
      pass(initial.version+': owned runtime exits after final empty lifecycle observation');
      result.passed=true;
    }catch(error){result.error=String(error?.stack || error);process.exitCode=1;console.error(result.runtimeVersion+': '+result.error);}
    finally{
      try{await runtime?.close();}catch(error){result.passed=false;result.cleanupError=String(error);process.exitCode=1;}
      try{await rm(dataDir,{recursive:true,force:true});try{await stat(dataDir);}catch(error){if(error.code!=='ENOENT')throw error;result.temporaryDataRemoved=true;}assert(result.temporaryDataRemoved);}
      catch(error){result.passed=false;result.cleanupError=String(error);process.exitCode=1;}
      if(originalHome===undefined)delete process.env.HOME;else process.env.HOME=originalHome;
      if(originalTmp===undefined)delete process.env.TMPDIR;else process.env.TMPDIR=originalTmp;
    }
  }
  report.passed=report.runtimes.every(result=>result.passed&&result.temporaryDataRemoved);
}catch(error){report.error=String(error?.stack || error);process.exitCode=1;}
finally{
  if(originalHome===undefined)delete process.env.HOME;else process.env.HOME=originalHome;
  if(originalTmp===undefined)delete process.env.TMPDIR;else process.env.TMPDIR=originalTmp;
  report.finishedAt=new Date().toISOString();
  await mkdir(path.dirname(reportPath),{recursive:true});await writeFile(reportPath,JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({passed:report.passed,versions:report.runtimes.map(r=>r.runtimeVersion),reportPath}));
  if(report.error)console.error(report.error);
}
