import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {createDshPluginManagementClient} from '../src/runtime/dsh-plugin-management-client.mjs';
import {createManagementVerifier} from '../plugins/suna-dsh/plugin-management-auth.mjs';
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve}};
async function fixture(t,handle=async input=>input){
 const dir=await mkdtemp('/private/tmp/suna-management-client-');
 const state={connection:{endpoint:'http://127.0.0.1:12345',token:'synthetic-token'},external:false,closing:false,stopEpoch:0,busy:false};
 let config,verifier;const calls=[];
 const client=createDshPluginManagementClient({getContext:async()=>({...state}),pollMs:5,fetchImpl:async(url,options)=>{
  assert.equal(options.redirect,'error');const pathname=new URL(url).pathname;calls.push(pathname);
  assert.equal(options.headers.authorization,'Bearer synthetic-token');
  if(pathname==='/health')return Response.json(await handle({method:'health',value:{ok:true,pluginManagementTargetId:config.targetId,pluginManagementGeneration:'fixture-generation',capabilities:['dsh-plugin-management-v1']}}));
  assert.equal(pathname,'/plugin-management');verifier.verify({method:options.method,pathname,headers:options.headers,body:options.body});
  const value=await handle(JSON.parse(options.body));return Response.json(value);
 }});
 config=await client.profileConfiguration({root:dir,directory:dir,node:process.execPath});verifier=createManagementVerifier(config.publicKey);
 t.after(async()=>{client.reset();await rm(dir,{recursive:true,force:true})});
 const binding={targetId:config.targetId,generation:'fixture-generation'};
 const input={method:'dsh.configure',params:{...binding,requestId:'fixture-configure',expectedRevision:'revision-1',entryId:'fixture',changes:[{path:['token'],op:'set',value:'synthetic-private-value'}]}};
 return {client,state,config,calls,input,binding};
}
const normal=input=>input.method==='health'?input.value:input;

test('connection change after dispatched write returns only an unknown operation summary',async t=>{
 const arrived=deferred(),release=deferred();let writes=0;
 const f=await fixture(t,async input=>{if(input.method==='health')return input.value;writes++;arrived.resolve();await release.promise;return {state:'completed',application:'applied'}});
 const request=f.client.request(f.input);await arrived.promise;f.state.stopEpoch++;f.state.connection={...f.state.connection};release.resolve();
 const result=await request;assert.equal(result.state,'unknown');assert.equal(result.requestId,f.input.params.requestId);assert.equal(writes,1);assert(!JSON.stringify(result).includes('synthetic-private-value'));assert(!('changes'in result));assert(!('expectedRevision'in result));
 assert(!JSON.stringify(f.config).includes('PRIVATE KEY'));
});

test('connection change after a read rejects stale data',async t=>{
 const arrived=deferred(),release=deferred();
 const f=await fixture(t,async input=>{if(input.method==='health')return input.value;arrived.resolve();await release.promise;return {state:'pending'}});
 const request=f.client.request({method:'dsh.operation',params:{...f.binding,requestId:'fixture-read'}});await arrived.promise;f.state.stopEpoch++;release.resolve();
 await assert.rejects(request,{code:'DSH_PLUGIN_TARGET_CHANGED'});
});

test('busy state entering during health prevents dispatch of the write',async t=>{
 const arrived=deferred(),release=deferred();
 const f=await fixture(t,async input=>{if(input.method==='health'){arrived.resolve();await release.promise;return input.value}throw Error('must not dispatch')});
 const request=f.client.request(f.input);await arrived.promise;f.state.busy=true;release.resolve();await assert.rejects(request,{code:'DSH_PLUGIN_BUSY'});assert.deepEqual(f.calls,['/health']);
});

test('Host settles a pending operation by reads without UI polling or write replay',async t=>{
 let writes=0,reads=0;
 const f=await fixture(t,async input=>{if(input.method==='health')return input.value;if(input.method==='dsh.configure'){writes++;return {...input.params,method:input.method,state:'pending'}}reads++;return {...input.params,method:'dsh.configure',state:'completed',application:'applied'}});
 await f.client.request(f.input);assert.equal(f.client.busy(),true);
 for(let i=0;i<100&&f.client.busy();i++)await new Promise(resolve=>setTimeout(resolve,5));
 assert.equal(f.client.busy(),false);assert.equal(writes,1);assert.equal(reads,1);
});

test('unknown transport outcome keeps a reservation and permits explicit read settlement without replay',async t=>{
 let writes=0,reads=0;
 const f=await fixture(t,async input=>{if(input.method==='health')return input.value;if(input.method==='dsh.configure'){writes++;throw Error('transport failure')}reads++;return {...input.params,method:'dsh.configure',state:'completed',application:'applied'}});
 const unknown=await f.client.request(f.input);assert.equal(unknown.state,'unknown');assert.equal(f.client.busy(),true);assert(!JSON.stringify(unknown).includes('synthetic-private-value'));
 await assert.rejects(f.client.request({...f.input,params:{...f.input.params,requestId:'fixture-second-write'}}),{code:'DSH_PLUGIN_BUSY'});
 await f.client.request({method:'dsh.operation',params:{...f.binding,requestId:f.input.params.requestId}});assert.equal(f.client.busy(),false);assert.equal(writes,1);assert.equal(reads,1);
});

test('disconnected and external contexts return accurate states without network or startup',async t=>{
 const f=await fixture(t,normal);f.state.connection=null;const disconnected=await f.client.request({method:'context',params:{}});assert.equal(disconnected.status,'disconnected');assert.equal(typeof disconnected.targetId,'string');assert.equal(typeof disconnected.revision,'string');assert.equal(disconnected.generation,null);
 f.state.connection={endpoint:'http://127.0.0.1:12345',token:'synthetic-token'};f.state.external=true;assert.equal((await f.client.request({method:'context',params:{}})).status,'unsupported');assert.deepEqual(f.calls,[]);
});

test('reading an unknown unowned request remains read-only and never reserves the Host',async t=>{
 const f=await fixture(t,async input=>input.method==='health'?input.value:{...input.params,method:'dsh.operation',state:'unknown'});
 const result=await f.client.request({method:'dsh.operation',params:{...f.binding,requestId:'fixture-never-admitted'}});assert.equal(result.state,'unknown');assert.equal(f.client.busy(),false);
});

test('a pending duplicate queries its original receipt while a different body conflicts without replay',async t=>{
 let writes=0;const f=await fixture(t,async input=>{if(input.method==='health')return input.value;if(input.method==='dsh.configure')writes++;return {targetId:input.params.targetId,generation:input.params.generation,requestId:input.params.requestId,method:'dsh.configure',state:'pending'}});
 await f.client.request(f.input);const result=await f.client.request(f.input);assert.equal(result.state,'pending');assert.equal(writes,1);
 await assert.rejects(f.client.request({...f.input,params:{...f.input.params,changes:[{path:['token'],op:'set',value:'changed'}]}}),{code:'DSH_PLUGIN_CONFLICT'});assert.equal(writes,1);
});
