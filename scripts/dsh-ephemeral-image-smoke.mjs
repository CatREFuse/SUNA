// Investigation fixture, NOT product transport. No screen capture or external I/O.
// A temporary bridge uses the public DSH adapter/provider extension to authenticate
// run-scoped requests. Only the local client relay ever receives synthetic pixels.
import http from 'node:http';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomBytes} from 'node:crypto';
import {deflateSync} from 'node:zlib';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {mkdtemp,readFile,writeFile,mkdir,cp,rm,readdir,realpath} from 'node:fs/promises';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createBookServer} from '../src/server.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const temp=await realpath(await mkdtemp(path.join(os.tmpdir(),'sandbook-ephemeral-image-')));
const dataDir=path.join(temp,'data'),pluginDir=path.join(temp,'bridge'),runtimeDir=path.resolve(process.argv[2]||path.join(root,'runtime/dsh'));
const secret=randomBytes(32).toString('hex'),bindings=new Map(),audit=[],checks=[],errors=[],logs=[],observedEvents=[];
const images=new Map(),captureCounts=new Map(),modelSteps=new Map(),cases=new Map();
let runtime,app,csrf,failed,hold=false,captureReady,heldRequest;
const pass=name=>{checks.push({name,passed:true});console.log('PASS '+name);};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function crc(bytes){let n=0xffffffff;for(const byte of bytes){n^=byte;for(let j=0;j<8;j++)n=(n>>>1)^((n&1)?0xedb88320:0);}return (n^0xffffffff)>>>0;}
function png(){const chunk=(type,data)=>{const t=Buffer.from(type),size=Buffer.alloc(4),sum=Buffer.alloc(4);size.writeUInt32BE(data.length);sum.writeUInt32BE(crc(Buffer.concat([t,data])));return Buffer.concat([size,t,data,sum]);};const h=Buffer.alloc(13);h.writeUInt32BE(32,0);h.writeUInt32BE(32,4);h[8]=8;h[9]=2;const raw=Buffer.concat(Array.from({length:32},()=>Buffer.concat([Buffer.from([0]),randomBytes(96)])));return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',h),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);}
for(const name of ['a','b','cancel'])images.set(name,png());
const readBody=async req=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);return JSON.parse(Buffer.concat(chunks).toString());};
const send=(res,status,value)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
function dispose(binding){binding?.pixels?.fill(0);if(binding)delete binding.pixels;}
const relay=http.createServer(async(req,res)=>{try{
  if(req.headers.authorization!=='Bearer '+secret)return send(res,401,{error:'unauthorized'});
  const body=await readBody(req);
  if(req.url==='/control/start'){
    assert.equal(bindings.has(body.sessionId),false);bindings.set(body.sessionId,{...body,pixels:null});
    audit.push({kind:'start',runId:body.runId,sessionId:body.sessionId,capabilities:body.inputModalities});return send(res,200,{ok:true});
  }
  if(req.url==='/control/end'){
    const binding=bindings.get(body.sessionId);if(binding?.runId===body.runId){dispose(binding);bindings.delete(body.sessionId);}audit.push({kind:'end',runId:body.runId});return send(res,200,{ok:true});
  }
  const binding=bindings.get(req.headers['x-suna-session']);
  if(!binding||binding.runId!==req.headers['x-suna-run'])return send(res,410,{error:'run ended'});
  assert.equal(JSON.stringify(body).includes('data:image'),false,'DSH request already contained pixels');
  const wire=structuredClone(body),main=wire.tools?.some(tool=>tool.function.name==='screenshot');
  const pixels=main?binding.pixels:null;
  if(pixels)wire.messages.push({role:'user',content:[{type:'text',text:'Current run screen input.'},{type:'image_url',image_url:{url:'data:image/png;base64,'+pixels.toString('base64')}}]});
  const response=await fetch(upstreamUrl+'/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json','x-fixture-run':binding.runId},body:JSON.stringify(wire),signal:AbortSignal.timeout(15000)});
  res.writeHead(response.status,{'content-type':response.headers.get('content-type')});for await(const part of response.body)res.write(part);res.end();
}catch(error){errors.push(error.message);if(!res.headersSent)res.writeHead(500);res.end('{}');}});
const upstream=http.createServer(async(req,res)=>{try{
  const body=await readBody(req),runId=req.headers['x-fixture-run'],binding=[...bindings.values()].find(value=>value.runId===runId);
  assert(binding);assert.equal(req.headers['x-suna-session'],undefined);assert.equal(req.headers.authorization,undefined);
  const imageParts=body.messages.flatMap(message=>Array.isArray(message.content)?message.content.filter(block=>block.type==='image_url'):[]);
  const imageHashes=imageParts.map(block=>sha(Buffer.from(block.image_url.url.split(',')[1],'base64')));
  const main=body.tools?.some(tool=>tool.function.name==='screenshot');
  audit.push({kind:'wire',runId,contextId:binding.contextId,model:body.model,main,imageHashes});
  res.writeHead(200,{'content-type':'text/event-stream'});
  const frame=(delta,finish_reason=null)=>res.write(`data: ${JSON.stringify({id:'ephemeral-'+audit.length,object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason}]})}\n\n`);
  if(!main){assert.equal(imageHashes.length,0);frame({role:'assistant',content:'Protocol QA'});frame({},'stop');}
  else{
    const mode=cases.get(binding.contextId)||'revisit',step=(modelSteps.get(runId)||0)+1;modelSteps.set(runId,step);
    let name,args={};
    if(mode==='revisit'){assert.equal(imageHashes.length,0);name='send_message';args={content:'<dialog>新 Run 没有旧图像。</dialog>'};}
    else if(step===1){assert.equal(imageHashes.length,0);name='screenshot';}
    else if(mode==='text'){assert.equal(imageHashes.length,0);assert(JSON.stringify(body.messages).includes('model.images.unsupported'));name='send_message';args={content:'<dialog>模型不支持图像。</dialog>'};}
    else{
      assert.deepEqual(imageHashes,[sha(images.get(mode))]);
      if(hold){heldRequest={runId,body:structuredClone(body),headers:{authorization:'Bearer '+secret,'x-suna-session':binding.sessionId,'x-suna-run':runId}};captureReady?.();return;}
      if(step===2){name='fixture_continue';}else{name='send_message';args={content:'<dialog>已处理本 Run 的临时合成图像。</dialog>'};}
    }
    frame({role:'assistant',tool_calls:[{index:0,id:'call-'+runId+'-'+step,type:'function',function:{name,arguments:JSON.stringify(args)}}]});frame({},'tool_calls');
  }
  res.end('data: [DONE]\n\n');
}catch(error){errors.push(error.message);if(!res.headersSent)res.writeHead(500);res.end('{}');}});
async function listen(server){await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return `http://127.0.0.1:${server.address().port}`;}
const upstreamUrl=await listen(upstream),relayUrl=await listen(relay);
async function call(route,body,method){const response=await fetch(app.url+'/api'+route,{method:method??(body===undefined?'GET':'POST'),headers:{'content-type':'application/json',...(csrf?{'x-sandbook-csrf':csrf}:{})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(90000)});const value=await response.json();assert(response.ok,JSON.stringify(value));return value;}
try{
  await cp(path.join(root,'plugins/suna-dsh'),pluginDir,{recursive:true});
  let piRoot;try{piRoot=await realpath(path.join(runtimeDir,'node_modules/@deepseek-ai/dsh-llm-pi-ai'));}catch{const folder=(await readdir(path.join(runtimeDir,'node_modules/.pnpm'))).find(name=>name.startsWith('@deepseek-ai+dsh-llm-pi-ai@'));assert(folder);piRoot=await realpath(path.join(runtimeDir,'node_modules/.pnpm',folder,'node_modules/@deepseek-ai/dsh-llm-pi-ai'));}
  const piDist=path.join(await realpath(path.resolve(piRoot,'../../@earendil-works/pi-ai')),'dist'),url=file=>JSON.stringify(pathToFileURL(file).href);
  // This standalone fixture is installed only in its mkdtemp profile.
  const helper=`import {PiAiAdapter} from ${url(path.join(piRoot,'lib/index.js'))};
import {stream,streamSimple} from ${url(path.join(piDist,'api/openai-completions.js'))};
import {InMemoryCredentialStore} from ${url(path.join(piDist,'auth/credential-store.js'))};
export function install(ctx){
 const sessions=new Map(),route='ephemeral-fixture',endpoint=${JSON.stringify(relayUrl)},secret=${JSON.stringify(secret)};
 const models=['image-fixture','text-fixture'].map(id=>({id,name:id,provider:route,api:'openai-completions',baseUrl:endpoint+'/v1',input:id==='image-fixture'?['text','image']:['text'],reasoning:false,cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:128000,maxTokens:4096}));
 const dispatch=fn=>(model,context,options)=>{const binding=sessions.get(String(options.sessionId));if(!binding)throw Error('No active authenticated run');return fn(model,context,{...options,headers:{...options.headers,authorization:'Bearer '+secret,'x-suna-run':binding.runId,'x-suna-session':binding.sessionId}});};
 const piProvider={id:route,name:route,baseUrl:endpoint+'/v1',auth:{apiKey:{name:route,resolve:async({credential})=>({auth:credential?.key?{apiKey:credential.key}:{},source:route})}},getModels:()=>models,stream:dispatch(stream),streamSimple:dispatch(streamSimple)};
 const profiles=new Map([[route,{provider:route,displayName:route,piProvider,modelErrors:new Map(),configuredMaxTokens:new Map(),streamIdleTimeoutMs:15000,maxRequestImageBytes:8*1024*1024,requestImagePixelBudget:4096*4096,requestImageMaxBytes:8*1024*1024,retryPolicy:{mode:'normal',maxRetries:0,retryableCodes:[],initialDelayMs:500,maxDelayMs:10000,jitterRatio:0}}]]);
 const adapter=new PiAiAdapter({profiles:()=>profiles,resolveApiKey:async()=>secret,auth:{credentials:new InMemoryCredentialStore(),authContext:{env:async()=>undefined,fileExists:async()=>false}}});
 ctx.llm.registerAdapter([route],adapter);
 const control=async(kind,value)=>{const response=await fetch(endpoint+'/control/'+kind,{method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify(value)});if(!response.ok)throw Error('Relay control rejected');};
 return {async start(run,request){const info=await ctx.llm.resolveModelInfo(request.provider,request.model);const value={runId:run.id,sessionId:run.sessionId,contextId:request.contextId,provider:request.provider,model:request.model,inputModalities:info.inputModalities};await control('start',value);sessions.set(run.sessionId,value);},async end(run){sessions.delete(run.sessionId);if(run.sessionId)await control('end',{runId:run.id,sessionId:run.sessionId});}};
}
`;
  await writeFile(path.join(pluginDir,'ephemeral-fixture.mjs'),helper);
  let source=await readFile(path.join(pluginDir,'index.mjs'),'utf8');
  for(const [needle,replacement] of [
    ["export async function apply(ctx, config={}) {","export async function apply(ctx, config={}) {\n  const ephemeral=(await import('./ephemeral-fixture.mjs')).install(ctx);"],
    ['run.sessionId=sessionId;','run.sessionId=sessionId;await ephemeral.start(run,request);'],
    ['delete run.handle;active.delete(request.contextId);','await ephemeral.end(run);delete run.handle;active.delete(request.contextId);']
  ]){assert(source.includes(needle));source=source.replace(needle,replacement);}
  source=source.replace('run.error=errorText(error);','run.error=error.stack || errorText(error);');await writeFile(path.join(pluginDir,'index.mjs'),source);
  runtime=createDshRuntime({projectRoot:root,dataDir:path.join(dataDir,'runtime'),runtimeDir,pluginDir,logger:entry=>{logs.push(entry);if(entry.message?.includes("Error")||entry.message?.includes("error"))console.error(entry.message.slice(-3000));}});
  const rawRun=runtime.run.bind(runtime);
  const wrapper={...runtime,run:request=>{
    const onEvent=request.onEvent;
    return rawRun({...request,provider:'ephemeral-fixture',onEvent:event=>{observedEvents.push(event);onEvent?.(event);},tools:{...request.tools,
      screenshot:async()=>{const binding=[...bindings.values()].find(value=>value.contextId===request.contextId);assert(binding);if(!binding.inputModalities?.includes('image'))return {ok:false,error:{code:'model.images.unsupported'}};const mode=cases.get(request.contextId);const bytes=images.get(mode);assert(bytes);captureCounts.set(mode,(captureCounts.get(mode)||0)+1);dispose(binding);binding.pixels=Buffer.from(bytes);return {ok:true,captured:true,width:32,height:32,mime:'image/png',ephemeral:true};},
      fixture_continue:async()=>({ok:true})},toolSchemas:{...request.toolSchemas,screenshot:{description:'Synthetic image fixture only; never captures a screen.',parameters:{type:'object',properties:{},additionalProperties:false}},fixture_continue:{description:'Continue fixture.',parameters:{type:'object',properties:{},additionalProperties:false}}},toolTerminations:{...request.toolTerminations,screenshot:false,fixture_continue:false}});
  }};
  app=await createBookServer({projectRoot:root,dataDir,port:0,runtime:wrapper});csrf=(await call('/bootstrap')).csrfToken;
  await call('/settings',{toneEnabled:false,developerMode:true,background:{enabled:false}});
  await call('/runtime/model',{provider:'unused-config',model:'image-fixture',baseURL:relayUrl+'/unused',apiKey:'fixture-only'});
  const run=async(conversationId,mode)=>{
    // The Core computes this stable context; the test waits for its real bridge
    // start before the first actual request, never trusting model arguments.
    const original=wrapper.run;wrapper.run=request=>{cases.set(request.contextId,mode);return original(request);};
    try{return await call('/conversations/'+conversationId+'/messages',{text:'临时图像协议验收 '+mode,requestId:randomBytes(8).toString('hex')});}finally{wrapper.run=original;}
  };
  console.log('CAP',JSON.stringify(await runtime.getModelCapabilities({provider:'ephemeral-fixture',model:'image-fixture'})));const first=await run('welcome','a');assert.equal(first.runs[0].status,'completed',JSON.stringify(first));
  const firstImageCalls=audit.filter(value=>value.kind==='wire'&&value.imageHashes.length);assert.equal(firstImageCalls.length,2);assert.deepEqual(firstImageCalls.map(value=>value.imageHashes[0]),[sha(images.get('a')),sha(images.get('a'))]);assert.equal(bindings.size,0);
  pass('official DSH adapter transports authenticated session/run IDs; relay alone injects synthetic image on two current-run steps');
  const before=audit.length;await run('welcome','revisit');assert(audit.slice(before).filter(value=>value.kind==='wire').every(value=>value.imageHashes.length===0));pass('next run on the same durable DSH session receives no previous image');
  const other=await call('/conversations',{name:'Ephemeral concurrency',characterIds:['aiko'],kind:'direct'});
  // Set modes inside the immutable runtime call itself to support simultaneous
  // sessions without a global fixture mode.
  const directRun=wrapper.run;wrapper.run=request=>{cases.set(request.contextId,request.messages.at(-1).text.includes('concurrent-b')?'b':'a');return directRun(request);};
  await Promise.all([call('/conversations/welcome/messages',{text:'concurrent-a'}),call('/conversations/'+other.id+'/messages',{text:'concurrent-b'})]);wrapper.run=directRun;
  const hashes=new Set(audit.filter(value=>value.kind==='wire').flatMap(value=>value.imageHashes));assert(hashes.has(sha(images.get('a')))&&hashes.has(sha(images.get('b'))));assert.equal(bindings.size,0);pass('same character in two conversations runs concurrently with distinct image hashes and no cross-session pixels');
  await call('/runtime/model',{provider:'unused-config',model:'text-fixture',baseURL:relayUrl+'/unused',apiKey:'fixture-only'});const priorCaptures=[...captureCounts.values()].reduce((a,b)=>a+b,0);await run('welcome','text');assert.equal([...captureCounts.values()].reduce((a,b)=>a+b,0),priorCaptures);pass('official resolveModelInfo reports text-only model and capture is refused before creating pixels');
  await call('/runtime/model',{provider:'unused-config',model:'image-fixture',baseURL:relayUrl+'/unused',apiKey:'fixture-only'});hold=true;
  const arrived=new Promise(resolve=>{captureReady=resolve;}),pending=run('welcome','cancel');await Promise.race([arrived,delay(15000).then(()=>{throw Error('Held request timeout');})]);await call('/conversations/welcome/cancel',{});await pending;hold=false;assert.equal(bindings.size,0);
  const stale=await fetch(relayUrl+'/v1/chat/completions',{method:'POST',headers:{...heldRequest.headers,'content-type':'application/json'},body:JSON.stringify({model:'image-fixture',messages:[]})});assert.equal(stale.status,410);pass('cancellation zeroes image buffers and late authenticated requests from the ended run are rejected');
  await runtime.stop();const afterRestart=audit.length;await run('welcome','revisit');assert(audit.slice(afterRestart).filter(value=>value.kind==='wire').every(value=>value.imageHashes.length===0));pass('DSH restart resumes the session without restoring any image');
  const snapshot=await call('/snapshot');assert(snapshot.messages.some(message=>message.sender.type==='character'&&message.status==='delivered'));assert(snapshot.messageTasks.some(task=>task.status==='completed'));
  await app.close();app=undefined;
  let scannedFiles=0,sqliteFiles=0,sessionFiles=0;const needles=[...images.values()].flatMap(value=>[value,Buffer.from(value.toString('base64'))]);
  async function scan(dir){for(const entry of await readdir(dir,{withFileTypes:true})){const file=path.join(dir,entry.name);if(entry.isDirectory())await scan(file);else if(entry.isFile()){const bytes=await readFile(file);scannedFiles++;if(file.endsWith('.sqlite'))sqliteFiles++;if(file.includes('/sessions/')||file.endsWith('.jsonl'))sessionFiles++;for(const needle of needles)assert.equal(bytes.includes(needle),false,'Image bytes persisted: '+path.relative(temp,file));assert.equal(bytes.includes(Buffer.from('data:image/png;base64,')),false,'Inline image persisted: '+path.relative(temp,file));}}}
  await scan(dataDir);assert(sqliteFiles>0);assert(sessionFiles>0);for(const needle of needles)assert.equal(Buffer.from(JSON.stringify({logs,observedEvents,snapshot})).includes(needle),false);assert.equal(errors.length,0,errors.join('\n'));
  pass('all app/DSH files scanned: session journal, attachment directories, SQLite/outbox and captured events/logs contain no synthetic pixel bytes or base64');
  checks.at(-1).scannedFiles=scannedFiles;checks.at(-1).sqliteFiles=sqliteFiles;checks.at(-1).sessionFiles=sessionFiles;
}catch(error){failed=error;console.error(error.stack);console.error(JSON.stringify(logs.slice(-6)));}finally{
  if(app)await app.close();else if(runtime)await runtime.close();for(const binding of bindings.values())dispose(binding);bindings.clear();for(const server of [relay,upstream]){server.closeAllConnections();if(server.listening)await new Promise(resolve=>server.close(resolve));}
  await rm(temp,{recursive:true,force:true});await mkdir(path.join(root,'artifacts'),{recursive:true});await writeFile(path.join(root,'artifacts/dsh-ephemeral-image-smoke.json'),JSON.stringify({createdAt:new Date().toISOString(),passed:!failed,packaged:false,productImplemented:false,screenCaptured:false,externalCalls:false,runtimeDir,checks,audit,captureCounts:Object.fromEntries(captureCounts),temporaryDataRemoved:true,evidence:'Official DSH core + public PiAiAdapter/provider extension in a temporary fixture bridge + real app SQLite/outbox; only local client relay transforms wire requests. Synthetic PNGs never enter DSH. This proves an explicit OpenAI-completions adapter design, not arbitrary external DSH routes.',...(failed?{error:failed.message}:{})},null,2));
}
if(failed)process.exitCode=1;else console.log('PASS '+checks.length+' ephemeral image protocol checks');
