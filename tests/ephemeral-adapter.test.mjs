import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {deflateSync} from 'node:zlib';
import {createEphemeralImageRelay} from '../src/runtime/ephemeral-images.mjs';
import {installEphemeralAdapter} from '../plugins/suna-dsh/ephemeral-adapter.mjs';
import {resolveRuntimeModelDependencies} from '../src/runtime/runtime-dependencies.mjs';

const dependencies=await resolveRuntimeModelDependencies(process.env.SUNA_TEST_RUNTIME_DIR||'runtime/dsh');
const llm=await import(pathToFileURL(createRequire(dependencies.adapterPath).resolve('@deepseek-ai/dsh-llm')).href);
const {PiAiAdapter}=await import(pathToFileURL(dependencies.adapterPath).href);
const route='generic-image-fixture',model='fixture-vision';
function png(red,blue){
  const crc=data=>{let n=0xffffffff;for(const byte of data){n^=byte;for(let i=0;i<8;i++)n=(n>>>1)^((n&1)?0xedb88320:0);}return (n^0xffffffff)>>>0;};
  const chunk=(name,data)=>{const type=Buffer.from(name),length=Buffer.alloc(4),sum=Buffer.alloc(4);length.writeUInt32BE(data.length);sum.writeUInt32BE(crc(Buffer.concat([type,data])));return Buffer.concat([length,type,data,sum]);};
  const header=Buffer.alloc(13);header.writeUInt32BE(1);header.writeUInt32BE(1,4);header[8]=8;header[9]=2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.from([0,red,0,blue]))),chunk('IEND',Buffer.alloc(0))]).toString('base64');
}
const pixels={a:png(255,0),b:png(0,255)};
const images=body=>body.messages.flatMap(message=>Array.isArray(message.content)?message.content.filter(block=>block.type==='image_url').map(block=>block.image_url.url):[]);
function response(){const frame=(delta,finish_reason=null)=>`data: ${JSON.stringify({id:'fixture-response',object:'chat.completion.chunk',created:1,model,choices:[{index:0,delta,finish_reason}]})}\n\n`;return new Response(frame({role:'assistant',content:'fixture text'})+frame({},'stop')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});}

async function fixture(t){
  const wires=[],relay=await createEphemeralImageRelay({baseURL:'https://fixture.invalid/v1',apiKey:'upstream-fixture-key',fetchImpl:async(_url,options)=>{wires.push({headers:options.headers,body:JSON.parse(options.body)});return response();}});
  const tokenEnv='SUNA_GENERIC_TEST_'+randomUUID().replaceAll('-','_');process.env[tokenEnv]=relay.token;
  let adapter,middleware;const ctx={on(name,fn){assert.equal(name,'llm/stream');middleware=fn;return()=>{};},llm:{registerAdapter(ids,value){assert.deepEqual(ids,[route]);adapter=value;},resolveModelInfo:async()=>({inputModalities:['text','image']})}};
  const service=await installEphemeralAdapter(ctx,{...dependencies,provider:route,endpoint:relay.endpoint,tokenEnv,models:[{id:model,input:['text','image']}]});
  t.after(async()=>{delete process.env[tokenEnv];await relay.close();});
  const start=async(key='a',sessionId='session-'+key,runId='run-'+key,captured=true)=>{const run={id:runId,sessionId},request={provider:route,model,contextId:'context-'+key};const lease=relay.prepare({...request,imageAccess:{characterId:key,conversationId:'conversation-'+key,getGrant:()=>({allowed:true,revision:1}),capture:async()=>({mime:'image/png',data:pixels[key],width:1,height:1,grantRevision:1})}});await service.start(run,{...request,imageLeaseId:lease.id});if(captured)await lease.captureImage();return {run,request,lease,key};};
  const request=(binding,extra={})=>({provider:route,model,sessionId:binding.run.sessionId,messages:[{role:'user',content:[{type:'text',text:'synthetic test'}]}],tools:[],maxTokens:100,...extra});
  const dispatch=async(req,{marked=true,prepared=false}={})=>{const original=marked?llm.markAgentLoopRequest(Object.freeze(req)):req;const chunks=[];const stream=middleware(original,()=>({async *[Symbol.asyncIterator](){await Promise.resolve();const clone={...original};assert.equal(llm.isAgentLoopRequest(clone),false);const selected=prepared?await adapter.prepareCall(route,model):adapter;for await(const item of selected.stream(clone)){chunks.push(item);yield item;}}}));for await(const _ of stream){}assert(!chunks.some(chunk=>chunk.type==='finish'&&chunk.reason?.kind==='error'),JSON.stringify(chunks));assert(!JSON.stringify({chunks,req}).includes(pixels.a));return chunks;};
  return {relay,wires,service,start,request,dispatch,adapter,middleware:()=>middleware};
}

