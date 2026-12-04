// Formal Core -> official DSH -> native OAuth Responses -> Client image relay.
// Capture, OAuth grant and upstream Responses are isolated fixtures; no screen or external model is used.
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {randomBytes,createHash} from 'node:crypto';
import {deflateSync} from 'node:zlib';
import {mkdtemp,realpath,readFile,readdir,writeFile,mkdir,rm,cp,rename} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createBookServer} from '../src/server.mjs';
import {decodeSessionJournal} from './session-journal.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const temporary=await realpath(await mkdtemp(path.join(os.tmpdir(),'sandbook-openai-image-')));
const dataDir=path.join(temporary,'data'),pluginDir=path.join(temporary,'bridge');
const checks=[],wires=[],captures=[],events=[],logs=[],errors=[],steps=new Map(),captureModes=new Map(),releasedRuns=new Set();
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
let runtime,app,csrf,health,failed,steerEntered,releaseSteer,withdrawEntered,withdrawAborted=false;
let runtimeDir=process.env.SAND_SMOKE_RUNTIME_DIR;
if(!runtimeDir){try{runtimeDir=JSON.parse(await readFile(path.join(root,'.suna-dev/runtime/dsh-selected.json'),'utf8')).path;}catch(error){if(error.code!=='ENOENT')throw error;}}
runtimeDir=path.resolve(runtimeDir||path.join(root,'runtime/dsh'));
const pass=name=>{checks.push({name,passed:true});console.log('PASS '+name);};
function png(){
  const crc=bytes=>{let value=0xffffffff;for(const byte of bytes){value^=byte;for(let bit=0;bit<8;bit++)value=(value>>>1)^((value&1)?0xedb88320:0);}return(value^0xffffffff)>>>0;};
  const chunk=(type,bytes)=>{const name=Buffer.from(type),length=Buffer.alloc(4),checksum=Buffer.alloc(4);length.writeUInt32BE(bytes.length);checksum.writeUInt32BE(crc(Buffer.concat([name,bytes])));return Buffer.concat([length,name,bytes,checksum]);};
  const header=Buffer.alloc(13);header.writeUInt32BE(32,0);header.writeUInt32BE(32,4);header[8]=8;header[9]=2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.concat(Array.from({length:32},()=>Buffer.concat([Buffer.from([0]),randomBytes(96)]))))),chunk('IEND',Buffer.alloc(0))]);
}
const pixels={a:png(),b:png()},pixelHashes=Object.fromEntries(Object.entries(pixels).map(([name,bytes])=>[name,sha(bytes)]));
const fixtureGrant={kind:'grant',payload:{type:'oauth',access:'fixture-openai-image-access',refresh:'fixture-openai-image-refresh',expires:Date.now()+3600000,clientId:'fixture-openai-image',scopes:['chatgpt.tokens.use.direct']}};
const modeOf=value=>[...JSON.stringify(value).matchAll(/marker:([a-z0-9]+)/g)].at(-1)?.[1]||'auxiliary';
function responseSse(output,sequence){
  const frames=[{type:'response.created',response:{id:'resp_image_'+sequence}}];
  for(const [index,item] of output.entries()){
    frames.push({type:'response.output_item.added',output_index:index,item:item.type==='function_call'?{...item,arguments:''}:item});
    if(item.type==='function_call')frames.push({type:'response.function_call_arguments.done',output_index:index,arguments:item.arguments});
    frames.push({type:'response.output_item.done',output_index:index,item});
  }
  frames.push({type:'response.completed',response:{id:'resp_image_'+sequence,model:'gpt-6.1-sol',status:'completed',output,usage:{input_tokens:8,output_tokens:4,total_tokens:12,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:1}}}});
  return new Response(frames.map(frame=>`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''),{headers:{'content-type':'text/event-stream'}});
}
async function fixtureFetch(url,options){
  try{
    assert.equal(String(url),'https://api.openai.com/v1/responses','native endpoint must remain fixed');
    const headers=new Headers(options.headers),body=JSON.parse(options.body),mode=modeOf(body.input);
    assert.equal(headers.get('authorization'),'Bearer '+fixtureGrant.payload.access);
    assert.equal(headers.get('x-suna-run'),null);assert.equal(headers.get('x-suna-session'),null);
    assert.equal(body.store,false);assert.equal(body.stream,true);assert.equal(body.model,'gpt-6.1-sol');
    for(const field of ['max_output_tokens','temperature','prompt_cache_options','prompt_cache_retention'])assert.equal(Object.hasOwn(body,field),false,field);
    const images=body.input.flatMap(item=>Array.isArray(item.content)?item.content.filter(block=>block.type==='input_image'):[]).map(block=>sha(Buffer.from(block.image_url.split(',')[1],'base64')));
    const tools=[...(body.tools??[]),...body.input.filter(item=>item.type==='additional_tools').flatMap(item=>item.tools??[])].map(tool=>tool.name);
    const main=tools.includes('screenshot');wires.push({mode,main,images,tools,nativeAuthorization:true,store:false});
    const sequence=wires.length;
    if(!main){assert.equal(images.length,0);return responseSse([{type:'message',id:'msg_aux_'+sequence,role:'assistant',status:'completed',content:[{type:'output_text',text:'Protocol QA',annotations:[]}]}],sequence);}
    const step=(steps.get(mode)||0)+1;steps.set(mode,step);let name,args={};
    if(mode.startsWith('revisit')){assert.equal(images.length,0);name='send_message';args={content:'<dialog>新执行轮没有旧图像。</dialog>'};}
    else if(step===1){assert.equal(images.length,0);name='screenshot';}
    else if(mode==='denied'){assert.equal(images.length,0);assert.match(JSON.stringify(body.input),/permission.denied|tool.disabled/);name='send_message';args={content:'<dialog>未采集屏幕。</dialog>'};}
    else if(mode==='steer'&&step>=3){assert.equal(images.length,0);name='send_message';args={content:'<dialog>插队后保留同一执行轮，临时图像已清除。</dialog>'};}
    else{
      assert.deepEqual(images,[pixelHashes[mode.startsWith('b')?'b':'a']],`current-run image missing or crossed: ${mode} step ${step}`);
      if(mode==='steer'&&step===2){steerEntered?.();await new Promise(resolve=>releaseSteer=resolve);}
      if(mode==='withdraw'){
        withdrawEntered?.();await new Promise((_,reject)=>{const abort=()=>{withdrawAborted=true;reject(Object.assign(new Error('fixture request cancelled'),{name:'AbortError'}));};options.signal.addEventListener('abort',abort,{once:true});if(options.signal.aborted)abort();});
      }
      if(mode==='error')return new Response(JSON.stringify({error:{message:pixels.a.toString('base64')}}),{status:400,headers:{'content-type':'application/json'}});
      name=step===2?'recall_memory':'send_message';args=step===2?{query:'OAuth image fixture'}:{content:'<dialog>OAuth 原生临时图像链路完成。</dialog>'};
    }
    const call={type:'function_call',id:`fc_${mode}_${step}`,call_id:`call_${mode}_${step}`,name,arguments:JSON.stringify(args),status:'completed'};
    return responseSse([call],sequence);
  }catch(error){if(!options.signal.aborted){errors.push(error.message);console.error('MODEL FIXTURE',error.message);}throw error;}
}
async function call(route,body,method){
  const response=await fetch(app.url+'/api'+route,{method:method??(body===undefined?'GET':'POST'),headers:{'content-type':'application/json',...(csrf?{'x-sandbook-csrf':csrf}:{}),...app.nativeHeaders},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(90000)});
  const value=await response.json();assert(response.ok,JSON.stringify(value));return value;
}
async function until(promise,label){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>timer=setTimeout(()=>reject(new Error(label+' timed out')),20000))]);}finally{clearTimeout(timer);}}
let sourceProof,scanResult;
try{
  await mkdir(path.join(dataDir,'runtime/client-auth'),{recursive:true});
  await writeFile(path.join(dataDir,'runtime/client-auth/client-openai.json'),JSON.stringify(fixtureGrant),{mode:0o600});
  await cp(path.join(root,'plugins/suna-dsh'),pluginDir,{recursive:true});
  await rename(path.join(pluginDir,'index.mjs'),path.join(pluginDir,'product-index.mjs'));
  // Negative network guard only. The complete production apply/helpers remain byte-identical.
  await writeFile(path.join(pluginDir,'index.mjs'),`export * from './product-index.mjs';\nimport {apply as productApply} from './product-index.mjs';\nexport async function apply(ctx,config){const nativeFetch=globalThis.fetch;globalThis.fetch=(input,init)=>{const url=new URL(input instanceof Request?input.url:input);if(url.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(url.hostname))throw new Error('SMOKE_EXTERNAL_NETWORK_FORBIDDEN');return nativeFetch(input,init);};return productApply(ctx,config);}\n`);
  sourceProof={productApplySha256:sha(await readFile(path.join(pluginDir,'product-index.mjs'))),sourceApplySha256:sha(await readFile(path.join(root,'plugins/suna-dsh/index.mjs')))};assert.equal(sourceProof.productApplySha256,sourceProof.sourceApplySha256);
  runtime=createDshRuntime({projectRoot:root,dataDir:path.join(dataDir,'runtime'),runtimeDir,pluginDir,ephemeralFetch:fixtureFetch,logger:entry=>logs.push(entry)});
  app=await createBookServer({projectRoot:root,dataDir,runtime,port:0,toolServices:{
    captureScreen:async binding=>{binding.signal.throwIfAborted();assert.equal(binding.permissionGranted,true);const mode=captureModes.get(binding.characterId+':'+binding.conversationId);assert(mode);captures.push({mode,runId:binding.runId,characterId:binding.characterId,conversationId:binding.conversationId,revision:binding.grantRevision});return {mime:'image/png',data:pixels[mode.startsWith('b')?'b':'a'].toString('base64'),width:32,height:32,capturedAt:new Date().toISOString(),displayId:'synthetic',grantRevision:binding.grantRevision};},
    releaseScreenRun:runId=>releasedRuns.add(runId),
  }});
  const unsubscribe=app.book.subscribe(event=>events.push(event));
  csrf=(await call('/bootstrap')).csrfToken;await call('/settings',{developerMode:true,toneEnabled:false,background:{enabled:false},groupScheduler:{enabled:false}});
  const grant=async(conversationId,enabled)=>{const state=await call('/permissions');return call('/permissions',{expectedVersion:state.version,characterId:'aiko',tool:'screenshot',scope:'conversation',conversationId,field:'local',value:enabled?'allow':'deny'},'PATCH');};
  await call('/runtime/model',{source:'openai-auth',model:'gpt-6.1-sol'});
  const capability=await runtime.getModelCapabilities();health=await runtime.health();assert.equal(capability.imageInput,true);assert.equal(capability.ephemeralTransport,true);assert.equal(capability.provider,'suna-openai');pass('official rc5 native OAuth model metadata enables the production ephemeral Responses route');
  await grant('welcome',true);
  const send=async(conversationId,mode,complete=true)=>{captureModes.set('aiko:'+conversationId,mode);const result=await call('/conversations/'+conversationId+'/messages',{text:'marker:'+mode,mentionIds:['aiko']});if(complete)assert.equal(result.runs[0].status,'completed',JSON.stringify(result));return result;};
  await send('welcome','a1');assert.equal(wires.filter(wire=>wire.mode==='a1'&&wire.images.length).length,2);pass('formal Core screenshot reaches two native OAuth Responses steps and send_message completes durable outbox');
  await send('welcome','revisit1');assert(wires.filter(wire=>wire.mode==='revisit1').every(wire=>!wire.images.length));
  const other=await call('/conversations',{title:'OAuth isolation',participantIds:['aiko'],kind:'group',scheduler:{enabled:false}});await grant(other.id,true);
  await Promise.all([send('welcome','a2'),send(other.id,'b1')]);pass('a later Run has no previous pixels and concurrent same-character conversations retain distinct images');
  const steerReady=new Promise(resolve=>steerEntered=resolve),steerRun=send('welcome','steer');await until(steerReady,'steer image step');
  const receipt=await app.book.sendPluginTTM({pluginId:'suna-fixture',characterId:'aiko',conversationId:'welcome',deliveryId:'oauth-image-steer',mode:'steer',content:'TTUF system marker:steer'});assert.equal(receipt.appliedMode,'steer');releaseSteer();const steerResult=await steerRun;
  assert.equal(captures.find(capture=>capture.mode==='steer').runId,receipt.runId);assert.equal(captures.filter(capture=>capture.mode==='steer').length,1);assert.equal(wires.filter(wire=>wire.mode==='steer'&&wire.images.length).length,1);
  assert(app.book.snapshot().messages.some(message=>message.runId===steerResult.runs[0].id&&message.status==='delivered'&&message.text==='插队后保留同一执行轮，临时图像已清除。'));pass('TTUF steer clears pixels without replacing or cancelling the active native OAuth Run');
  const rejected=await send('welcome','error',false);assert.equal(rejected.runs[0].status,'failed');assert(!JSON.stringify(rejected).includes(pixels.a.toString('base64')));pass('native provider error echo is sanitized before the real SDK, DSH events and visible state');
  const withdrawing=new Promise(resolve=>withdrawEntered=resolve),pending=send('welcome','withdraw',false);await until(withdrawing,'withdraw image request');await grant('welcome',false);const cancelled=await pending;assert.equal(cancelled.runs[0].status,'cancelled');assert.equal(withdrawAborted,true);
  const captureCount=captures.length;await send('welcome','denied');assert.equal(captures.length,captureCount);pass('permission withdrawal aborts an in-flight native image request and a later denied tool cannot capture');
  await grant('welcome',true);await runtime.stop();await send('welcome','revisit2');assert(wires.filter(wire=>wire.mode==='revisit2').every(wire=>!wire.images.length));pass('runtime restart resumes the durable native Session with no retained image');
  const snapshot=await call('/snapshot');assert(snapshot.messageTasks.some(task=>task.status==='completed'));assert.deepEqual(JSON.parse(await readFile(path.join(dataDir,'runtime/client-auth/client-openai.json'),'utf8')),fixtureGrant);
  unsubscribe();await app.close();app=undefined;
  const needles=Object.values(pixels).flatMap(bytes=>[bytes,Buffer.from(bytes.toString('base64'))]);let files=0,sqlite=0,journals=0,journalEvents=0;
  async function scan(directory){for(const entry of await readdir(directory,{withFileTypes:true})){const filename=path.join(directory,entry.name);if(entry.isDirectory())await scan(filename);else if(entry.isFile()){const raw=await readFile(filename),bytes=filename.endsWith('.jsonl.zstd')?decodeSessionJournal(raw):raw;files++;if(filename.endsWith('.sqlite'))sqlite++;if(filename.endsWith('.jsonl.zstd')){journals++;journalEvents+=bytes.toString().trim().split('\n').length-1;}for(const needle of needles)assert(!bytes.includes(needle),filename);assert(!bytes.includes(Buffer.from('data:image/png;base64,')),filename);}}}
  await scan(dataDir);const observed=Buffer.from(JSON.stringify({snapshot,logs,events}));for(const needle of needles)assert(!observed.includes(needle));assert.equal(errors.length,0,errors.join('\n'));assert(sqlite&&journals&&journalEvents>20);assert(captures.every(capture=>releasedRuns.has(capture.runId)));
  scanResult={files,sqlite,journals,journalEvents,observablePixels:false};pass('all compressed Session frames, SQLite, attachments, runtime logs and events contain no image bytes or Base64; OAuth grant is unchanged');
}catch(error){failed=error;console.error(error.stack);console.error(JSON.stringify(logs.slice(-3)));}
finally{
  releaseSteer?.();if(app)await app.close();else await runtime?.close();await rm(temporary,{recursive:true,force:true});
  await mkdir(path.join(root,'artifacts'),{recursive:true});await writeFile(path.join(root,'artifacts/dsh-openai-ephemeral-smoke.json'),JSON.stringify({createdAt:new Date().toISOString(),passed:!failed,packaged:false,productionRuntime:true,productionCore:true,runtimeDir,runtimeVersion:health?.runtimeVersion,pluginVersion:health?.pluginVersion,provider:'suna-openai',protocol:'openai-responses',screenCaptured:false,externalCalls:false,captureHost:'synthetic random PNG',authorization:'temporary fake OAuth grant',networkGuard:'temporary entry wrapper rejects all non-loopback child fetch; official apply and helpers retain source bytes',sourceProof,checks,wires,captures,scan:scanResult,temporaryDataRemoved:true,...(failed?{error:failed.message}:{})},null,2));
}
if(failed)process.exitCode=1;
