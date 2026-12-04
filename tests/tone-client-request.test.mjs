import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createToneClientRequest} from '../src/client/tone-request.mjs';
import {resolveRuntimeModelDependencies} from '../src/runtime/runtime-dependencies.mjs';

const messages=[{role:'system',content:'Rewrite tone. Return JSON.'},{role:'user',content:'{"text":"hello"}'}];
const apiConfig={provider:'suna-model',model:'client-model',models:['override'],api:'openai-completions',baseURL:'https://fixture.invalid/v1',apiKey:'CLIENT_SECRET'};
async function fixture(t,config=apiConfig,extra={}){
 const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-tone-client-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 await mkdir(path.join(dataDir,'client-auth'));await writeFile(path.join(dataDir,'runtime-model.json'),JSON.stringify(config));
 const calls=[];
 const streamSimple=(model,context,options)=>{calls.push({model,context,options});return {result:async()=>({content:[{type:'text',text:'{"text":"hi"}'}],stopReason:'stop',usage:{input:3,output:4}})};};
 let refreshes=0;
 const oauth={refresh:async(_old,signal)=>{refreshes++;assert.ok(signal);return {access:'NEW_SECRET',expires:Date.now()+3600000};},toAuth:async value=>({apiKey:value.access})};
 const dependencies={loadApi:async()=>({streamSimple}),openaiProvider:()=>({auth:{oauth},getModels:async()=>[],streamSimple})};
 const client=createToneClientRequest({dataDir,getDependencies:async()=>dependencies,...extra});
 return {dataDir,calls,client,dependencies,refreshes:()=>refreshes};
}

test('Tone API request is one fresh text transcript without tools, sessions or retries',async t=>{
 const {client,calls}=await fixture(t);const result=await client.request({messages,name:'tone',responseFormat:{type:'json_object'}});
 assert.equal(result.text,'{"text":"hi"}');assert.equal(calls.length,1);
 const {model,context,options}=calls[0];assert.equal(model.provider,'suna-model');assert.equal(options.apiKey,'CLIENT_SECRET');assert.equal(options.maxRetries,0);
 assert.match(context.messages[0].content,/JSON object/);assert.deepEqual(context.messages.slice(1).map(({role,content})=>({role,content})),messages);
 for(const field of ['tools','sessionId','previousResponseId','responseId']){assert.equal(context[field],undefined);assert.equal(options[field],undefined);}
});

test('Tone supports configured API dispatch, same provider model override, and reloads settings',async t=>{
 const f=await fixture(t);
 for(const api of ['openai-completions','openai-responses','anthropic-messages','google-generative-ai']){
  await writeFile(path.join(f.dataDir,'runtime-model.json'),JSON.stringify({...apiConfig,api}));
  await f.client.request({messages,provider:'suna-model',model:'override'});
  assert.equal(f.calls.at(-1).model.api,api);assert.equal(f.calls.at(-1).model.id,'override');
 }
 await assert.rejects(f.client.request({messages,provider:'other'}),{code:'TONE_CLIENT_PROVIDER'});assert.equal(f.calls.length,4);
});

test('Tone DSH mode uses independent saved Client selection and never DSH credentials',async t=>{
 const f=await fixture(t,{source:'dsh',provider:'dsh-provider',model:'dsh-model',apiKey:'DSH_SECRET',clientSource:'client',clientConfig:apiConfig});
 await f.client.request({messages});assert.equal(f.calls[0].options.apiKey,'CLIENT_SECRET');assert.equal(f.calls[0].model.id,'client-model');
 await writeFile(path.join(f.dataDir,'runtime-model.json'),JSON.stringify({source:'dsh',provider:'dsh-provider',model:'dsh-model',apiKey:'DSH_SECRET'}));
 await assert.rejects(f.client.request({messages}),{code:'TONE_CLIENT_CONFIG'});assert.equal(f.calls.length,1);
});

test('Tone OpenAI authorization keeps native provider and official Responses endpoint',async t=>{
 const f=await fixture(t,{source:'openai-auth',provider:'suna-openai',model:'gpt-fixture',clientConfig:apiConfig});
 await writeFile(path.join(f.dataDir,'client-auth/client-openai.json'),JSON.stringify({kind:'grant',payload:{access:'OAUTH_SECRET',expires:Date.now()+3600000}}));
 await f.client.request({messages,provider:'openai'});
 assert.equal(f.calls[0].model.provider,'openai');assert.equal(f.calls[0].model.api,'openai-responses');assert.equal(f.calls[0].model.baseUrl,'https://api.openai.com/v1');assert.equal(f.calls[0].options.apiKey,'OAUTH_SECRET');assert.equal(f.refreshes(),0);
 await assert.rejects(f.client.request({messages,provider:'suna-model'}),{code:'TONE_CLIENT_PROVIDER'});
});

