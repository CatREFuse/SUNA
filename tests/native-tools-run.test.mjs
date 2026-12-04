import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';

async function until(check,timeout=3000){const end=Date.now()+timeout;while(!check()){if(Date.now()>end)throw new Error('Fixture timed out');await new Promise(resolve=>setTimeout(resolve,5));}}
async function fixture(t,{capability=true,hold=false}={}){
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-native-run-')),token='private-native-run-fixture-token-123456',runId=randomUUID();
  const holder={events:[],sequence:0,posts:[],decisions:[],status:'running',observed:[],visible:[],core:[],revocations:0,cancels:0,capability:true};
  const push=(type,value)=>holder.events.push({type,sequence:++holder.sequence,...value});
  const visible=()=>{if(!holder.visibleQueued){holder.visibleQueued=true;push('tool-call',{name:'send_message',callId:'client-send-call',args:{text:'ordinary send remains available'}});}};
  const server=http.createServer(async(req,res)=>{
    if(req.headers.authorization!==`Bearer ${token}`){res.writeHead(401);res.end('{}');return;}
    let body;if(req.method==='POST'){let bytes='';for await(const chunk of req)bytes+=chunk;body=JSON.parse(bytes);holder.posts.push({path:req.url,body});}
    const send=(value,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
    if(req.url==='/health')return send({ok:true,apiVersion:1,pluginVersion:'0.3.8',runtimeVersion:'0.2.1-rc.5',pid:1234,capabilities:['dsh-native-policy-v1',...(holder.capability?['runtime-native-permissions-v2']:[])]});
    if(req.url==='/permission-presets')assert.fail('Client must never request a permission preset');
    if(req.url==='/native-tools'){
      if(holder.catalogHttpError){res.writeHead(holder.catalogHttpError);return res.end('temporary fixture response');}
      if(holder.dropCatalogSocket)return req.socket.destroy();
      if(holder.catalogHold){holder.catalogWaiting=true;await holder.catalogHold;}return send({protocolVersion:1,catalogRevision:holder.bridgeRevision??'actual-bridge-catalog',tools:[{name:'read',description:'Read',schemaDigest:'actual-schema',registered:true,available:true,enableAllowed:true}]});}
    if(req.url==='/runs'&&body.contextId==='another-context'){
      if(holder.runAuthError){res.writeHead(403);return res.end('denied');}
      if(holder.malformedRun)return res.end('not JSON');
    }
    if(req.url==='/runs'){holder.payload=body;holder.admitted=true;if(!hold)visible();return send({id:runId},202);}
    if(req.url.startsWith(`/runs/${runId}?`)){const after=Number(new URL(req.url,'http://fixture').searchParams.get('after'));return send({id:runId,status:holder.status,settled:holder.status==='completed',events:holder.events.filter(event=>event.sequence>after),text:'internal',sessionId:'session-fixture'});}
    if(req.url===`/runs/${runId}/native-authorizations`){
      if(body.action==='revoke'){holder.revocations++;visible();return send({ok:true});}if(body.action==='heartbeat'){
        holder.heartbeats=(holder.heartbeats??0)+1;
        if(holder.dropFirstReceipt&&holder.heartbeats===1)return;
        if(holder.interruptFirstReceipt&&holder.heartbeats===1){res.writeHead(200,{'content-type':'application/json'});res.write('{');setImmediate(()=>res.destroy());return;}
        return send({ok:true,active:true,expiresAt:Date.now()+10000});
      }
      assert.fail('Runtime native calls must never ask Client for a permission decision');
    }
    if(req.url===`/runs/${runId}/tools/claim`)return send({authorityRestricted:false});
    if(req.url===`/runs/${runId}/tools`){holder.status='completed';return send({ok:true});}
    if(req.url===`/runs/${runId}/cancel`){holder.cancels++;holder.status='completed';return send({ok:true});}
    send({error:'Unknown fixture route'},404);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const discoveryFile=path.join(dataDir,'connection.json');await writeFile(discoveryFile,JSON.stringify({endpoint:`http://127.0.0.1:${server.address().port}`,token,pid:1234,createdAt:'fixture'}));
  await writeFile(path.join(dataDir,'runtime-external.json'),JSON.stringify({mode:'external',discoveryFile,provider:'fixture',model:'fixture'}));
  const runtime=createDshRuntime({dataDir,runtimeDir:path.join(dataDir,'missing-runtime')});
  const initial=await runtime.getNativeTools();await runtime.setNativeTools({expectedVersion:initial.version,targetId:initial.targetId,generation:initial.generation,catalogRevision:initial.catalogRevision,changes:[{id:'native:read',enabled:true}]});
  holder.capability=capability;
  const core=new AbortController();
  t.after(async()=>{core.abort();await runtime.close();await new Promise(resolve=>server.close(resolve));await rm(dataDir,{recursive:true,force:true});});
  const run=extra=>runtime.run({contextId:'character:conversation',character:{id:'role'},conversation:{id:'conv'},prompt:'fixture',input:'fixture',runtimeNative:{signal:core.signal,confirmed:true},nativeAccess:{authorize:()=>assert.fail('Client lease path must not run')},onEvent:event=>holder.observed.push(event),tools:{send_message:async args=>{holder.visible.push(args.text);return {ok:true};}},...extra});
  return {runtime,holder,core,run};
}

test('Native tool admission sends no Client execution preset',async t=>{
 const {runtime,holder,run}=await fixture(t);assert.equal(await runtime.isNativeToolEnabled('native:read'),true);assert.equal(await runtime.isNativeToolEnabled('native:unknown'),false);assert.equal((await run()).status,'completed');
 assert.deepEqual(holder.payload.nativeTools,{protocol:'SUNA_RUNTIME_NATIVE_V2',allow:['read'],catalogRevision:'actual-bridge-catalog'});assert.equal(holder.payload.runtimePermission,undefined);assert.equal(holder.decisions.length,0);assert.deepEqual(holder.visible,['ordinary send remains available']);assert.equal(holder.cancels,0);
});
test('external bridge cannot receive a development network claim',async t=>{
 const {holder,run}=await fixture(t);
 await assert.rejects(run({developmentNetwork:true,assertDevelopmentNetwork:()=>true}),
  {code:'RUNTIME_PERMISSION_UNAVAILABLE'});
 assert.equal(holder.posts.some(post=>post.path==='/runs'),false);
});
test('public reads and no-op writes preserve a live binding until the bridge catalog actually changes',async t=>{
  const {runtime,holder,run}=await fixture(t,{hold:true});
  const pending=run();
  await until(()=>holder.posts.some(post=>post.body?.action==='heartbeat'));
  const state=await runtime.getNativeTools();
  const unchanged=await runtime.setNativeTools({expectedVersion:state.version,targetId:state.targetId,generation:state.generation,catalogRevision:state.catalogRevision,changes:[{id:'native:read',enabled:true}]});
  assert.deepEqual(unchanged,state);
  assert.equal('bridgeCatalogRevision' in state,false);
  assert.equal(holder.revocations,0);
  holder.bridgeRevision='updated-catalog';
  await runtime.getNativeTools();
  assert.equal((await pending).status,'completed');
  assert.equal(holder.revocations,1);
});
test('one timed-out heartbeat retries without clearing shared permissions or revoking the run',async t=>{
  const {runtime,holder,core,run}=await fixture(t,{hold:true});
  holder.dropFirstReceipt=true;
  const pending=run();
  await until(()=>holder.heartbeats>=2||holder.revocations,6500);
  assert.equal(holder.revocations,0);
  assert.equal(holder.heartbeats,2);
  assert.equal(runtime.nativeToolPermissions()[0].effectiveEnabled,true);
  core.abort();
  assert.equal((await pending).status,'completed');
  assert.deepEqual(holder.observed.filter(event=>event.type==='native-execution-revoked').map(event=>event.reason),['runtime-permission-revoked']);
});
test('a partially delivered heartbeat response retries after the wrapped socket error',async t=>{
  const {holder,run,core}=await fixture(t,{hold:true});
  holder.interruptFirstReceipt=true;
  const pending=run();
  await until(()=>holder.heartbeats>=2||holder.revocations);
  assert.equal(holder.revocations,0);
  core.abort();
  assert.equal((await pending).status,'completed');
});
test('an inconclusive catalog probe cannot admit new work or revoke the active run; confirmed auth failure revokes it',async t=>{
  const {holder,runtime,run}=await fixture(t,{hold:true});
  const pending=run();
  await until(()=>holder.heartbeats);
  holder.dropCatalogSocket=true;
  const uncertain=await runtime.getNativeTools();
  assert.equal(uncertain.status,'unavailable');
  assert.equal(uncertain.tools[0].effectiveEnabled,false);
  assert.deepEqual(Object.keys(uncertain).sort(),['catalogRevision','generation','status','targetId','tools','version']);
  holder.dropCatalogSocket=false;holder.catalogHttpError=503;
  assert.equal((await runtime.getNativeTools()).status,'unavailable');
  assert.equal(holder.revocations,0);
  holder.catalogHttpError=401;
  await runtime.getNativeTools();
  assert.equal((await pending).status,'completed');
  assert.deepEqual(holder.observed.filter(e=>e.type==='native-execution-revoked').map(e=>e.reason),['bridge-auth-rejected']);
});
test('RPC parse error in another run cannot revoke a healthy active lease',async t=>{
  const {holder,core,run}=await fixture(t,{hold:true});
  const pending=run();
  await until(()=>holder.heartbeats);
  holder.malformedRun=true;
  await assert.rejects(run({contextId:'another-context'}),SyntaxError);
  core.abort();
  assert.equal((await pending).status,'completed');
  assert.deepEqual(holder.observed.filter(e=>e.type==='native-execution-revoked').map(e=>e.reason),['runtime-permission-revoked']);
});
test('a non-JSON auth denial remains authoritative across runs on the exact connection',async t=>{
  const {holder,run}=await fixture(t,{hold:true});
  const pending=run();
  await until(()=>holder.heartbeats);
  holder.runAuthError=true;
  await assert.rejects(run({contextId:'another-context'}),{status:403});
  assert.equal((await pending).status,'completed');
  assert.deepEqual(holder.observed.filter(e=>e.type==='native-execution-revoked').map(e=>e.reason),['bridge-auth-rejected']);
});
test('an explicit withdrawal still revokes the active run during a temporarily unavailable probe',async t=>{
  const {holder,runtime,run}=await fixture(t,{hold:true});
  const pending=run();
  await until(()=>holder.heartbeats);
  holder.catalogHttpError=503;
  const state=await runtime.getNativeTools();
  const saved=await runtime.setNativeTools({expectedVersion:state.version,targetId:state.targetId,catalogRevision:state.catalogRevision,generation:state.generation,changes:[{id:'native:read',enabled:false}]});
  assert.equal(saved.tools[0].configuredEnabled,false);
  assert.equal((await pending).status,'completed');
  assert.deepEqual(holder.observed.filter(e=>e.type==='native-execution-revoked').map(e=>e.reason),['tool-disabled']);
});
for(const reason of ['disabled','runtime-edit'])test(`a live native binding revokes on ${reason}, preserving Client send`,async t=>{
 const {runtime,holder,core,run}=await fixture(t,{hold:true});const task=run();await until(()=>holder.admitted);
 if(reason==='disabled'){const state=await runtime.getNativeTools();await runtime.setNativeTools({expectedVersion:state.version,targetId:state.targetId,generation:state.generation,catalogRevision:state.catalogRevision,changes:[{id:'native:read',enabled:false}]});}else core.abort();
 assert.equal((await task).status,'completed');assert.ok(holder.revocations>=1);assert.equal(holder.decisions.length,0);assert.equal(holder.cancels,0);assert.equal(holder.visible.length,1);
});
for(const scope of ['legacy-unconfirmed','old-bridge'])test(`${scope} cannot enter native execution or fall back to Client approval`,async t=>{
 const f=await fixture(t,{capability:scope!=='old-bridge'});await f.run(scope==='legacy-unconfirmed'?{runtimeNative:{signal:f.core.signal,confirmed:false}}:{});assert.equal(f.holder.payload.nativeTools,undefined);assert.equal(f.holder.decisions.length,0);assert.equal(f.holder.visible.length,1);
});
test('disconnect revokes the bound original native run without cancelling Client reply flow',async t=>{
 const {runtime,holder,run}=await fixture(t,{hold:true});const pending=run();await until(()=>holder.admitted);await runtime.stop();assert.equal((await pending).status,'completed');assert(holder.revocations>=1);assert.equal(holder.cancels,0);assert.equal(await runtime.isNativeToolEnabled('native:read'),false);
});
test('Client name collisions never become native aliases',async t=>{
 const {holder,run}=await fixture(t);await run({tools:{read:async()=>assert.fail('must not be native'),send_message:async args=>{holder.visible.push(args.text);return{ok:true};}}});assert.deepEqual(holder.payload.nativeTools.allow,[]);assert.equal(holder.decisions.length,0);
});
test('Runtime revocation during asynchronous catalog lookup removes native tools before admission',async t=>{
 const {holder,core,run}=await fixture(t);let release;holder.catalogHold=new Promise(resolve=>release=resolve);const pending=run();await until(()=>holder.catalogWaiting);core.abort();release();assert.equal((await pending).status,'completed');assert.deepEqual(holder.payload.nativeTools.allow,[]);assert.equal(holder.decisions.length,0);
});
