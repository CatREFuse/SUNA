// Real production runtime/adapter/relay, with synthetic capture and localhost model.
// Uses the formal Core screenshot handler. Only capture host and model are fixtures.
import http from 'node:http';
import {decodeSessionJournal} from './session-journal.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {randomBytes,createHash} from 'node:crypto';
import {deflateSync} from 'node:zlib';
import {mkdtemp,realpath,readFile,readdir,writeFile,mkdir,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createBookServer} from '../src/server.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),dataDir=await realpath(await mkdtemp(path.join(os.tmpdir(),'sandbook-product-image-')));
const checks=[],audit=[],events=[],logs=[],errors=[],steps=new Map(),captureModes=new Map(),captures=[],releasedRuns=new Set();
const smokeRuntimeDir=process.env.SAND_SMOKE_RUNTIME_DIR?path.resolve(process.env.SAND_SMOKE_RUNTIME_DIR):undefined;
let runtime,app,csrf,health,failed,waitHeld,hold=false,ttmReady,releaseTtm;
const pass=name=>{checks.push({name,passed:true});console.log('PASS '+name);};
const sha=b=>createHash('sha256').update(b).digest('hex');
function png(){function crc(b){let n=0xffffffff;for(const x of b){n^=x;for(let i=0;i<8;i++)n=(n>>>1)^((n&1)?0xedb88320:0);}return (n^0xffffffff)>>>0;}function chunk(t,b){const type=Buffer.from(t),n=Buffer.alloc(4),c=Buffer.alloc(4);n.writeUInt32BE(b.length);c.writeUInt32BE(crc(Buffer.concat([type,b])));return Buffer.concat([n,type,b,c]);}const h=Buffer.alloc(13);h.writeUInt32BE(32,0);h.writeUInt32BE(32,4);h[8]=8;h[9]=2;return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',h),chunk('IDAT',deflateSync(Buffer.concat(Array.from({length:32},()=>Buffer.concat([Buffer.from([0]),randomBytes(96)]))))),chunk('IEND',Buffer.alloc(0))]);}
const pixels={a:png(),b:png()};
function modeOf(text){return [...text.matchAll(/marker:([a-z0-9]+)/g)].at(-1)?.[1]||'none';}
const model=http.createServer(async(req,res)=>{try{
  const parts=[];for await(const part of req)parts.push(part);const body=JSON.parse(Buffer.concat(parts).toString()),mode=modeOf(JSON.stringify(body.messages));
  assert.equal(req.headers.authorization,'Bearer local-product-model-key');assert.equal(req.headers['x-suna-run'],undefined);assert.equal(req.headers['x-suna-session'],undefined);
  const images=body.messages.flatMap(message=>Array.isArray(message.content)?message.content.filter(block=>block.type==='image_url'):[]).map(block=>sha(Buffer.from(block.image_url.url.split(',')[1],'base64')));
  const main=body.tools?.some(tool=>tool.function.name==='screenshot');audit.push({mode,main:!!main,images,...(body.tools?{tools:body.tools.map(value=>value.function.name)}:{})});
  res.writeHead(200,{'content-type':'text/event-stream'});const frame=(delta,finish_reason=null)=>res.write(`data: ${JSON.stringify({id:'image-'+audit.length,object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason}]})}\n\n`);
  if(!main){assert.equal(images.length,0);frame({role:'assistant',content:'Protocol QA'});frame({},'stop');}
  else{
    const step=(steps.get(mode)||0)+1;steps.set(mode,step);let name,args={};
    if(mode.startsWith('revisit')){assert.equal(images.length,0);name='send_message';args={content:'<dialog>此 Run 没有旧图像。</dialog>'};}
    else if(step===1){assert.equal(images.length,0);name='screenshot';}
    else if(mode==='ttm'&&step>=3){assert.equal(images.length,0);if(step===3)name='screenshot';else{assert(/permission.denied|tool.disabled/.test(JSON.stringify(body.messages)));name='send_message';args={content:'<dialog>插件插队后已关闭本轮截图权限。</dialog>'};}}
    else if(mode==='text'||mode==='denied'){assert.equal(images.length,0);assert(/model.images.unsupported|tool.disabled|permission.denied/.test(JSON.stringify(body.messages)));name='send_message';args={content:'<dialog>采集未执行。</dialog>'};}
    else{assert.deepEqual(images,[sha(mode.startsWith('b')?pixels.b:pixels.a)]);if(mode==='ttm'&&step===2){ttmReady?.();await new Promise(resolve=>releaseTtm=resolve);}if(hold){waitHeld?.();return;}if(step===2){name='recall_memory';args={query:'image protocol fixture'};}else{name='send_message';args={content:'<dialog>当前 Run 临时图像链路完成。</dialog>'};}}
    frame({role:'assistant',tool_calls:[{index:0,id:'call-'+mode+'-'+step,type:'function',function:{name,arguments:JSON.stringify(args)}}]});frame({},'tool_calls');
  }
  res.end('data: [DONE]\n\n');
}catch(error){errors.push(error.message);console.error('MODEL FIXTURE',error.message);if(!res.headersSent)res.writeHead(500);res.end('{}');}});
await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));const baseURL=`http://127.0.0.1:${model.address().port}/v1`;
async function call(route,body,method){const response=await fetch(app.url+'/api'+route,{method:method??(body===undefined?'GET':'POST'),headers:{'content-type':'application/json',...(csrf?{'x-sandbook-csrf':csrf}:{}),...app.nativeHeaders},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(90000)});const value=await response.json();assert(response.ok,JSON.stringify(value));return value;}
try{
  runtime=createDshRuntime({projectRoot:root,dataDir:path.join(dataDir,'runtime'),runtimeDir:smokeRuntimeDir,logger:entry=>logs.push(entry)});
  const screenAccess={
    capture:async info=>{const mode=captureModes.get(info.characterId+':'+info.conversationId);assert(info.permissionGranted===true&&info.triggerId);assert.equal(info.isOwner,undefined);assert(info.runId&&info.signal instanceof AbortSignal);info.signal.throwIfAborted();captures.push({mode,runId:info.runId,revision:info.grantRevision});return {mime:'image/png',data:(mode.startsWith('b')?pixels.b:pixels.a).toString('base64'),width:32,height:32,displayId:'synthetic',capturedAt:new Date().toISOString(),grantRevision:info.grantRevision};},
    releaseRun:runId=>releasedRuns.add(runId),
  };
  app=await createBookServer({projectRoot:root,dataDir,runtime,toolServices:{captureScreen:screenAccess.capture,releaseScreenRun:screenAccess.releaseRun},port:0});csrf=(await call('/bootstrap')).csrfToken;await call('/settings',{developerMode:true,toneEnabled:false,background:{enabled:false}});
  const grant=async(conversationId,enabled)=>{const current=await call('/permissions');return call('/permissions',{characterId:'aiko',tool:'screenshot',scope:'conversation',conversationId,field:'local',value:enabled?'allow':'deny',expectedVersion:current.version},'PATCH');};await grant('welcome',true);assert((await call('/snapshot')).capabilities.tools.includes('screenshot'),'Formal screenshot is not exposed');
  const config={provider:'product-images',model:'vision-model',models:['text-model'],imageModels:['vision-model'],baseURL,apiKey:'local-product-model-key'};await call('/runtime/model',config);
  const capable=await runtime.getModelCapabilities();health=await runtime.health();assert.equal(capable.imageInput,true);assert.equal(capable.ephemeralTransport,true);assert.equal((await runtime.getModelCapabilities({model:'text-model'})).imageInput,false);pass('actual official model capabilities and explicit imageModels match the production relay route');
  const send=async(id,mode)=>{captureModes.set('aiko:'+id,mode);const value=await call('/conversations/'+id+'/messages',{text:'marker:'+mode,mentionIds:['aiko']});assert.equal(value.runs[0].status,'completed',JSON.stringify(value));return value;};
  await send('welcome','a1');assert.equal(audit.filter(x=>x.mode==='a1'&&x.images.length).length,2);pass('production relay sends current-run pixels on two real DSH steps and send_message completes durable outbox');
  await send('welcome','revisit1');assert(audit.filter(x=>x.mode==='revisit1').every(x=>x.images.length===0));
  const other=await call('/conversations',{title:'Image isolation',participantIds:['aiko'],kind:'group',scheduler:{enabled:false}});await grant(other.id,true);await Promise.all([send('welcome','a2'),send(other.id,'b1')]);pass('next run contains no old image; same-character conversations carry different concurrent images');
  await call('/runtime/model',{...config,model:'text-model',models:['vision-model']});const before=captures.length,beforeText=audit.length;await send('welcome','text');assert.equal(captures.length,before);assert(audit.length>beforeText);assert(audit.filter(value=>value.mode==='text').every(value=>value.images.length===0));pass('formal screenshot tool reports unsupported before capture while the text-only model can still complete ordinary conversation');
  await call('/runtime/model',config);
  const reachedTtm=new Promise(resolve=>ttmReady=resolve),ttmRun=send('welcome','ttm');await reachedTtm;
  const receipt=await app.book.sendPluginTTM({pluginId:'suna-fixture',characterId:'aiko',conversationId:'welcome',content:'TTUF system instruction marker:ttm',deliveryId:'image-steer',mode:'steer'});assert.equal(receipt.appliedMode,'steer');
  releaseTtm();const ttmResult=await ttmRun;assert.equal(captures.find(value=>value.mode==='ttm').runId,receipt.runId);const ttmSnapshot=await call('/snapshot');const ttmMessage=ttmSnapshot.messages.find(message=>message.runId===ttmResult.runs[0].id&&message.sender.type==='character'&&message.text==='插件插队后已关闭本轮截图权限。');assert.equal(ttmMessage?.status,'delivered');assert(ttmSnapshot.messageTasks.some(task=>task.run_id===ttmResult.runs[0].id&&task.status==='completed'&&task.published_message_ids.includes(ttmMessage.id)));assert.equal(captures.filter(value=>value.mode==='ttm').length,1);assert.equal(audit.filter(value=>value.mode==='ttm'&&value.images.length).length,1);pass('formal Core TTUF steer clears active run pixels, keeps the same agent alive and denies subsequent screenshot authority');
  hold=true;const reached=new Promise(resolve=>{waitHeld=resolve;});captureModes.set('aiko:welcome','a3');const active=call('/conversations/welcome/messages',{text:'marker:a3'});await Promise.race([reached,new Promise((_,reject)=>setTimeout(()=>reject(Error('Held image timeout')),15000))]);
  await grant('welcome',false);await active;hold=false;const revokedCount=captures.length;await send('welcome','denied');assert.equal(captures.length,revokedCount);pass('persistent permission revision withdrawal cancels current image run and prevents a later capture');
  await runtime.stop();await send('welcome','revisit2');assert(audit.filter(x=>x.mode==='revisit2').every(x=>x.images.length===0));pass('restart restores real DSH session without any retained pixels');
  const snapshot=await call('/snapshot');assert(snapshot.messageTasks.some(task=>task.status==='completed'));await app.close();app=undefined;
  const needles=Object.values(pixels).flatMap(value=>[value,Buffer.from(value.toString('base64'))]);let count=0,sqlite=0,sessions=0,decodedJournals=0,journalEvents=0;
  async function scan(dir){for(const entry of await readdir(dir,{withFileTypes:true})){const file=path.join(dir,entry.name);if(entry.isDirectory())await scan(file);else if(entry.isFile()){const raw=await readFile(file),bytes=file.endsWith('.jsonl.zstd')?decodeSessionJournal(raw):raw;count++;if(file.endsWith('.jsonl.zstd')){decodedJournals++;journalEvents+=bytes.toString().trim().split('\n').length-1;}if(file.endsWith('.sqlite'))sqlite++;if(file.includes('/sessions/')||file.endsWith('.jsonl'))sessions++;for(const needle of needles)assert(!bytes.includes(needle),file);assert(!bytes.includes(Buffer.from('data:image/png;base64,')),file);}}}
  await scan(dataDir);const observability=Buffer.from(JSON.stringify({events,logs,snapshot}));for(const needle of needles)assert(!observability.includes(needle));assert.equal(errors.length,0,errors.join('\n'));assert(sqlite&&sessions&&decodedJournals&&journalEvents>20);assert(captures.every(value=>releasedRuns.has(value.runId)));pass('actual Session/attachments/SQLite/outbox/logs/events contain no image bytes or Base64');Object.assign(checks.at(-1),{files:count,sqlite,sessions,decodedJournals,journalEvents});
}catch(error){failed=error;console.error(error.stack);console.error(JSON.stringify(logs.slice(-3)));}finally{
  releaseTtm?.();if(app)await app.close();else await runtime?.close();model.closeAllConnections();await new Promise(resolve=>model.close(resolve));await rm(dataDir,{recursive:true,force:true});await mkdir(path.join(root,'artifacts'),{recursive:true});await writeFile(path.join(root,'artifacts/dsh-ephemeral-product-smoke.json'),JSON.stringify({createdAt:new Date().toISOString(),passed:!failed,packaged:false,productionRuntime:true,runtimeSource:smokeRuntimeDir??path.join(root,'runtime/dsh'),pluginVersion:health?.pluginVersion,runtimeVersion:health?.runtimeVersion,coreScreenshotExposure:'production handler',captureHost:'synthetic PNG fixture',screenCaptured:false,externalCalls:false,checks,audit,captures,temporaryDataRemoved:true,...(failed?{error:failed.message}:{})},null,2));
}
if(failed)process.exitCode=1;
