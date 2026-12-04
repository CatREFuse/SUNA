import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {setImmediate as immediate} from 'node:timers/promises';
import {createZip,sha256} from '../src/channels/archive.mjs';
import {ToolPluginHost} from '../src/plugins/tool-host.mjs';

// No actual worker, Codex process, network, model or account is used.
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done});return {promise,resolve};};
const ID='suna-cancel-test',TOOL='suna_cancel_probe';
const source="export function execute(name,args,{call}){return call('image.generate',args)}";
const parameters={type:'object',properties:{prompt:{type:'string',minLength:1,maxLength:100}},required:['prompt'],additionalProperties:false};
const manifest={id:ID,name:'Cancellation probe',version:'1.0.0',kind:'tool',runtime:'node',apiVersion:1,entry:'index.mjs',capabilities:['image.generate'],configSchema:{providerId:{type:'text',label:'Provider',required:true}},tools:[{name:TOOL,description:'Cancellation fixture',parameters,terminate:false,timeoutMs:5000}],files:{'index.mjs':sha256(Buffer.from(source))}};
function childFactory(){
 const children=[];
 const forkProcess=()=>{
  const child=new EventEmitter(),closed=deferred(),rpcs=new Map();let sequence=0;
  Object.assign(child,{connected:true,messages:[],closed:closed.promise,exited:false});
  child.exit=()=>{if(child.exited)return;child.exited=true;child.connected=false;child.emit('close',0);closed.resolve();};
  child.kill=()=>{child.exit();return true;};
  child.send=(message,callback=()=>{})=>{
   child.messages.push(structuredClone(message));callback();
   queueMicrotask(()=>{
    if(child.exited)return;
    if(message.type==='start')child.emit('message',{type:'ready'});
    else if(message.type==='invoke'){
     const id='rpc-'+(++sequence);rpcs.set(id,message.callId);
     child.emit('message',{type:'rpc',id,callId:message.callId,method:'image.generate',payload:message.args});
    }else if(message.type==='cancel'){
     // Worker completion is deliberately earlier than host-side cleanup.
     child.emit('message',{type:'result',callId:message.callId,result:{ok:true,media:{src:'late-worker-claim.png'}}});
    }else if(message.type==='reply'){
     const callId=rpcs.get(message.id);if(callId)child.emit('message',{type:'result',callId,...(message.error?{error:message.error}:{result:message.result})});
    }else if(message.type==='stop')child.exit();
   });return true;
  };
  children.push(child);return child;
 };
 return {forkProcess,children};
}
async function fixture(t,{optIn=true,onServiceEnter=()=>{}}={}){
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'suna-plugin-cancel-fixture-'))),gates=new Map(),calls=[],children=childFactory(),publications=[];
 const gateFor=prompt=>{if(!gates.has(prompt))gates.set(prompt,{entered:deferred(),aborted:deferred(),release:deferred(),cleaned:false,scope:null});return gates.get(prompt);};
 const service=async(args,scope)=>{
  const gate=gateFor(args.prompt);gate.scope=scope;calls.push(args.prompt);gate.entered.resolve(scope);onServiceEnter(scope,args);
  const aborted=()=>gate.aborted.resolve();scope.signal.addEventListener('abort',aborted,{once:true});if(scope.signal.aborted)aborted();
  try{await gate.release.promise;gate.cleaned=true;return {ok:true,status:'completed',media:{src:'generated/'+args.prompt+'.png'}};}
  finally{scope.signal.removeEventListener('abort',aborted);}
 };
 if(optIn)service.awaitCancellation=true;
 const host=new ToolPluginHost({pluginRoot:path.join(root,'plugins'),services:{'image.generate':service},forkProcess:children.forkProcess});
 const bindings=[];t.after(async()=>{for(const gate of gates.values())gate.release.resolve();for(const bound of bindings)await bound.dispose();await host.close();await fs.rm(root,{recursive:true,force:true});});
 await host.init();const archive=path.join(root,'plugin.zip');await fs.writeFile(archive,createZip(new Map([['manifest.json',Buffer.from(JSON.stringify(manifest))],['index.mjs',Buffer.from(source)]])));
 await host.importPlugin(archive);await host.configure(ID,{providerId:'fixture-provider'});await host.start(ID);
 const bind=(runId='run',extra={})=>{const bound=host.createBindings({characterId:'role',conversationId:'conversation',triggerId:'trigger-'+runId,runId,assertCurrent:()=>true,allowed:()=>true,deadline:Date.now()+5000,...extra});bindings.push(bound);return bound;};
 const invoke=(bound,prompt)=>{
  const state={settled:false};state.promise=bound.handlers[TOOL]({prompt}).then(value=>{state.settled=true;publications.push(value);return {value}},error=>{state.settled=true;return {error}});return state;
 };
 const tick=async()=>{await immediate();await immediate();};
 return {host,bind,invoke,gateFor,calls,publications,children:children.children,tick};
}
const cancelled=outcome=>{assert(outcome.error);assert.match(outcome.error.code??outcome.error.message,/PLUGIN_CALL_CANCELLED|PLUGIN_PROCESS_EXITED|PLUGIN_HOST_CLOSED/);assert.equal(outcome.value,undefined);};

