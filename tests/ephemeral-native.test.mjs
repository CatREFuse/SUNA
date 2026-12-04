import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createEphemeralImageRelay} from '../src/runtime/ephemeral-images.mjs';
import {createNativeImageTransport} from '../plugins/suna-dsh/ephemeral-native.mjs';
import {createModelProviders} from '../plugins/suna-dsh/model-providers.mjs';
import {resolveRuntimeModelDependencies} from '../src/runtime/runtime-dependencies.mjs';
const route='suna-openai',model='gpt-6.1-sol',data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1sAAAAASUVORK5CYII=';
const capture=()=>({mime:'image/png',data,width:1,height:1,grantRevision:1});
const sse=events=>new Response(events.map(e=>`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}});
const done=()=>sse([{type:'response.created',response:{id:'resp_native'}},{type:'response.output_item.done',output_index:0,item:{type:'message',id:'msg_native',role:'assistant',status:'completed',content:[{type:'output_text',text:'native done',annotations:[]}]}},{type:'response.completed',response:{id:'resp_native',model,status:'completed',output:[],usage:{input_tokens:1,output_tokens:1,total_tokens:2}}}]);
async function fixture(t,fetchImpl){
 const wires=[],relay=await createEphemeralImageRelay({protocol:'openai-responses',fetchImpl:fetchImpl??(async(url,options)=>{assert.equal(String(url),'https://api.openai.com/v1/responses');wires.push({headers:options.headers,payload:JSON.parse(options.body)});return done();})});
 const tokenEnv='SUNA_NATIVE_TEST_TOKEN';process.env[tokenEnv]=relay.token;
 t.after(async()=>{delete process.env[tokenEnv];await relay.close();});
 const config={endpoint:relay.endpoint,tokenEnv},ctx={llm:{resolveModelInfo:async()=>({inputModalities:['text','image']})}};
 const transport=createNativeImageTransport(ctx,config),run={id:'run-a',sessionId:'session-a'};
 const lease=relay.prepare({contextId:'context-a',provider:route,model,imageAccess:{characterId:'a',conversationId:'c',getGrant:()=>({allowed:true,revision:1}),capture}});
 await transport.start(run,{provider:route,model,contextId:'context-a',imageLeaseId:lease.id});
 const request=(purpose='conversation')=>transport.fetchFor({sessionId:run.sessionId,purpose});
 const wire=(fetcher=request(),payload={model,input:[{role:'user',content:'test'}]})=>fetcher('https://api.openai.com/v1/responses',{method:'POST',headers:{authorization:'Bearer oauth-only','content-type':'application/json','openai-beta':'responses=v1','x-suna-token':'never-forward','host':'evil.invalid'},body:JSON.stringify(payload)});
 return {relay,lease,transport,run,ctx,config,wires,wire,request};
}
test('native Responses lease injects only conversation wire data and preserves OAuth headers',async t=>{
 const f=await fixture(t);await f.lease.captureImage();
 await (await f.wire(f.request('session-title'))).text();await (await f.wire()).text();
 assert.equal(f.wires[0].payload.input.length,1);assert.equal(f.wires[1].payload.input.at(-1).content[1].image_url,'data:image/png;base64,'+data);
 assert.equal(f.wires[1].headers.authorization,'Bearer oauth-only');assert.equal(f.wires[1].headers['openai-beta'],'responses=v1');assert.equal(f.wires[1].headers.host,undefined);assert.equal(f.wires[1].headers['x-suna-token'],undefined);
 const old=f.request();await f.transport.restrict(f.run);await (await f.wire()).text();assert.equal(f.wires.at(-1).payload.input.length,1);await assert.rejects(f.lease.captureImage(),{code:'tool.disabled'});
 await f.transport.end(f.run);await assert.rejects(f.wire(old),/run ended/);assert.throws(()=>f.request(),/run ended/);
});
test('native transport rejects endpoint/model mismatch and stale run fetch after asynchronous request decoding',async t=>{
 const f=await fixture(t),send=f.request();await assert.rejects(send('https://evil.invalid/v1/responses',{method:'POST'}),/endpoint/);await assert.rejects(f.wire(send,{model:'wrong',input:[]}),/model binding/);assert.equal(f.wires.length,0);
});
test('native Responses relay strips HTTP errors, stream failures and fragmented image echoes',async t=>{
 for(const kind of ['http','error','failed','echo']){
  const f=await fixture(t,async()=>kind==='http'?new Response(data,{status:400}):kind==='error'?sse([{type:'error',message:data}]):kind==='failed'?sse([{type:'response.failed',response:{error:{message:data}}}]):sse([{type:'response.output_text.delta',delta:data.slice(0,30)},{type:'response.output_text.delta',delta:data.slice(30)}]));
  await f.lease.captureImage();const response=await f.wire(),text=await response.text();assert(!text.includes(data.slice(0,30)));assert(!text.includes(data.slice(30)));assert.match(text,/PROVIDER_/);
 }
});
test('real native PiAiAdapter keeps OAuth Responses restrictions and no pixels in replay across screenshot and steer',async t=>{
 const dependencies=await resolveRuntimeModelDependencies(process.env.SUNA_TEST_RUNTIME_DIR||'runtime/dsh');
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-native-adapter-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const credentials={kind:'grant',payload:{type:'oauth',access:'fixture-oauth',refresh:'fixture-refresh',expires:Date.now()+3600000,clientId:'fixture',scopes:['chatgpt.tokens.use.direct']}};await writeFile(path.join(root,'client-openai.json'),JSON.stringify(credentials));
 const f=await fixture(t);await f.transport.end(f.run);let adapter;
 const ctx={llm:{registerAdapter(_ids,value){adapter=value;},resolveModelInfo:async(provider,model)=>adapter.resolveModel(provider,model)}};
 const service=createModelProviders(ctx,{...dependencies,model,credentialDir:root,ephemeral:f.config},root);await service.ready();t.after(()=>service.close());
 const lease=f.relay.prepare({contextId:'native-context',provider:route,model,imageAccess:{characterId:'a',conversationId:'native',getGrant:()=>({allowed:true,revision:1}),capture}});
 const run={id:'native-run',sessionId:'native-session'};await service.imageAdapter.start(run,{provider:route,model,contextId:'native-context',imageLeaseId:lease.id});await lease.captureImage();
 const request={provider:route,model,sessionId:run.sessionId,purpose:'conversation',messages:[{role:'user',content:[{type:'text',text:'fixture'}]}],tools:[],reasoningEffort:'medium',maxTokens:500,temperature:0.5};
 const prepared=await adapter.prepareCall(route,model);const chunks=[];for await(const chunk of prepared.stream(request))chunks.push(chunk);assert.notEqual(chunks.find(c=>c.type==='finish')?.reason.kind,'error',JSON.stringify(chunks));
 assert.equal(f.wires[0].headers.authorization,'Bearer fixture-oauth');assert.equal(f.wires[0].payload.input.at(-1).content[1].type,'input_image');assert.equal(f.wires[0].payload.store,false);assert.equal(f.wires[0].payload.reasoning.effort,'medium');assert.equal(f.wires[0].payload.max_output_tokens,undefined);assert.equal(f.wires[0].payload.temperature,undefined);
 assert(!JSON.stringify({chunks,request}).includes(data));
 await service.imageAdapter.restrict(run);for await(const chunk of adapter.stream(request))assert(!JSON.stringify(chunk).includes(data));assert(!JSON.stringify(f.wires.at(-1).payload).includes(data));await service.imageAdapter.end(run);
 assert.deepEqual(JSON.parse(await readFile(path.join(root,'client-openai.json'),'utf8')),credentials);
});
test('native image permissions are rechecked on wire and revoked mid-request without affecting other sessions',async t=>{
 let revision=1,canceled=0,entered;
 const ready=new Promise(resolve=>entered=resolve);
 const f=await fixture(t,async(_url,options)=>{entered();return new Promise((resolve,reject)=>{options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true});});});
 await f.transport.end(f.run);
 const lease=f.relay.prepare({contextId:'revoke',provider:route,model,cancel:()=>canceled++,imageAccess:{characterId:'a',conversationId:'revoke',getGrant:()=>({allowed:true,revision}),capture}});
 const run={id:'revoke-run',sessionId:'revoke-session'};await f.transport.start(run,{provider:route,model,contextId:'revoke',imageLeaseId:lease.id});await lease.captureImage();
 const wire=()=>f.wire(f.transport.fetchFor({sessionId:run.sessionId,purpose:'conversation'}));
 revision=2;assert.equal((await wire()).status,410);assert.equal(canceled,1);
 const lease2=f.relay.prepare({contextId:'revoke2',provider:route,model,cancel:()=>canceled++,imageAccess:{characterId:'a',conversationId:'revoke2',getGrant:()=>({allowed:true,revision:1}),capture}});
 const run2={id:'revoke-run2',sessionId:'revoke-session2'};await f.transport.start(run2,{provider:route,model,contextId:'revoke2',imageLeaseId:lease2.id});await lease2.captureImage();
 const pending=f.wire(f.transport.fetchFor({sessionId:run2.sessionId,purpose:'conversation'}));await ready;f.relay.revoke({characterId:'a',conversationId:'revoke2'});assert.equal((await pending).status,410);assert.equal(canceled,2);
});
test('native session binding rejects cross-model/run and excludes pixels from an independent session',async t=>{
 const f=await fixture(t);await f.lease.captureImage();
 const other=f.relay.prepare({contextId:'other',provider:route,model});const run={id:'other-run',sessionId:'other-session'};await f.transport.start(run,{provider:route,model,contextId:'other',imageLeaseId:other.id});
 await (await f.wire(f.transport.fetchFor({sessionId:run.sessionId,purpose:'conversation'}))).text();assert.equal(f.wires[0].payload.input.length,1);
 const response=await fetch(f.relay.endpoint+'/v1/responses',{method:'POST',headers:{authorization:'Bearer '+f.relay.token,'content-type':'application/json','x-suna-run':f.run.id,'x-suna-session':run.sessionId,'x-suna-purpose':'conversation'},body:JSON.stringify({headers:{authorization:'Bearer fixture'},payload:{model,input:[]}})});assert.equal(response.status,410);assert.equal(f.wires.length,1);
});

test('native image injection requires an explicit conversation purpose and freezes it per call',async t=>{
 const f=await fixture(t);await f.lease.captureImage();
 for(const purpose of [undefined,null,'','unknown','summary','session-title']){
  const fetcher=f.transport.fetchFor({sessionId:f.run.sessionId,...(purpose===undefined?{}:{purpose})});await (await f.wire(fetcher)).text();assert.equal(f.wires.at(-1).payload.input.length,1,String(purpose));
 }
 const request={sessionId:f.run.sessionId};const bound=f.transport.fetchFor(request);request.purpose='conversation';await (await f.wire(bound)).text();assert.equal(f.wires.at(-1).payload.input.length,1);
 await (await f.wire(f.request('conversation'))).text();assert.equal(f.wires.at(-1).payload.input.at(-1).content[1].type,'input_image');
});
test('official Agent-loop marker classifies only the bound main iterator through envelope cloning',async t=>{
 const {createRequire}=await import('node:module'),{pathToFileURL}=await import('node:url');
 const dependencies=await resolveRuntimeModelDependencies(process.env.SUNA_TEST_RUNTIME_DIR||'runtime/dsh');
 const llm=await import(pathToFileURL(createRequire(dependencies.adapterPath).resolve('@deepseek-ai/dsh-llm')).href);
 const f=await fixture(t);await f.lease.captureImage();let middleware;
 f.ctx.on=(name,handler)=>{assert.equal(name,'llm/stream');middleware=handler;};f.transport.installMainClassifier(llm.isAgentLoopRequest);
 async function dispatch(request){const stream=middleware(request,()=>({async *[Symbol.asyncIterator](){await Promise.resolve();const copied={...request};assert.equal(llm.isAgentLoopRequest(copied),false);const response=await f.wire(f.transport.fetchFor(copied));await response.text();yield 'done';}}));for await(const value of stream)assert.equal(value,'done');}
 const bound={provider:route,model,sessionId:f.run.sessionId};
 await dispatch(llm.markAgentLoopRequest(Object.freeze({...bound})));assert.equal(f.wires.at(-1).payload.input.at(-1).content[1].type,'input_image');
 await dispatch({...bound});assert.equal(f.wires.at(-1).payload.input.length,1);
 for(const purpose of ['compaction','unknown','']){await dispatch(llm.markAgentLoopRequest({...bound,purpose}));assert.equal(f.wires.at(-1).payload.input.length,1);}
 await dispatch(llm.markAgentLoopRequest({...bound,provider:'other'}));assert.equal(f.wires.at(-1).payload.input.length,1);
 // Nested auxiliary dispatch must mask, not inherit, the outer main scope.
 const outer=middleware(llm.markAgentLoopRequest({...bound}),()=>({async *[Symbol.asyncIterator](){await dispatch({...bound});yield 'done';}}));for await(const value of outer)assert.equal(value,'done');assert.equal(f.wires.at(-1).payload.input.length,1);
 // A forged familiar marker property is not the distribution-owned WeakSet.
 await dispatch({...bound,isAgentLoopRequest:true,purpose:undefined});assert.equal(f.wires.at(-1).payload.input.length,1);
});