test('real Pi generic adapter adds images only to official bound main calls across request cloning and prepareCall',async t=>{
  const f=await fixture(t),binding=await f.start();await f.dispatch(f.request(binding));await f.dispatch(f.request(binding),{prepared:true});
  assert.equal(f.wires.length,2);for(const wire of f.wires){assert.deepEqual(images(wire.body),['data:image/png;base64,'+pixels.a]);assert.equal(wire.headers.authorization,'Bearer upstream-fixture-key');assert.equal(wire.headers['x-suna-run'],undefined);assert.equal(wire.headers['x-suna-session'],undefined);}
});

test('generic prepareCall preserves every official public field and the adapter provider retry policy',async t=>{
  const f=await fixture(t),signal=new AbortController().signal;
  const official=await PiAiAdapter.prototype.prepareCall.call(f.adapter,route,model,signal),prepared=await f.adapter.prepareCall(route,model,signal);
  assert.deepEqual(Reflect.ownKeys(prepared).sort(),Reflect.ownKeys(official).sort());
  for(const key of Reflect.ownKeys(official))if(key!=='stream')assert.deepEqual(prepared[key],official[key],String(key));
  assert.equal(Object.hasOwn(prepared,'retryPolicy'),Object.hasOwn(official,'retryPolicy'));assert.deepEqual(prepared.retryPolicy,official.retryPolicy);assert.equal(typeof prepared.stream,'function');assert.notEqual(prepared.stream,official.stream);
  // In rc2/rc5 the LlmRuntime adds its registered provider policy after calling
  // the adapter. PiAiAdapter itself exposes it through providerRetryPolicy().
  const policy=PiAiAdapter.prototype.providerRetryPolicy.call(f.adapter,route);assert.deepEqual(f.adapter.providerRetryPolicy(route),policy);assert.equal(policy.maxRetries,1);assert(policy.retryableCodes.includes('TRANSPORT'));
});

test('real Pi auxiliary, unknown, forged and unmarked conversation requests remain text-only',async t=>{
  const f=await fixture(t),binding=await f.start();
  for(const purpose of [null,'','unknown','summary','session-title','title','worker','compaction']){await f.dispatch(f.request(binding,{purpose}));assert.deepEqual(images(f.wires.at(-1).body),[],String(purpose));}
  for(const extra of [{},{purpose:'conversation'},{purpose:undefined,isAgentLoopRequest:true}]){await f.dispatch(f.request(binding,extra),{marked:false});assert.deepEqual(images(f.wires.at(-1).body),[]);}
  assert(f.wires.every(wire=>wire.body.messages.some(message=>JSON.stringify(message.content).includes('synthetic test'))));
});

test('generic adapter rejects fake session, provider and model before any upstream request',async t=>{
  const f=await fixture(t),binding=await f.start();
  for(const extra of [{sessionId:'fake'},{sessionId:{toString:()=>binding.run.sessionId}},{provider:'other'},{model:'other'}])await assert.rejects(f.dispatch(f.request(binding,extra)),/authenticated model run|binding changed/);
  assert.equal(f.wires.length,0);
});

test('simultaneous real Pi sessions cannot exchange pixels and nested auxiliary calls mask main classification',async t=>{
  const f=await fixture(t),a=await f.start(),b=await f.start('b');await Promise.all([f.dispatch(f.request(a)),f.dispatch(f.request(b))]);const observed=f.wires.map(wire=>images(wire.body)[0]);assert.deepEqual(observed.sort(),Object.values(pixels).map(value=>'data:image/png;base64,'+value).sort());
  const req=llm.markAgentLoopRequest(Object.freeze(f.request(a)));const stream=f.middleware()(req,()=>({async *[Symbol.asyncIterator](){await f.dispatch(f.request(a),{marked:false});for await(const item of f.adapter.stream({...req}))yield item;}}));for await(const _ of stream){}
  assert.deepEqual(images(f.wires.at(-2).body),[]);assert.deepEqual(images(f.wires.at(-1).body),['data:image/png;base64,'+pixels.a]);
});

test('ended or replaced run iterators cannot reuse a resumed session and new runs have no old pixels',async t=>{
  const f=await fixture(t),old=await f.start();const stale=f.adapter.stream(f.request(old))[Symbol.asyncIterator]();await f.service.end(old.run);const next=await f.start('a',old.run.sessionId,'resumed-run',false);await assert.rejects(stale.next(),/run ended/);assert.equal(f.wires.length,0);await f.dispatch(f.request(next));assert.deepEqual(images(f.wires.at(-1).body),[]);
  await f.service.end(old.run);await f.dispatch(f.request(next));assert.deepEqual(images(f.wires.at(-1).body),[],'ending an old run must not remove the new run binding');
});

test('restrict removes images while a live generic model session continues ordinary text',async t=>{
  const f=await fixture(t),binding=await f.start();await f.dispatch(f.request(binding));await f.service.restrict(binding.run);await f.dispatch(f.request(binding));assert.deepEqual(images(f.wires.at(-1).body),[]);assert.equal(f.wires.length,2);
});

test('generic purpose is frozen per call and later mutation cannot promote an auxiliary stream',async t=>{
  const f=await fixture(t),binding=await f.start(),request=f.request(binding);const iterable=f.adapter.stream(request);request.purpose='conversation';for await(const _ of iterable){}assert.deepEqual(images(f.wires[0].body),[]);
});
