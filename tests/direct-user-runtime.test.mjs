import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';import path from 'node:path';import os from 'node:os';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
async function until(check){for(let i=0;i<150;i++){if(check())return;await new Promise(r=>setTimeout(r,5))}assert.fail('runtime did not enter')}
async function fixture(t,{unsupported=false,wrongReceipt=false}={}){
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-direct-user-rpc-'));let polls=0,done=false;const inputs=[],paths=[];
 const server=http.createServer(async(req,res)=>{paths.push(req.url);assert.equal(req.headers.authorization,'Bearer isolated-fixture');res.setHeader('content-type','application/json');
  if(req.url==='/health'){res.end(JSON.stringify({ok:true,pluginVersion:'0.5.0',apiVersion:1,capabilities:['direct-user-steer-v1']}));return;}
  if(req.url==='/runs'){for await(const _ of req){}res.end(JSON.stringify({id:'native-run'}));return;}
  if(req.url==='/user-inputs'){let raw='';for await(const c of req)raw+=c;inputs.push(JSON.parse(raw));if(unsupported)res.statusCode=404;res.end(JSON.stringify(unsupported?{error:'unsupported'}:{accepted:true,runId:wrongReceipt?'other-run':'native-run',deliveryId:inputs.at(-1).deliveryId,appliedMode:'steer'}));return;}
  if(req.url.startsWith('/runs/native-run?')){polls++;res.end(JSON.stringify({status:done?'completed':'running',settled:done,sessionId:'session',events:[],modelCalls:[]}));return;}
  if(req.url==='/runs/native-run/cancel'){done=true;res.end('{}');return;}
  res.statusCode=404;res.end('{}');
 });await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const discovery=path.join(root,'connection.json');await writeFile(discovery,JSON.stringify({endpoint:`http://127.0.0.1:${server.address().port}`,token:'isolated-fixture',pid:process.pid}));
 const provider={id:'configured',kind:'dsh',models:[{id:'official::actual',upstreamProvider:'official',upstreamModel:'actual'}]};const registry={internalState:async()=>({providers:[provider]}),resolve:async()=>({provider,model:provider.models[0],selection:{providerId:'configured',modelId:'official::actual'}})};
 const runtime=createDshRuntime({dataDir:path.join(root,'client'),registry});await runtime.connectExternal({discoveryFile:discovery});
 t.after(async()=>{done=true;await runtime.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await rm(root,{recursive:true,force:true})});
 return {runtime,inputs,paths,ready:()=>until(()=>polls>0),finish:()=>done=true};
}
test('actual runtime transport binds exact core/native run, sends only protected user endpoint and never restricts authority',async t=>{
 const f=await fixture(t);let restricted=0;const run=f.runtime.run({runId:'core-run',contextId:'context',input:'initial',onAuthorityRestricted:()=>restricted++});await f.ready();
 assert.equal((await f.runtime.deliverUserInput({contextId:'context',coreRunId:'stale-core',deliveryId:'d',content:'supplement'})).reason,'idle');assert.equal(f.inputs.length,0);
 assert.equal((await f.runtime.deliverUserInput({contextId:'context',coreRunId:'core-run',deliveryId:'d',content:'[主用户] supplement'})).accepted,true);
 assert.deepEqual(f.inputs,[{contextId:'context',expectedRunId:'native-run',deliveryId:'d',content:'[主用户] supplement'}]);assert.equal(restricted,0);assert.equal(f.paths.includes('/inputs'),false);f.finish();await run;
 assert.equal((await f.runtime.deliverUserInput({contextId:'context',coreRunId:'core-run',deliveryId:'later',content:'later'})).accepted,false);assert.equal(f.inputs.length,1);
});
test('old bridge fails explicitly; no TTUF fallback and no guessed ownership fields',async t=>{
 const f=await fixture(t,{unsupported:true});const run=f.runtime.run({runId:'core',contextId:'context',input:'initial'});await f.ready();
 await assert.rejects(f.runtime.deliverUserInput({contextId:'context',coreRunId:'core',deliveryId:'d',content:'supplement'}),{code:'DIRECT_STEER_UNAVAILABLE',definite:true});assert.equal(f.inputs.length,1);assert.equal(f.paths.includes('/inputs'),false);f.finish();await run;
});

test('a mismatched accepted acknowledgement is unknown and never falls back to another dispatch',async t=>{const f=await fixture(t,{wrongReceipt:true});const run=f.runtime.run({runId:'core',contextId:'context',input:'initial'});await f.ready();await assert.rejects(f.runtime.deliverUserInput({contextId:'context',coreRunId:'core',deliveryId:'d',content:'supplement'}),{code:'DIRECT_INPUT_UNCERTAIN'});assert.equal(f.inputs.length,1);assert.equal(f.paths.includes('/inputs'),false);f.finish();await run;});
