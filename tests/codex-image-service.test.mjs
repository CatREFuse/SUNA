async function expectFailure(promise,code){const value=await promise;assert.equal(value.ok,false);assert.equal(value.error.code,code);assert.equal(value.imageAvailable,false);assert.equal(value.error.retryable,false);assert(value.error.recovery.instructions);assert.equal(value.terminate,false);}
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createCodexImageService,extractCodexImage} from '../src/client/codex-image-service.mjs';
import {createSelfieLibrary} from '../src/plugins/selfie-library.mjs';
import {createGroupMediaReferences} from '../src/core/group-media-reference.mjs';
import {failedToolReceipt} from '../plugins/suna-dsh/model-recovery.mjs';
import {createWorkbenchMedia} from '../src/core/workbench-media.mjs';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD5Ip3+AAAADElEQVQIHWP4z8AAAAMBAQBb2/lEAAAAAElFTkSuQmCC','base64');
const output=()=>({output:[{type:'image_generation_call',result:png.toString('base64')}]}),response=()=>new Response(JSON.stringify(output()),{headers:{'content-type':'application/json'}});
const provider=()=>({protocol:'openai-codex-responses',endpoint:'https://chatgpt.com/backend-api/codex/responses',headers:{authorization:'Bearer FIXTURE_SECRET_NEVER_REAL','ChatGPT-Account-ID':'fixture-account'},textModelId:'fixture-text',imageModelId:'fixture-image'});
async function fixture(t){const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'suna-codex-image-'))),workspace=path.join(root,'workspace');await fs.mkdir(workspace);const media=createWorkbenchMedia({workspace,mediaDir:path.join(root,'media')});t.after(()=>fs.rm(root,{recursive:true,force:true}));const scope={characterId:'role',conversationId:'conversation',triggerId:'trigger',runId:'run',toolName:'suna_generate_image',workspace,media,config:{providerId:'openai-auth'},signal:new AbortController().signal,assertCurrent:()=>true,deadline:Date.now()+5000};return {root,workspace,media,scope};}
const deferred=()=>{let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve}};
test('JSON and terminal SSE extract actual images; plain text, missing and partial-only outputs fail',()=>{assert.deepEqual(extractCodexImage(JSON.stringify(output())),png);assert.deepEqual(extractCodexImage('data: '+JSON.stringify({type:'response.completed',response:output()})+'\n\ndata: [DONE]\n\n'),png);for(const body of ['{}','{"output":[{"type":"message","content":"generated.png"}]}','data: {"type":"response.image_generation_call.partial_image","partial_image_b64":"AAAA"}\n\n'])assert.throws(()=>extractCodexImage(body),/IMAGE_OUTPUT_MISSING/);assert.throws(()=>extractCodexImage('{"output":[{"type":"image_generation_call","result":"??"}]}'),/IMAGE_OUTPUT_INVALID/);});
test('recorded server transport separates outer/image models and produces verified sendable workbench media',async t=>{const f=await fixture(t),calls=[];const service=createCodexImageService({resolveProvider:async input=>{assert.equal(input.providerId,'openai-auth');return provider()},fetchImpl:async(url,request)=>{calls.push({url,request});return response()}});const result=await service.generate({prompt:'fixture image'},f.scope);assert.equal(result.terminate,false);assert.equal(result.media.mime,'image/png');assert.match(result.media.src,/^generated\/[a-f0-9]{64}\.png$/);assert.deepEqual(await fs.readFile(path.join(f.workspace,result.media.src)),png);assert.deepEqual((await f.media.readStored(result.media.relativePath)).data,png);const body=JSON.parse(calls[0].request.body);assert.equal(body.model,'fixture-text');assert.equal(body.tools[0].model,'fixture-image');assert.equal(body.store,false);assert.equal(body.stream,true);assert.equal(calls[0].request.headers.authorization,provider().headers.authorization);assert(!JSON.stringify(result).includes('FIXTURE_SECRET'));assert(!JSON.stringify(result).includes(f.root));});
test('only transport errors before a response and known retry statuses are retried within one budget',async t=>{const f=await fixture(t),sleeps=[];let count=0;const service=createCodexImageService({resolveProvider:provider,fetchImpl:async()=>{count++;if(count===1)throw new TypeError('connection');if(count===2)return new Response('{}',{status:429});return response()},sleep:async ms=>{sleeps.push(ms)}});await service.generate({prompt:'retry'},f.scope);assert.equal(count,3);assert.deepEqual(sleeps,[1000,2000]);});
test('authorization errors, missing images, invalid image bytes and oversized responses fail honestly without retry',async t=>{const f=await fixture(t);for(const [factory,code]of [[()=>new Response('upstream-private-error',{status:401}),'IMAGE_PROVIDER_AUTH_REJECTED'],[()=>new Response('{}'),'IMAGE_OUTPUT_MISSING'],[()=>new Response(JSON.stringify({output:[{type:'image_generation_call',result:Buffer.from('not an image').toString('base64')}]})),'MEDIA_INVALID_IMAGE'],[()=>new Response('{}',{headers:{'content-length':String(100*1024*1024)}}),'IMAGE_RESPONSE_TOO_LARGE']]){let count=0;const service=createCodexImageService({resolveProvider:provider,fetchImpl:async()=>{count++;return factory()}});await assert.rejects(service.generate({prompt:'fail'},f.scope),error=>error.code===code);assert.equal(count,1);}});
test('disconnect while reading a successful generation response is uncertain, not blindly retried',async t=>{const f=await fixture(t);let count=0;const service=createCodexImageService({resolveProvider:provider,fetchImpl:async()=>{count++;return {ok:true,headers:new Headers(),text:async()=>{throw new Error('connection lost')}}}});await assert.rejects(service.generate({prompt:'uncertain'},f.scope),{code:'IMAGE_RESULT_UNCERTAIN'});assert.equal(count,1);});
test('parent cancellation while remote request waits cannot archive or publish a late output',async t=>{const f=await fixture(t),entered=deferred(),hold=deferred(),controller=new AbortController();let writes=0;f.scope.signal=controller.signal;f.scope.media={persistBytes:async()=>{writes++;throw new Error('must not archive')}};const service=createCodexImageService({resolveProvider:provider,fetchImpl:async()=>{entered.resolve();await hold.promise;return response()}});const task=service.generate({prompt:'cancel'},f.scope),rejected=assert.rejects(task,{code:'IMAGE_CANCELLED'});await entered.promise;controller.abort();await rejected;hold.resolve();assert.equal(writes,0);await assert.rejects(fs.stat(path.join(f.workspace,'generated')),{code:'ENOENT'});});
test('provider endpoint and model identity parameters cannot select another target or leak auth',async t=>{const f=await fixture(t);let called=0;const service=createCodexImageService({resolveProvider:()=>({...provider(),endpoint:'https://attacker.invalid/collect'}),fetchImpl:async()=>{called++;return response()}});await assert.rejects(service.generate({prompt:'test'},f.scope),{code:'IMAGE_PROVIDER_UNAVAILABLE'});await assert.rejects(service.generate({prompt:'test',characterId:'foreign'},f.scope),{code:'IMAGE_ARGUMENTS_INVALID'});assert.equal(called,0);});
test('selfie selects only own library IDs, preserves image order and adds at most one chat reference',async t=>{const f=await fixture(t),library=createSelfieLibrary({root:path.join(f.root,'selfie')}),catalog=await library.add({characterId:'role',bytes:png,note:'face and clothing',expectedVersion:0});assert.equal((await library.list({characterId:'other'})).items.length,0);let input;const service=createCodexImageService({resolveProvider:provider,selfieLibrary:library,rewriteSelfie:async payload=>{assert.deepEqual(payload.references.map(r=>r.note),['face and clothing']);return {prompt:'rewritten selfie',selectedSelfieReferenceIds:[catalog.items[0].id]}},resolveReference:async()=>({data:png,descriptor:{mime:'image/png',width:1,height:1}}),fetchImpl:async(_url,request)=>{input=JSON.parse(request.body);return response()}});const result=await service.generate({prompt:'selfie',references:[{kind:'media',id:'known-current-image'}]},{...f.scope,toolName:'suna_selfie'});assert.equal(result.ok,true);assert.equal(input.input[0].content[0].text,'rewritten selfie');assert.equal(input.input[0].content.filter(c=>c.type==='input_image').length,2);});
test('missing selfie library, wrong IDs and reference edits fail instead of switching identity',async t=>{const f=await fixture(t),library=createSelfieLibrary({root:path.join(f.root,'selfie')});let calls=0;const base={resolveProvider:provider,selfieLibrary:library,fetchImpl:async()=>{calls++;return response()}};await expectFailure(createCodexImageService({...base,rewriteSelfie:async()=>({})}).generate({prompt:'selfie'},{...f.scope,toolName:'suna_selfie'}),'SELFIE_REFERENCES_MISSING');const catalog=await library.add({characterId:'role',bytes:png,note:'identity',expectedVersion:0});await expectFailure(createCodexImageService({...base,rewriteSelfie:async()=>({prompt:'wrong',selectedSelfieReferenceIds:['0'.repeat(64)]})}).generate({prompt:'selfie'},{...f.scope,toolName:'suna_selfie'}),'SELFIE_SELECTION_INVALID');assert.equal(calls,0);await assert.rejects(library.update({characterId:'role',id:catalog.items[0].id,note:'changed',expectedVersion:0}),/VERSION_CONFLICT/);await library.update({characterId:'role',id:catalog.items[0].id,note:'changed',expectedVersion:1});await assert.rejects(library.readForRun({characterId:'role',id:catalog.items[0].id,revision:1}),{code:'SELFIE_REFERENCES_CHANGED'});});
test('workbench symlinks cannot replace an image destination',async t=>{const f=await fixture(t),outside=path.join(f.root,'outside');await fs.mkdir(outside);await fs.symlink(outside,path.join(f.workspace,'generated'));const service=createCodexImageService({resolveProvider:provider,fetchImpl:async()=>response()});await assert.rejects(service.generate({prompt:'safe'},f.scope),{code:'IMAGE_WORKSPACE_INVALID'});assert.deepEqual(await fs.readdir(outside),[]);});
test('a library change while generation is pending cancels the old selfie result before archive',async t=>{const f=await fixture(t),library=createSelfieLibrary({root:path.join(f.root,'selfie')}),catalog=await library.add({characterId:'role',bytes:png,note:'original',expectedVersion:0});let persisted=0;const media={...f.media,persistBytes:async bytes=>{persisted++;return f.media.persistBytes(bytes)}};const service=createCodexImageService({resolveProvider:provider,selfieLibrary:library,rewriteSelfie:async()=>({prompt:'selfie',selectedSelfieReferenceIds:[catalog.items[0].id]}),fetchImpl:async()=>{await library.update({characterId:'role',id:catalog.items[0].id,note:'updated',expectedVersion:1});return response()}});await expectFailure(service.generate({prompt:'selfie'},{...f.scope,media,toolName:'suna_selfie'}),'SELFIE_REFERENCES_CHANGED');assert.equal(persisted,0);});
test('required reference failure, too many references and permission loss never silently generate without references',async t=>{const f=await fixture(t);let requests=0;const service=createCodexImageService({resolveProvider:provider,resolveReference:async()=>{throw Object.assign(new Error('missing'),{code:'MEDIA_NOT_FOUND'})},fetchImpl:async()=>{requests++;return response()}});await assert.rejects(service.generate({prompt:'reference',references:[{kind:'media',id:'missing'}]},f.scope),{code:'MEDIA_NOT_FOUND'});await assert.rejects(service.generate({prompt:'too many',references:Array.from({length:5},()=>({kind:'media',id:'test'}))},f.scope),{code:'IMAGE_REFERENCE_INVALID'});assert.equal(requests,0);let current=true;const revoke=createCodexImageService({resolveProvider:provider,fetchImpl:async()=>{current=false;return response()}});await assert.rejects(revoke.generate({prompt:'revoke'},{...f.scope,assertCurrent:()=>current}),{code:'IMAGE_CANCELLED'});});
test('expired deadline and changed provider configuration cannot perform a remote generation',async t=>{const f=await fixture(t);let requests=0;const service=createCodexImageService({resolveProvider:()=>({...provider(),assertCurrent:()=>false}),fetchImpl:async()=>{requests++;return response()}});await assert.rejects(service.generate({prompt:'expired'},{...f.scope,deadline:Date.now()-1}),{code:'IMAGE_TIMEOUT'});await assert.rejects(service.generate({prompt:'provider changed'},f.scope),{code:'IMAGE_PROVIDER_CHANGED'});assert.equal(requests,0);});