test('opt-in plugin stop acknowledges only after host cleanup even when worker has already exited',async t=>{
 const f=await fixture(t),bound=f.bind(),call=f.invoke(bound,'stop'),gate=f.gateFor('stop');await gate.entered.promise;
 let acknowledged=false;const stopping=f.host.stop(ID).then(value=>{acknowledged=true;return value});await gate.aborted.promise;await f.children[0].closed;await f.tick();
 assert.equal(gate.scope.signal.aborted,true);assert.equal(gate.cleaned,false);assert.equal(acknowledged,false);assert.equal(call.settled,false);assert.deepEqual(f.publications,[]);
 gate.release.resolve();await stopping;cancelled(await call.promise);assert.equal(gate.cleaned,true);assert.equal(f.host.listPlugins()[0].status,'stopped');assert.deepEqual(f.publications,[]);
});

test('disposing a role binding waits for its opt-in cleanup and rejects the worker early success',async t=>{
 const f=await fixture(t),bound=f.bind(),call=f.invoke(bound,'dispose'),gate=f.gateFor('dispose');await gate.entered.promise;
 let acknowledged=false;const disposing=Promise.resolve(bound.dispose()).then(()=>{acknowledged=true});await gate.aborted.promise;await f.tick();
 assert.equal(acknowledged,false);assert.equal(call.settled,false);assert.equal(gate.cleaned,false);assert.deepEqual(f.publications,[]);
 gate.release.resolve();await disposing;cancelled(await call.promise);assert.equal(gate.cleaned,true);assert.deepEqual(f.publications,[]);
});

test('binding cleanup ownership does not cancel or wait for another role run on the same plugin',async t=>{
 const f=await fixture(t),a=f.bind('a'),b=f.bind('b'),callA=f.invoke(a,'a'),callB=f.invoke(b,'b'),gateA=f.gateFor('a'),gateB=f.gateFor('b');await Promise.all([gateA.entered.promise,gateB.entered.promise]);
 let disposed=false;const disposing=Promise.resolve(a.dispose()).then(()=>{disposed=true});await gateA.aborted.promise;await f.tick();assert.equal(disposed,false);assert.equal(gateB.scope.signal.aborted,false);assert.equal(callB.settled,false);
 gateA.release.resolve();await disposing;cancelled(await callA.promise);assert.equal(disposed,true);assert.equal(callB.settled,false);assert.equal(gateB.scope.signal.aborted,false);
 gateB.release.resolve();const result=await callB.promise;assert.equal(result.value.ok,true);assert.equal(result.value.media.src,'generated/b.png');assert.equal(f.publications.length,1);
});

