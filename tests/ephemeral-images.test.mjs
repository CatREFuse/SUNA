import test from 'node:test';
import assert from 'node:assert/strict';
import {createEphemeralImageRelay} from '../src/runtime/ephemeral-images.mjs';
const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1sAAAAASUVORK5CYII=';
const capture=revision=>({mime:'image/png',data,width:1,height:1,grantRevision:revision,capturedAt:'2026-10-30T00:00:00Z',displayId:'fixture'});
async function setup(t,{fetchImpl}={}){
  const wires=[],relay=await createEphemeralImageRelay({baseURL:'https://fixture.invalid/v1',apiKey:'fixture-key',fetchImpl:fetchImpl||(async(url,options)=>{wires.push(JSON.parse(options.body));return new Response('data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});})});t.after(()=>relay.close());
  const post=(route,value,headers={})=>fetch(relay.endpoint+route,{method:'POST',headers:{authorization:'Bearer '+relay.token,'content-type':'application/json',...headers},body:JSON.stringify(value)});
  const bind=async(lease,id,capabilities=['text','image'])=>{assert.equal((await post('/control/start',{leaseId:lease.id,runId:id,sessionId:'session-'+id,contextId:'ctx-'+id,provider:'provider',model:'model',inputModalities:capabilities})).status,200);};
  const wire=(id,purpose='conversation')=>post('/v1/chat/completions',{model:'model',messages:[{role:'user',content:'test'}]},{'x-suna-run':id,'x-suna-session':'session-'+id,'x-suna-purpose':purpose});
  return {relay,post,bind,wire,wires};
}
test('relay requires control authentication, strips private transport identities and never injects auxiliary calls',async t=>{
  const f=await setup(t),lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model',imageAccess:{characterId:'a',conversationId:'c',getGrant:()=>({allowed:true,revision:3}),capture:async()=>capture(3)}});
  assert.equal((await f.post('/control/start',{}, {authorization:'Bearer wrong'})).status,401);await f.bind(lease,'a');
  const receipt=await lease.captureImage();assert.equal('data' in receipt,false);assert.equal(JSON.stringify(receipt).includes(data),false);
  await f.wire('a','session-title');await f.wire('a');assert.equal(f.wires[0].messages.length,1);assert.equal(f.wires[1].messages.at(-1).content[1].image_url.url,'data:image/png;base64,'+data);
  lease.close();assert.equal((await f.wire('a')).status,410);
});
test('permission revision changes are rechecked immediately before every wire request',async t=>{
  const f=await setup(t);let revision=1,canceled=0;
  const lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model',cancel:()=>canceled++,imageAccess:{characterId:'a',conversationId:'c',getGrant:()=>({allowed:true,revision}),capture:async()=>capture(1)}});await f.bind(lease,'a');await lease.captureImage();revision=2;
  assert.equal((await f.wire('a')).status,410);assert.equal(f.wires.length,0);assert.equal(canceled,1);await assert.rejects(lease.captureImage(),{code:'IMAGE_RUN_UNAVAILABLE'});
});
test('pair revoke cancels an in-flight capture without revoking a different conversation',async t=>{
  const f=await setup(t);let started,aborted=false,canceled=0;
  const ready=new Promise(resolve=>started=resolve),lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model',cancel:()=>canceled++,imageAccess:{characterId:'a',conversationId:'one',getGrant:()=>({allowed:true,revision:1}),capture:({signal})=>new Promise((resolve,reject)=>{started();signal.addEventListener('abort',()=>{aborted=true;reject(Error('aborted'));},{once:true});})}});
  const other=f.relay.prepare({contextId:'ctx-b',provider:'provider',model:'model',imageAccess:{characterId:'a',conversationId:'two',getGrant:()=>({allowed:true,revision:1}),capture:async()=>capture(1)}});await f.bind(lease,'a');await f.bind(other,'b');
  const pending=lease.captureImage();await ready;f.relay.revoke({characterId:'a',conversationId:'one'});await assert.rejects(pending);assert.equal(aborted,true);assert.equal(canceled,1);await other.captureImage();assert.equal((await f.wire('b')).status,200);
});
test('text-only capability and denied grants prevent capture, including a changed grant during capture',async t=>{
  const f=await setup(t);let captures=0,allowed=true,revision=1;const access={characterId:'a',conversationId:'c',getGrant:()=>({allowed,revision}),capture:async()=>{captures++;revision++;return capture(1);}};
  const text=f.relay.prepare({contextId:'ctx-text',provider:'provider',model:'model',imageAccess:access});await f.bind(text,'text',['text']);await assert.rejects(text.captureImage(),{code:'model.images.unsupported'});assert.equal(captures,0);
  const denied=f.relay.prepare({contextId:'ctx-denied',provider:'provider',model:'model',imageAccess:access});await f.bind(denied,'denied');allowed=false;await assert.rejects(denied.captureImage(),{code:'tool.disabled'});assert.equal(captures,0);
  allowed=true;await assert.rejects(denied.captureImage(),{code:'tool.disabled'});assert.equal(captures,1);await f.wire('denied');assert.equal(f.wires.at(-1).messages.length,1);
});
test('provider error echo and capture exception never return image bytes to DSH',async t=>{
  const f=await setup(t,{fetchImpl:async()=>new Response(data,{status:400})});const lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model',imageAccess:{characterId:'a',conversationId:'c',getGrant:()=>({allowed:true,revision:1}),capture:async()=>capture(1)}});await f.bind(lease,'a');await lease.captureImage();const response=await f.wire('a');assert.equal(response.status,400);assert(!(await response.text()).includes(data));
  const error=f.relay.prepare({contextId:'ctx-b',provider:'provider',model:'model',imageAccess:{characterId:'a',conversationId:'b',getGrant:()=>({allowed:true,revision:1}),capture:async()=>{throw Error(data);}}});await f.bind(error,'b');await assert.rejects(error.captureImage(),exception=>exception.code==='SCREEN_CAPTURE_FAILED'&&!exception.message.includes(data));
});
test('HTTP 200 stream errors also redact echoed provider inputs',async t=>{
  const f=await setup(t,{fetchImpl:async()=>new Response('data: '+JSON.stringify({error:{message:data}})+'\n\n',{headers:{'content-type':'text/event-stream'}})});
  const lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model'});await f.bind(lease,'a');const response=await f.wire('a'),text=await response.text();assert(!text.includes(data));assert(text.includes('PROVIDER_STREAM_FAILED'));
});
test('image bytes echoed in ordinary assistant deltas, including fragments, never reach DSH',async t=>{
  const parts=[data.slice(0,30),data.slice(30)],stream=parts.map(content=>'data: '+JSON.stringify({choices:[{index:0,delta:{content}}]})+'\n\n').join('')+'data: [DONE]\n\n';
  const f=await setup(t,{fetchImpl:async()=>new Response(stream,{headers:{'content-type':'text/event-stream'}})}),lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model',imageAccess:{characterId:'a',conversationId:'c',getGrant:()=>({allowed:true,revision:1}),capture:async()=>capture(1)}});await f.bind(lease,'a');await lease.captureImage();const response=await f.wire('a'),text=await response.text();for(const part of parts)assert(!text.includes(part));assert(text.includes('PROVIDER_IMAGE_ECHO'));
});
test('invalid PNG metadata is rejected and idempotent close waits for all work',async t=>{
  const f=await setup(t),lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model',imageAccess:{characterId:'a',conversationId:'c',getGrant:()=>({allowed:true,revision:1}),capture:async()=>({...capture(1),width:4097})}});await f.bind(lease,'a');await assert.rejects(lease.captureImage(),{code:'SCREEN_CAPTURE_INVALID'});const close=f.relay.close();assert.equal(f.relay.close(),close);await close;await assert.rejects(lease.captureImage(),{code:'IMAGE_RUN_UNAVAILABLE'});
});
test('close aborts and settles capture even if an injected host ignores cancellation',async t=>{
  const f=await setup(t);let entered;const ready=new Promise(resolve=>entered=resolve),lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model',imageAccess:{characterId:'a',conversationId:'c',getGrant:()=>({allowed:true,revision:1}),capture:async()=>{entered();return new Promise(()=>{});}}});await f.bind(lease,'a');const captureTask=lease.captureImage();const rejected=assert.rejects(captureTask,{code:'SCREEN_CAPTURE_CANCELED'});await ready;await f.relay.close();await rejected;
});
test('TTUF restriction clears screen input and cancels capture without cancelling the active model run',async t=>{
  const f=await setup(t);let canceled=0,hold=false,entered;
  const ready=new Promise(resolve=>entered=resolve),lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model',cancel:()=>canceled++,imageAccess:{characterId:'a',conversationId:'c',getGrant:()=>({allowed:true,revision:1}),capture:async()=>{if(hold){entered();return new Promise(()=>{});}return capture(1);}}});
  await f.bind(lease,'a');await lease.captureImage();hold=true;
  const pending=lease.captureImage(),rejected=assert.rejects(pending,{code:'SCREEN_CAPTURE_CANCELED'});await ready;
  assert.equal((await f.post('/control/restrict',{runId:'a',sessionId:'session-a'})).status,200);await rejected;
  assert.equal((await f.wire('a')).status,200);assert.equal(f.wires[0].messages.length,1);assert.equal(canceled,0);
  await assert.rejects(lease.captureImage(),{code:'tool.disabled'});
});
test('direct runtime restriction erases captured pixels while preserving text transport and run identity',async t=>{
 const f=await setup(t);let canceled=0;
 const lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model',cancel:()=>canceled++,imageAccess:{characterId:'a',conversationId:'c',getGrant:()=>({allowed:true,revision:1}),capture:async()=>capture(1)}});
 await f.bind(lease,'a');await lease.captureImage();f.relay.restrict({characterId:'a',conversationId:'c'});
 await assert.rejects(lease.captureImage(),{code:'tool.disabled'});assert.equal((await f.wire('a')).status,200);assert.equal(f.wires.at(-1).messages.length,1);assert.equal(canceled,0);
});
test('provider failures retain safe HTTP diagnostics without request or error body secrets',async t=>{
 const requestId='req_0123456789abcdef0123456789abcdef',secret='Bearer fixture-private-token '+data;
 const f=await setup(t,{fetchImpl:async()=>new Response(JSON.stringify({error:{code:'invalid_api_key',type:'invalid_request_error',message:secret,param:secret},secret}),{status:401,headers:{'content-type':'application/json','x-request-id':'untrusted '+secret,'x-oai-request-id':requestId,'set-cookie':secret}})});
 const lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model'});await f.bind(lease,'a');const response=await f.wire('a'),body=await response.json();
 assert.equal(response.status,401);assert.equal(body.error.upstream_status,401);assert.equal(body.error.provider_code,'invalid_api_key');assert.equal(body.error.request_id,requestId);assert.equal(body.error.response_format,'json');assert.match(body.error.message,/upstream HTTP 401/);assert(!JSON.stringify(body).includes(data));assert(!JSON.stringify(body).includes('fixture-private-token'));assert.equal(response.headers.get('set-cookie'),null);
});
test('untrusted provider codes, request IDs and oversized bodies are discarded; non-SSE success remains diagnostic failure',async t=>{
 for(const variant of ['unknown','oversized','html','non-stream']){
  const f=await setup(t,{fetchImpl:async()=>new Response(variant==='oversized'?JSON.stringify({padding:data.repeat(500),error:{code:'invalid_api_key'}}):variant==='html'?'<html>'+data+'</html>':JSON.stringify({error:{code:data,type:data,message:data}}),{status:variant==='unknown'||variant==='oversized'?429:200,headers:{'content-type':variant==='html'?'text/html':'application/json','x-request-id':'req_'+data}})});
  const lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model'});await f.bind(lease,'a');const response=await f.wire('a'),body=await response.json();assert.equal(response.status,variant==='unknown'||variant==='oversized'?429:502);assert.equal(body.error.provider_code,undefined);assert.equal(body.error.request_id,undefined);assert(!JSON.stringify(body).includes(data));assert.equal(body.error.upstream_status,variant==='unknown'||variant==='oversized'?429:200);
 }
});
test('SSE content type matching accepts case-insensitive media types and parameters',async t=>{
 const f=await setup(t,{fetchImpl:async()=>new Response('data: [DONE]\n\n',{headers:{'content-type':'Text/Event-Stream; charset=UTF-8'}})});const lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model'});await f.bind(lease,'a');assert.equal((await f.wire('a')).status,200);
});
const noTypeResponse=parts=>new Response(new ReadableStream({start(controller){for(const part of parts)controller.enqueue(Buffer.from(part));controller.close();}}));
test('missing Content-Type accepts bounded valid SSE framing without dropping the first chunks',async t=>{
 const events=[': keepalive\r\n\r\nev','ent: response.created\r\ndata: {"type":"response.created","response":{"id":"resp_test"}}\r\n\r\n','data: {"choices":[{"delta":{"content":"visible"}}]}\n\ndata: [DONE]\n\n'];
 const f=await setup(t,{fetchImpl:async()=>noTypeResponse(events)});const lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model'});await f.bind(lease,'a');const response=await f.wire('a'),text=await response.text();assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/text\/event-stream/);assert.match(text,/response.created/);assert.match(text,/visible/);assert.match(text,/\[DONE\]/);
});
test('missing Content-Type rejects plain JSON, HTML and excessive SSE prefixes without exposing data',async t=>{
 for(const prefix of [JSON.stringify({secret:data}),'<html>'+data+'</html>',':'+ 'x'.repeat(65536)]){
  const f=await setup(t,{fetchImpl:async()=>noTypeResponse([prefix])});const lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model'});await f.bind(lease,'a');const response=await f.wire('a'),body=await response.json();assert.equal(response.status,502);assert.equal(body.error.response_format,'missing');assert.match(body.error.stream_reason,/PROVIDER_STREAM_PREFIX_/);assert(!JSON.stringify(body).includes(data));
 }
});
test('missing Content-Type prefix inspection is cancellable on permission revocation',async t=>{
 let started,cancelled=false;const ready=new Promise(resolve=>started=resolve);
 const f=await setup(t,{fetchImpl:async()=>new Response(new ReadableStream({start(){started();},cancel(){cancelled=true;}}))});const lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model',imageAccess:{characterId:'a',conversationId:'c'}});await f.bind(lease,'a');const pending=f.wire('a');await ready;f.relay.revoke({characterId:'a',conversationId:'c'});const response=await pending;assert.equal(response.status,410);assert.equal(cancelled,true);
});
test('missing Content-Type still blocks provider image echo across fragmented deltas',async t=>{
 const f=await setup(t,{fetchImpl:async()=>noTypeResponse(['data: {"choices":[{"delta":{"content":"'+data.slice(0,30)+'"}}]}\n\n','data: {"choices":[{"delta":{"content":"'+data.slice(30)+'"}}]}\n\n'])});const lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model',imageAccess:{characterId:'a',conversationId:'c',getGrant:()=>({allowed:true,revision:1}),capture:async()=>capture(1)}});await f.bind(lease,'a');await lease.captureImage();const response=await f.wire('a'),text=await response.text();assert.match(text,/PROVIDER_IMAGE_ECHO/);assert(!text.includes(data.slice(0,30)));assert(!text.includes(data.slice(30)));
});

test('relay separates malformed input, upstream dispatch and local preparation failures',async t=>{
  const secret='fixture-secret Never forward this URL https://fixture.invalid/private';
  const trace='4a144a9b-fc0c-4eed-8b92-e6b43fe059b3';
  let dispatches=0;
  const f=await setup(t,{fetchImpl:async()=>{
    dispatches++;
    if(dispatches===1)throw new TypeError(secret);
    throw new TypeError(secret,{cause:Object.assign(new Error(secret),{code:'UND_ERR_CONNECT_TIMEOUT'})});
  }});
  const lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model'});
  await f.bind(lease,'a');
  const headers={'x-suna-run':'a','x-suna-session':'session-a','x-suna-purpose':'conversation','x-suna-stream-trace':trace};
  const malformed=await fetch(f.relay.endpoint+'/v1/chat/completions',{method:'POST',headers:{authorization:'Bearer '+f.relay.token,...headers},body:'{"messages":'+secret});
  assert.equal(malformed.status,400);
  assert.deepEqual(await malformed.json(),{error:{code:'RELAY_INVALID_REQUEST',stage:'request',message:'Relay request is invalid'}});
  assert.equal(dispatches,0);
  for(const [status,code] of [[502,'RELAY_UPSTREAM_CONNECTION_FAILED'],[504,'RELAY_UPSTREAM_CONNECTION_TIMEOUT']]){
    const response=await f.post('/v1/chat/completions',{model:'model',messages:[]},headers);
    assert.equal(response.status,status);
    const receipt=await response.json();
    assert.equal(receipt.error.code,code);
    assert.equal(receipt.error.stage,'dispatch');
    assert(!JSON.stringify(receipt).includes(secret));
  }
  assert.deepEqual(lease.providerRequests(trace).map(({status,outcome,failureStage,stages})=>({status,outcome,failureStage,stages})),[
    {status:null,outcome:'failed',failureStage:'dispatch',stages:{}},
    {status:null,outcome:'failed',failureStage:'dispatch',stages:{}},
  ]);
  const local=f.relay.prepare({contextId:'ctx-b',provider:'provider',model:'model',developerPrompt:'fixture trusted instruction'});
  await f.bind(local,'b');
  const response=await f.wire('b');
  assert.equal(response.status,500);
  assert.deepEqual(await response.json(),{error:{code:'CLIENT_DEVELOPER_WIRE_MISSING',stage:'local',message:'Relay could not verify developer instructions'}});
  assert.equal(dispatches,2);
});

test('buffered stream failure returns 502 without releasing a partial tool delta',async t=>{
  const trace='b0194710-f398-45ab-888b-9399632d028d',secret='PRIVATE_TEST_TOOL_ARGUMENT';
  const f=await setup(t,{fetchImpl:async()=>new Response(
    'data: '+JSON.stringify({choices:[{delta:{tool_calls:[{function:{arguments:secret}}]}}]})+'\n\ndata: [broken\n\n',
    {headers:{'content-type':'text/event-stream'}},
  )});
  const lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model',imageAccess:{
    characterId:'fixture',conversationId:'fixture',getGrant:()=>({allowed:true,revision:1}),capture:async()=>capture(1),
  }});
  await f.bind(lease,'a');
  await lease.captureImage();
  const response=await f.post('/v1/chat/completions',{model:'model',messages:[]},{'x-suna-run':'a','x-suna-session':'session-a','x-suna-purpose':'conversation','x-suna-stream-trace':trace});
  assert.equal(response.status,502);
  assert.deepEqual(await response.json(),{error:{code:'RELAY_UPSTREAM_STREAM_FAILED',stage:'stream',message:'Model provider stream failed'}});
  const [attempt]=lease.providerRequests(trace);
  assert.equal(attempt.status,200);
  assert.equal(attempt.failureStage,'stream');
  assert.equal(attempt.stages.toolArguments.harnessMs,null);
  assert(!JSON.stringify(attempt).includes(secret));
});

test('plain-text stream failure before its first delta returns a transient receipt',async t=>{
  const f=await setup(t,{fetchImpl:async()=>new Response('data: [broken\n\n',{headers:{'content-type':'text/event-stream'}})});
  const lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model'});
  await f.bind(lease,'a');
  const response=await f.wire('a');
  assert.equal(response.status,502);
  assert.equal((await response.json()).error.stage,'stream');
});

test('failure after a tool delta closes the open response without writing another receipt',async t=>{
  let upstream;
  const f=await setup(t,{fetchImpl:async()=>new Response(new ReadableStream({
    start(controller){
      upstream=controller;
      const encoder=new TextEncoder();
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"send_message"}}]}}]}\n\n'));
    },
  }),{headers:{'content-type':'text/event-stream'}})});
  const lease=f.relay.prepare({contextId:'ctx-a',provider:'provider',model:'model'});
  await f.bind(lease,'a');
  const response=await f.wire('a');
  assert.equal(response.status,200);
  const reader=response.body.getReader();
  const first=new TextDecoder().decode((await reader.read()).value);
  assert.equal(first.match(/send_message/g)?.length,1);
  upstream.error(new Error('PRIVATE_UPSTREAM_EXCEPTION'));
  await assert.rejects(async()=>{
    while(!(await reader.read()).done){}
  });
});