test('Tone refreshes client OAuth atomically but never falls back to saved API credentials',async t=>{
 const f=await fixture(t,{source:'dsh',clientSource:'openai-auth',clientOpenAI:{model:'gpt-fixture'},clientConfig:apiConfig});
 const file=path.join(f.dataDir,'client-auth/client-openai.json');
 await writeFile(file,JSON.stringify({kind:'grant',payload:{access:'OLD_SECRET',expires:0}}));
 await f.client.request({messages});assert.equal(f.refreshes(),1);assert.equal(f.calls[0].options.apiKey,'NEW_SECRET');assert.equal(JSON.parse(await readFile(file,'utf8')).payload.access,'NEW_SECRET');
 await writeFile(file,JSON.stringify({kind:'invalid'}));await assert.rejects(f.client.request({messages}),{code:'TONE_CLIENT_AUTH'});assert.equal(f.calls.length,1);
});

test('Tone rejects caller cancellation and bounds a stuck transport without exposing abort reason',async t=>{
 const f=await fixture(t);f.dependencies.loadApi=async()=>({streamSimple:(_m,_c,options)=>{f.calls.push({options});return {result:()=>new Promise(()=>{})};}});
 const controller=new AbortController();const pending=f.client.request({messages,signal:controller.signal});
 while(!f.calls.length)await new Promise(resolve=>setImmediate(resolve));controller.abort(new Error('USER_SECRET'));
 await assert.rejects(pending,error=>error.code==='TONE_CLIENT_CANCELLED'&&!error.message.includes('USER_SECRET'));assert.equal(f.calls[0].options.signal.aborted,true);
 await assert.rejects(f.client.request({messages,timeoutMs:10}),{code:'TONE_CLIENT_TIMEOUT'});
});

test('Tone upstream error is sanitized and never retried',async t=>{
 const f=await fixture(t);let requests=0;f.dependencies.loadApi=async()=>({streamSimple:()=>({result:async()=>{requests++;throw Error('CLIENT_SECRET bearer OAUTH_SECRET');}})});
 await assert.rejects(f.client.request({messages}),error=>error.code==='TONE_CLIENT_FAILED'&&!/SECRET|bearer/.test(error.message)&&error.cause===undefined);assert.equal(requests,1);
});

test('actual pi-ai Chat Completions sends one HTTP request with original roles and no tools',async t=>{
 let dep;try{dep=await resolveRuntimeModelDependencies(path.resolve('runtime/dsh'));}catch{t.skip('Bundled model library unavailable');return;}
 const f=await fixture(t);const requests=[];
 const fetch=async(url,options)=>{
  requests.push({url:String(url),body:JSON.parse(options.body),headers:new Headers(options.headers)});
  const chunk={id:'fixture',object:'chat.completion.chunk',created:0,model:'client-model',choices:[{index:0,delta:{role:'assistant',content:'{"text":"hi"}'},finish_reason:'stop'}]};
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,{headers:{'content-type':'text/event-stream'}});
 };
 const client=createToneClientRequest({dataDir:f.dataDir,getDependencies:async()=>dep,fetch});
 assert.equal((await client.request({messages})).text,'{"text":"hi"}');assert.equal(requests.length,1);
 assert.equal(requests[0].url,'https://fixture.invalid/v1/chat/completions');assert.equal(requests[0].headers.get('authorization'),'Bearer CLIENT_SECRET');assert.deepEqual(requests[0].body.messages,messages);assert.equal(requests[0].body.tools,undefined);assert.equal(requests[0].body.previous_response_id,undefined);
});

test('actual pi-ai upstream 503 is a single HTTP attempt and no secret reaches error',async t=>{
 let dep;try{dep=await resolveRuntimeModelDependencies(path.resolve('runtime/dsh'));}catch{t.skip('Bundled model library unavailable');return;}
 const f=await fixture(t);let count=0;
 const client=createToneClientRequest({dataDir:f.dataDir,getDependencies:async()=>dep,fetch:async()=>{count++;return new Response('{"error":{"message":"CLIENT_SECRET"}}',{status:503,headers:{'content-type':'application/json'}});}});
 await assert.rejects(client.request({messages}),error=>error.code==='TONE_CLIENT_FAILED'&&!error.message.includes('CLIENT_SECRET'));assert.equal(count,1);
});