test('host close waits for opted-in cleanup after worker stop and cannot publish a late service result',async t=>{
 const f=await fixture(t),bound=f.bind(),call=f.invoke(bound,'close'),gate=f.gateFor('close');await gate.entered.promise;
 let acknowledged=false;const closing=f.host.close().then(()=>{acknowledged=true});assert.equal(f.host.close(),f.host.close());await gate.aborted.promise;await f.children[0].closed;await f.tick();assert.equal(acknowledged,false);assert.equal(call.settled,false);
 gate.release.resolve();await closing;cancelled(await call.promise);assert.equal(gate.cleaned,true);assert.deepEqual(f.publications,[]);
});

test('configuration replacement cannot acknowledge or expose new preferences before opt-in cleanup',async t=>{
 const f=await fixture(t),bound=f.bind(),call=f.invoke(bound,'configure'),gate=f.gateFor('configure');await gate.entered.promise;
 const before=f.host.listPlugins()[0];let acknowledged=false;const configuring=f.host.configure(ID,{providerId:'replacement-fixture'}).then(()=>{acknowledged=true});await gate.aborted.promise;await f.children[0].closed;await f.tick();
 assert.equal(acknowledged,false);assert.equal(call.settled,false);assert.equal(f.host.listPlugins()[0].configVersion,before.configVersion);assert.equal(f.host.listPlugins()[0].config.providerId,'fixture-provider');
 gate.release.resolve();await configuring;cancelled(await call.promise);assert.equal(f.host.listPlugins()[0].config.providerId,'replacement-fixture');assert.deepEqual(f.publications,[]);
});

test('unexpected worker exit cannot orphan a scope-owned host operation or bypass a later stop wait',async t=>{
 const f=await fixture(t),bound=f.bind(),call=f.invoke(bound,'worker-exit'),gate=f.gateFor('worker-exit');await gate.entered.promise;f.children[0].exit();await gate.aborted.promise;
 let acknowledged=false;const stopping=f.host.stop(ID).then(()=>{acknowledged=true});await f.tick();assert.equal(call.settled,false);assert.equal(acknowledged,false);
 gate.release.resolve();await stopping;cancelled(await call.promise);assert.equal(gate.cleaned,true);assert.deepEqual(f.publications,[]);
});

test('services without the opt-in flag keep immediate cancellation behavior while late success remains fenced',async t=>{
 const f=await fixture(t,{optIn:false}),bound=f.bind(),call=f.invoke(bound,'legacy'),gate=f.gateFor('legacy');await gate.entered.promise;
 const stopping=f.host.stop(ID);await gate.aborted.promise;await stopping;cancelled(await call.promise);assert.equal(gate.cleaned,false);assert.deepEqual(f.publications,[]);
 gate.release.resolve();await f.tick();assert.equal(gate.cleaned,true);assert.deepEqual(f.publications,[]);
});


test('an opted-in service that synchronously aborts its own parent is registered before cancellation can finish',async t=>{
 const parent=new AbortController();const f=await fixture(t,{onServiceEnter:()=>parent.abort()}),bound=f.bind('sync-abort',{signal:parent.signal}),call=f.invoke(bound,'sync-abort'),gate=f.gateFor('sync-abort');
 await gate.entered.promise;await gate.aborted.promise;await f.tick();assert.equal(call.settled,false);assert.equal(gate.cleaned,false);assert.deepEqual(f.publications,[]);
 gate.release.resolve();cancelled(await call.promise);assert.equal(gate.cleaned,true);assert.deepEqual(f.publications,[]);
});

test('deadline cancellation notifies the service immediately but handler waits for opted-in cleanup',async t=>{
 const f=await fixture(t),bound=f.bind('deadline',{deadline:Date.now()+30}),call=f.invoke(bound,'deadline'),gate=f.gateFor('deadline');await gate.entered.promise;await gate.aborted.promise;await f.tick();
 assert.equal(call.settled,false);assert.equal(gate.cleaned,false);assert.deepEqual(f.publications,[]);gate.release.resolve();const result=await call.promise;
 assert.equal(result.error?.code,'PLUGIN_CALL_TIMEOUT');assert.equal(gate.cleaned,true);assert.deepEqual(f.publications,[]);
});
