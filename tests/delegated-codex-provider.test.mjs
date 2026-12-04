import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createClientCredentials} from '../plugins/suna-dsh/client-credentials.mjs';
import {createDelegatedCodexProvider} from '../src/client/delegated-codex-provider.mjs';

test('client OAuth is sent only upstream through a revocable per-task Responses relay',async t=>{
  const credentialDir=await mkdtemp(path.join(tmpdir(),'suna-codex-provider-'));
  t.after(()=>rm(credentialDir,{recursive:true,force:true}));
  const credentials=createClientCredentials({root:credentialDir});
  const syntheticToken='synthetic-upstream-oauth-token';
  await credentials.modifyRecord('',()=>({kind:'grant',payload:{
    access:syntheticToken,expires:Date.now()+600000,scopes:['chatgpt.tokens.use.direct'],
  }}));
  const providerCalls=[];
  let fixtureFormat='sse',held;
  const open=createDelegatedCodexProvider({credentialDir,runtimeDir:path.resolve('runtime/dsh'),
    registry:{resolve:async slot=>{
      assert.equal(slot,'conversation');
      return {provider:{kind:'openai-auth'},selection:{modelId:'gpt-6.1-sol'}};
    }},fetchImpl:async(endpoint,options)=>{
      providerCalls.push({endpoint,headers:options.headers,body:JSON.parse(options.body)});
      const fragments=['event: response.created\nda','ta: {"type":"response.cre','ated","response":{"id":"fixture-response"}}\n\n',
        'data: {"type":"response.completed"}\n\n'];
      const bytes=value=>new TextEncoder().encode(value);
      if(fixtureFormat==='headerless')return new Response(new ReadableStream({start(controller){
        for(const fragment of fragments)controller.enqueue(bytes(fragment));
        controller.close();
      }}));
      if(fixtureFormat==='held')return new Response(new ReadableStream({start(controller){
        held=controller;
        controller.enqueue(bytes(fragments.slice(0,3).join('')));
      }}));
      if(fixtureFormat==='wrong-event')return new Response(bytes('data: {"type":"response.completed"}\n\n'));
      if(fixtureFormat==='json')return new Response(bytes('{"type":"response.created","response":{"id":"fixture-response"}}'));
      if(fixtureFormat==='wrong-header')return new Response(fragments.join(''),{headers:{'content-type':'application/json'}});
      return new Response('data: {"type":"response.completed"}\n\n',{headers:{'content-type':'text/event-stream'}});
    },
  });
  const authority=new AbortController();
  const relay=await open({signal:authority.signal,assertCurrent:()=>!authority.signal.aborted});
  t.after(()=>relay.close());
  assert.notEqual(relay.apiKey,syntheticToken);
  assert.equal(relay.model,'gpt-5.5');
  const send=(token,model=relay.model)=>fetch(relay.baseURL+'/responses',{method:'POST',
    headers:{'authorization':'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify({model,input:[{role:'user',content:'synthetic'}],stream:true,store:true,max_output_tokens:100}),
  });
  const denied=await send(syntheticToken);
  assert.equal(denied.status,403);
  await denied.body.cancel();
  const wrongModel=await send(relay.apiKey,'wrong-model');
  assert.equal(wrongModel.status,502);
  await wrongModel.body.cancel();
  assert.equal(providerCalls.length,0);
  const result=await send(relay.apiKey);
  assert.equal(result.status,200);
  assert.match(await result.text(),/response.completed/);
  assert.deepEqual(providerCalls,[{endpoint:'https://api.openai.com/v1/responses',
    headers:{'content-type':'application/json',accept:'text/event-stream',authorization:'Bearer '+syntheticToken},
    body:{model:'gpt-6.1-sol',input:[{role:'user',content:'synthetic'}],stream:true,store:false},
  }]);
  fixtureFormat='headerless';
  const headerless=await send(relay.apiKey);
  assert.equal(headerless.status,200);
  assert.equal(headerless.headers.get('content-type'),'text/event-stream');
  assert.match(await headerless.text(),/response.created[\s\S]+response.completed/);
  for(const format of ['wrong-event','json','wrong-header']){
    fixtureFormat=format;
    const invalid=await send(relay.apiKey);
    assert.equal(invalid.status,502,format);
    await invalid.body.cancel();
  }
  // A concurrent request is refused before the SSE terminal event.
  fixtureFormat='held';
  const heldResponse=await send(relay.apiKey);
  const reader=heldResponse.body.getReader();
  const received=await reader.read();
  assert.match(Buffer.from(received.value).toString(),/response.created/);
  const overlapping=await send(relay.apiKey);
  assert.equal(overlapping.status,429);
  await overlapping.body.cancel();
  // The actual OAuth stream can remain open after its terminal event.
  held.enqueue(new TextEncoder().encode('data: {"type":"response.com'));
  held.enqueue(new TextEncoder().encode('pleted"}\n\n'));
  let terminal='';
  while(!terminal.includes('response.completed'))terminal+=Buffer.from((await reader.read()).value).toString();
  fixtureFormat='sse';
  const continued=await send(relay.apiKey);
  assert.equal(continued.status,200);
  assert.match(await continued.text(),/response.completed/);
  held.close();
  await reader.cancel();
  authority.abort();
  await relay.close();
  await assert.rejects(send(relay.apiKey));
});