test('explicit direct Responses transport returns verified media without inventing Codex identity headers',async t=>{
 const f=await fixture(t),calls=[];
 const service=createCodexImageService({resolveProvider:()=>({...provider(),protocol:'openai-responses',endpoint:'https://api.openai.com/v1/responses',headers:{authorization:'Bearer fixture-direct-auth'}}),fetchImpl:async(url,options)=>{calls.push({url,options});return response()}});
 const result=await service.generate({prompt:'isolated direct request'},f.scope);
 assert.equal(calls.length,1);assert.equal(calls[0].url,'https://api.openai.com/v1/responses');assert.equal(calls[0].options.redirect,'error');assert.equal(new Headers(calls[0].options.headers).has('chatgpt-account-id'),false);assert.equal(result.ok,true);assert.deepEqual(await fs.readFile(path.join(f.workspace,result.media.src)),png);assert(!JSON.stringify(result).includes('fixture-direct-auth'));
});

test('missing, inherited, mixed or deceptive transport declarations fail before any request',async t=>{
 const f=await fixture(t);let calls=0;const direct={...provider(),protocol:'openai-responses',endpoint:'https://api.openai.com/v1/responses',headers:{authorization:'Bearer fixture-direct-auth'}};
 const missing={...direct};delete missing.protocol;
 const invalid=[missing,Object.create(direct),{...direct,protocol:'unknown'},{...direct,endpoint:provider().endpoint},{...provider(),endpoint:direct.endpoint},{...direct,headers:provider().headers},{...provider(),headers:{authorization:'Bearer fixture-codex-auth'}},...['http://api.openai.com/v1/responses','https://api.openai.com:444/v1/responses','https://api.openai.com.evil.invalid/v1/responses','https://api.openai.com/v1/responses/extra','https://api.openai.com/v1/%72esponses','https://api.openai.com/v1/responses?credential=hidden','https://api.openai.com/v1/responses#fragment','https://user:secret@api.openai.com/v1/responses'].map(endpoint=>({...direct,endpoint}))];
 for(const entry of invalid){const service=createCodexImageService({resolveProvider:()=>entry,fetchImpl:async()=>{calls++;return response()}});await assert.rejects(service.generate({prompt:'invalid route'},f.scope),{code:'IMAGE_PROVIDER_UNAVAILABLE'});}
 assert.equal(calls,0);
});