test('actual native OpenAI OAuth aggregates one official Responses stream without tools/session',async t=>{
 const dep=await resolveRuntimeModelDependencies(process.env.SUNA_TEST_RUNTIME_DIR||path.resolve('runtime/dsh'));
 const f=await fixture(t,{source:'openai-auth',provider:'suna-openai',model:'gpt-6.1-sol',clientConfig:apiConfig});
 await writeFile(path.join(f.dataDir,'client-auth/client-openai.json'),JSON.stringify({kind:'grant',payload:{type:'oauth',access:'fixture-client-oauth-access',refresh:'fixture-refresh',expires:Date.now()+3600000,clientId:'fixture-client',scopes:['chatgpt.tokens.use.direct']}}));
 const requests=[];
 const client=createToneClientRequest({dataDir:f.dataDir,getDependencies:async()=>dep,fetch:async(url,options)=>{
  requests.push({url:String(url),body:JSON.parse(options.body),headers:new Headers(options.headers)});
  const message={type:'message',id:'msg_fixture',role:'assistant',status:'completed',content:[{type:'output_text',text:'{"text":"OAuth tone"}',annotations:[]}]};
  const events=[{type:'response.output_item.added',output_index:0,item:{...message,content:[]}},{type:'response.output_item.done',output_index:0,item:message},{type:'response.completed',response:{id:'resp_fixture',model:'gpt-6.1-sol',status:'completed',output:[message],usage:{input_tokens:5,output_tokens:3,total_tokens:8,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}}}];
  return new Response(events.map(event=>`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}});
 }});
 assert.equal((await client.request({messages})).text,'{"text":"OAuth tone"}');assert.equal(requests.length,1);
 const request=requests[0];assert.equal(request.url,'https://api.openai.com/v1/responses');assert.equal(request.headers.get('authorization'),'Bearer fixture-client-oauth-access');assert.equal(request.body.store,false);
 for(const key of ['previous_response_id','conversation','prompt_cache_key'])assert.equal(request.body[key],undefined);
 assert.ok(!request.body.tools?.length);assert.equal(request.body.input.some(item=>item.type==='additional_tools'),false);
 assert.ok(request.body.input.some(item=>item.role==='user'));assert.ok(request.body.instructions?.includes('Rewrite tone.')||request.body.input.some(item=>['system','developer'].includes(item.role)));
});

test('Tone OAuth refresh and bridge credential replacement share one serialized transaction',async t=>{
 const {createClientCredentials}=await import('../plugins/suna-dsh/client-credentials.mjs');
 const f=await fixture(t,{source:'openai-auth',model:'gpt-fixture'});const root=path.join(f.dataDir,'client-auth');const file=path.join(root,'client-openai.json');
 await writeFile(file,JSON.stringify({kind:'grant',payload:{access:'OLD_SECRET',expires:0}}));
 const replacement={kind:'grant',payload:{access:'REPLACED_SECRET',expires:Date.now()+3600000}};
 let release,started;const gate=new Promise(resolve=>{release=resolve;});const ready=new Promise(resolve=>{started=resolve;});
 const native=f.dependencies.openaiProvider();let refreshes=0;
 f.dependencies.openaiProvider=()=>({...native,auth:{oauth:{...native.auth.oauth,refresh:async()=>{refreshes++;started();await gate;return {access:'ROTATED_SECRET',expires:Date.now()+3600000};}}}});
 const pending=f.client.request({messages});await ready;
 let replaced=false;const replacing=createClientCredentials({root}).modifyRecord('',()=>{replaced=true;return replacement;});
 await new Promise(resolve=>setTimeout(resolve,30));assert.equal(replaced,false);release();
 await pending;await replacing;assert.equal(refreshes,1);assert.equal(f.calls.length,1);assert.deepEqual(JSON.parse(await readFile(file,'utf8')),replacement);
});

test('actual pi-ai serializes assistant history as text blocks and developer instructions as system',async t=>{
 const dep=await resolveRuntimeModelDependencies(process.env.SUNA_TEST_RUNTIME_DIR||path.resolve('runtime/dsh'));
 const f=await fixture(t);let payload;
 const client=createToneClientRequest({dataDir:f.dataDir,getDependencies:async()=>dep,fetch:async(_url,options)=>{
  payload=JSON.parse(options.body);
  const chunk={id:'fixture',object:'chat.completion.chunk',created:0,model:'client-model',choices:[{index:0,delta:{role:'assistant',content:'tone'},finish_reason:'stop'}]};
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,{headers:{'content-type':'text/event-stream'}});
 }});
 await client.request({messages:[{role:'developer',content:'keep instructions'},{role:'user',content:'first'},{role:'assistant',content:'previous text'},{role:'user',content:'new text'}]});
 assert.equal(payload.messages[0].role,'system');assert.equal(payload.messages[0].content,'keep instructions');
 const previous=payload.messages.find(message=>message.role==='assistant');assert.ok(JSON.stringify(previous.content).includes('previous text'));
 assert.equal(payload.messages.at(-1).content,'new text');
});

test('Tone persists rotated OAuth grant even if cancellation coincides with refresh return',async t=>{
 const f=await fixture(t,{source:'openai-auth',model:'gpt-fixture'});const file=path.join(f.dataDir,'client-auth/client-openai.json');
 await writeFile(file,JSON.stringify({kind:'grant',payload:{access:'OLD_SECRET',expires:0}}));
 const controller=new AbortController();const native=f.dependencies.openaiProvider();let refreshed;
 const persisted=new Promise(resolve=>{refreshed=resolve;});
 f.dependencies.openaiProvider=()=>({...native,auth:{oauth:{...native.auth.oauth,refresh:async()=>{controller.abort();refreshed();return {access:'ROTATED_SECRET',expires:Date.now()+3600000};}}}});
 const pending=f.client.request({messages,signal:controller.signal});await persisted;await assert.rejects(pending,{code:'TONE_CLIENT_CANCELLED'});
 const deadline=Date.now()+1000;while(JSON.parse(await readFile(file,'utf8')).payload.access!=='ROTATED_SECRET'&&Date.now()<deadline)await new Promise(resolve=>setImmediate(resolve));
 assert.equal(JSON.parse(await readFile(file,'utf8')).payload.access,'ROTATED_SECRET');assert.equal(f.calls.length,0);
});

 test('Tone rejects unregistered API and unknown OAuth model overrides before inference',async t=>{
 const api=await fixture(t);await assert.rejects(api.client.request({messages,model:'unknown-api-model'}),{code:'TONE_CLIENT_CONFIG'});assert.equal(api.calls.length,0);
 const auth=await fixture(t,{source:'openai-auth',model:'gpt-fixture'});await assert.rejects(auth.client.request({messages,model:'unknown-auth-model'}),{code:'TONE_CLIENT_CONFIG'});assert.equal(auth.calls.length,0);
 auth.dependencies.openaiProvider=(()=>{const native=auth.dependencies.openaiProvider();return ()=>({...native,getModels:async()=>[{id:'known-model'}]});})();
 await writeFile(path.join(auth.dataDir,'client-auth/client-openai.json'),JSON.stringify({kind:'grant',payload:{access:'AUTH_SECRET',expires:Date.now()+3600000}}));
 await auth.client.request({messages,model:'known-model'});assert.equal(auth.calls[0].model.id,'known-model');
 });

test('legacy DSH ignores invalid saved API shells but explicit Client source never changes auth on failure',async t=>{
 const f=await fixture(t,{source:'dsh',model:'dsh-model',provider:'dsh-only',apiKey:'DSH_SECRET',clientConfig:{model:' ',apiKey:' '},clientOpenAI:{model:'gpt-fixture'}});
 await writeFile(path.join(f.dataDir,'client-auth/client-openai.json'),JSON.stringify({kind:'grant',payload:{access:'OAUTH_SECRET',expires:Date.now()+3600000}}));
 await f.client.request({messages});assert.equal(f.calls.length,1);assert.equal(f.calls[0].options.apiKey,'OAUTH_SECRET');
 await writeFile(path.join(f.dataDir,'runtime-model.json'),JSON.stringify({source:'dsh',clientSource:'client',clientConfig:{model:' ',apiKey:' '},clientOpenAI:{model:'gpt-fixture'}}));
 await assert.rejects(f.client.request({messages}),{code:'TONE_CLIENT_CONFIG'});assert.equal(f.calls.length,1);
 await writeFile(path.join(f.dataDir,'runtime-model.json'),JSON.stringify({source:'dsh',model:'dsh-model',apiKey:'DSH_SECRET',clientConfig:{}}));
 await assert.rejects(f.client.request({messages}),{code:'TONE_CLIENT_CONFIG'});assert.equal(f.calls.length,1);
});