for(const status of [401,403])test('actual provider HTTP '+status+' has a distinct rejection code and does not retry or expose body',async t=>{
 const f=await fixture(t);let calls=0;const service=createCodexImageService({resolveProvider:provider,fetchImpl:async()=>{calls++;return new Response('secret rejected body FIXTURE_SECRET_NEVER_REAL',{status})}});
 await assert.rejects(service.generate({prompt:'provider auth rejection'},f.scope),error=>{assert.equal(error.code,'IMAGE_PROVIDER_AUTH_REJECTED');assert.equal(error.message,'IMAGE_PROVIDER_AUTH_REJECTED');assert(!JSON.stringify(error).includes('FIXTURE_SECRET'));return true;});assert.equal(calls,1);
});

test('real loopback redirects never forward image authorization to the redirect target',async t=>{
 const {createServer}=await import('node:http'),calls=[];const server=createServer((req,res)=>{calls.push(req.url);res.writeHead(req.url==='/source'?302:200,{'location':'/sink','content-type':'application/json'});res.end('{}')});await new Promise((yes,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',yes)});t.after(async()=>{server.closeAllConnections();await new Promise(yes=>server.close(yes))});
 const events=[];const f=await fixture(t),service=createCodexImageService({allowLoopback:true,resolveProvider:()=>({...provider(),endpoint:`http://127.0.0.1:${server.address().port}/source`}),sleep:async()=>{}});
 await assert.rejects(service.generate({prompt:'do not follow'},{...f.scope,onDiagnostic:value=>events.push(value)}));assert(calls.length>0);assert(calls.every(url=>url==='/source'));assert.equal(calls.includes('/sink'),false);assert.deepEqual(events,[]);
});

test('server diagnostic emits only bounded HTTP status and allowlisted upstream error code/type',async t=>{
 const f=await fixture(t),events=[];let calls=0;const service=createCodexImageService({resolveProvider:provider,fetchImpl:async()=>{calls++;return new Response(JSON.stringify({error:{code:'model_not_found',type:'invalid_request_error',message:'PRIVATE secret token https://private.invalid/a',param:'private-param',headers:{authorization:'Bearer SECRET'}},request:'PRIVATE'}),{status:404})}});
 await assert.rejects(service.generate({prompt:'diagnostic'}, {...f.scope,onDiagnostic:value=>events.push(value)}),{code:'IMAGE_PROVIDER_FAILED'});assert.equal(calls,1);assert.deepEqual(events,[{status:404,error:{code:'model_not_found',type:'invalid_request_error'}}]);assert(Object.isFrozen(events[0]));assert(Object.isFrozen(events[0].error));assert(!JSON.stringify(events).includes('PRIVATE'));
});

for(const [name,body,expected] of [
 ['unknown strings',JSON.stringify({error:{code:'PRIVATE_SECRET_TOKEN',type:'https://private.invalid/token',message:'PRIVATE'}}),{code:'unknown',type:'unknown'}],
 ['non-string values',JSON.stringify({error:{code:{token:'PRIVATE'},type:['PRIVATE']}}),{code:'unknown',type:'unknown'}],
 ['missing values',JSON.stringify({error:{message:'PRIVATE'}}),{code:null,type:null}],
 ['null values',JSON.stringify({error:{code:null,type:null}}),{code:null,type:null}],
 ['malformed body','PRIVATE {broken',{code:null,type:null}],
 ['oversized body',JSON.stringify({error:{code:'model_not_found',type:'invalid_request_error',message:'PRIVATE'.repeat(12000)}}),{code:null,type:null}],
])test('diagnostic '+name+' never leaks raw upstream data',async t=>{
 const f=await fixture(t),events=[];const service=createCodexImageService({resolveProvider:provider,fetchImpl:async()=>new Response(body,{status:400})});await assert.rejects(service.generate({prompt:'safe'}, {...f.scope,onDiagnostic:value=>events.push(value)}),{code:'IMAGE_PROVIDER_FAILED'});assert.deepEqual(events,[{status:400,error:expected}]);assert(!JSON.stringify(events).includes('PRIVATE'));
});

test('diagnostic hooks cannot alter errors, retry policy or successful image output',async t=>{
 const f=await fixture(t);let calls=0;const failed=createCodexImageService({resolveProvider:provider,fetchImpl:async()=>{calls++;return new Response('{}',{status:401})}});await assert.rejects(failed.generate({prompt:'safe'},{...f.scope,onDiagnostic:()=>{throw Error('PRIVATE_LOGGER_FAILURE')}}),{code:'IMAGE_PROVIDER_AUTH_REJECTED'});assert.equal(calls,1);
 const events=[];let requests=0;const retry=createCodexImageService({resolveProvider:provider,sleep:async()=>{},fetchImpl:async()=>{requests++;return requests===1?new Response('{"error":{"code":"rate_limit_exceeded","type":"rate_limit_error"}}',{status:429}):response()}});const result=await retry.generate({prompt:'safe'},{...f.scope,onDiagnostic:value=>{events.push(value);return Promise.reject(Error('PRIVATE_LOGGER_FAILURE'))}});assert.equal(result.ok,true);assert.equal(requests,2);assert.deepEqual(events,[{status:429,error:{code:'rate_limit_exceeded',type:'rate_limit_error'}}]);
});

test('failed-body reads preserve safe received status without retaining transport errors',async t=>{
 const f=await fixture(t),events=[];let calls=0;const service=createCodexImageService({resolveProvider:provider,fetchImpl:async()=>{calls++;return {ok:false,status:400,headers:new Headers(),text:async()=>{throw Error('PRIVATE_STREAM_ERROR')}}}});await assert.rejects(service.generate({prompt:'safe'},{...f.scope,onDiagnostic:value=>events.push(value)}),{code:'IMAGE_RESULT_UNCERTAIN'});assert.equal(calls,1);assert.deepEqual(events,[{status:400,error:{code:null,type:null}}]);
});

test('successful provider responses never send image data into diagnostic hooks',async t=>{
 const f=await fixture(t),events=[];const service=createCodexImageService({resolveProvider:provider,fetchImpl:async()=>response()});assert.equal((await service.generate({prompt:'safe'},{...f.scope,onDiagnostic:value=>events.push(value)})).ok,true);assert.deepEqual(events,[]);
});

for(const status of [401,500])test('diagnostic HTTP '+status+' preserves original attempt count and safe error',async t=>{
 const f=await fixture(t),events=[];let calls=0;const service=createCodexImageService({resolveProvider:provider,sleep:async()=>{},fetchImpl:async()=>{calls++;return new Response(JSON.stringify({error:{code:status===401?'invalid_api_key':'server_error',type:status===401?'authentication_error':'server_error',message:'PRIVATE_BODY'}}),{status})}});
 await assert.rejects(service.generate({prompt:'safe'},{...f.scope,onDiagnostic:value=>events.push(value)}),{code:status===401?'IMAGE_PROVIDER_AUTH_REJECTED':'IMAGE_PROVIDER_RETRY_EXHAUSTED'});assert.equal(calls,status===401?1:3);assert.equal(events.length,calls);for(const event of events)assert.deepEqual(event,{status,error:{code:status===401?'invalid_api_key':'server_error',type:status===401?'authentication_error':'server_error'}});assert(!JSON.stringify(events).includes('PRIVATE'));
});
for(const status of [99,600,400.5,NaN,'400'])test('invalid HTTP status '+status+' never enters diagnostics',async t=>{
 const f=await fixture(t),events=[];const service=createCodexImageService({resolveProvider:provider,sleep:async()=>{},fetchImpl:async()=>({ok:false,status,headers:new Headers(),text:async()=>'{}'})});await assert.rejects(service.generate({prompt:'safe'},{...f.scope,onDiagnostic:value=>events.push(value)}));assert.deepEqual(events,[]);
});

test('image generation accepts the same archived reference in later runs and rejects legacy random links',async t=>{
  const {scope,media}=await fixture(t);
  const attachment=await media.persistBytes(png);
  const messages=[{id:'source',conversationId:'conversation',sequence:1,status:'delivered',
    sender:{type:'human',id:'sender'},blocks:[{type:'image',url:'/media-local/'+attachment.relativePath}]}];
  const portOptions={characterId:'role',conversationId:'conversation',messages,readStored:media.readStored,assertCurrent:()=>true};
  const before=createGroupMediaReferences({...portOptions,runId:'old'});
  const current=createGroupMediaReferences({...portOptions,runId:'current'});
  t.after(()=>{before.dispose();current.dispose();});
  const stale='suna-media://'+'a'.repeat(48);
  const stable=before.imageRef('source',0);
  assert.equal(current.imageRef('source',0),stable);
  let dispatches=0;
  const service=createCodexImageService({
    resolveReference:async ({id})=>{
      const image=await current.read(id);
      return {data:image.bytes,descriptor:{mime:image.mime,width:image.width,height:image.height}};
    },
    imageTransport:async ({referenceImages})=>{
      dispatches++;
      assert.equal(referenceImages.length,1);
      return {bytes:Buffer.from(png)};
    },
  });
  const input=id=>({prompt:'isolated image',references:[{kind:'media',id}]});
  await assert.rejects(service.generate(input(stale),scope),error=>{
    assert.equal(error.code,'MESSAGE_IMAGE_REFERENCE_INVALID');
    const receipt=failedToolReceipt(error);
    assert.equal(receipt.error.code,'MESSAGE_IMAGE_REFERENCE_INVALID');
    assert.match(receipt.error.message,/归档图片链接/);
    assert.equal(receipt.terminate,false);
    assert(!JSON.stringify(receipt).includes(stale));
    return true;
  });
  assert.equal(dispatches,0);
  assert.equal((await service.generate(input(stable),scope)).ok,true);
  assert.equal(dispatches,1);
});
