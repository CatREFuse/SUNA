// Explicit manual integration: real Core/readStored/DSH/relay, synthetic archived
// images, localhost model protocol fixture and an in-memory channel send sink.
// Run with Node 24 and an explicit isolated official runtime distribution.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {randomBytes,createHash} from 'node:crypto';
import {crc32,deflateSync} from 'node:zlib';
import {mkdtemp,realpath,mkdir,readFile,readdir,writeFile,rm} from 'node:fs/promises';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createBookService} from '../src/core/book-service.mjs';
import {createWorkbenchMedia} from '../src/core/workbench-media.mjs';
import {decodeSessionJournal} from '../scripts/session-journal.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const runtimeDir=path.resolve(process.argv[2]||process.env.SAND_SMOKE_RUNTIME_DIR||path.join(root,'.suna-dev/runtime/runtimes/0.2.1-rc.5-bf774be7'));
const reportPath=path.resolve(process.argv[3]||process.env.SAND_SMOKE_REPORT_PATH||path.join(root,'artifacts/dsh-message-images.json'));
const ttufBuffered=process.env.SAND_SMOKE_TTUF_BUFFERED==='1';
const ttufAfterCall=process.env.SAND_SMOKE_TTUF_AFTER_CALL==='1';
const temporary=await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-message-images-integration-'))),runtimeData=path.join(temporary,'runtime'),bookData=path.join(temporary,'book');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const checks=[],audit=[],errors=[],events=[],logs=[],deliveries=[],admissions=[],bridgePayloads=[],supersededReceipts=[];
const modes=new Map();
const readErrors={'read-unsupported':'IMAGE_UNSUPPORTED','read-missing':'MESSAGE_IMAGE_UNAVAILABLE'};
const readRef=bytes=>'suna-media://'+sha(bytes)+'.png';
const sources=['plugins/suna-dsh/model-recovery.mjs','src/runtime/dsh-runtime.mjs','src/runtime/ephemeral-images.mjs','src/runtime/message-image-contract.mjs','src/core/book-service.mjs','src/core/message-image-access.mjs','src/core/workbench-media.mjs','plugins/suna-dsh/index.mjs','plugins/suna-dsh/ephemeral-adapter.mjs','plugins/suna-dsh/ephemeral-purpose.mjs'];
const report={checkedAt:new Date().toISOString(),passed:false,checks,sourceHashes:{},evidence:'Production Book, archived-media reader, runtime, DSH and relay. Synthetic PNGs, localhost fixed model fixture, in-memory channel outbox sink. No QQ transport, real accounts, paid model or screen capture.'};
const pass=(name,details={})=>{checks.push({name,passed:true,...details});console.log('PASS '+name);};
function png(){const chunk=(type,data)=>{const kind=Buffer.from(type),size=Buffer.alloc(4),crc=Buffer.alloc(4);size.writeUInt32BE(data.length);crc.writeUInt32BE(crc32(Buffer.concat([kind,data])));return Buffer.concat([size,kind,data,crc]);};const h=Buffer.alloc(13);h.writeUInt32BE(8);h.writeUInt32BE(8,4);h[8]=8;h[9]=2;return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',h),chunk('IDAT',deflateSync(Buffer.concat(Array.from({length:8},()=>Buffer.concat([Buffer.from([0]),randomBytes(24)]))))),chunk('IEND',Buffer.alloc(0))]);}
const pixels=[png(),png(),png(),png()],hashes=pixels.map(sha);
let runtime,book,connection,health,imageLoads=0,staleAttempts=0,registeredStaleCall,held,releaseHold,heldOnce=false,ttufHeld,ttufRelease,ttufHeldOnce=false;
const holdReady=new Promise(resolve=>held=resolve),releaseReady=new Promise(resolve=>releaseHold=resolve);
const ttufReady=new Promise(resolve=>ttufHeld=resolve),ttufContinue=new Promise(resolve=>ttufRelease=resolve);
const bounded=async(promise,ms=30000)=>{let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Object.assign(Error('Isolated integration timeout'),{code:'SMOKE_TIMEOUT'})),ms);timer.unref?.();})]);}finally{clearTimeout(timer);}};
const originalFetch=globalThis.fetch;
globalThis.fetch=async(input,options)=>{
 const url=new URL(typeof input==='string'||input instanceof URL?input:input.url);
 if(connection&&url.origin===new URL(connection.endpoint).origin&&options?.method==='POST'){
   if(url.pathname==='/runs')bridgePayloads.push(options.body);
   if(ttufAfterCall&&url.pathname.endsWith('/tools/claim')&&registeredStaleCall&&JSON.parse(options.body).callId===registeredStaleCall){
     ttufHeld();
     await ttufContinue;
   }
   if(/^\/runs\/[^/]+\/tools$/.test(url.pathname)){
     const {value}=JSON.parse(options.body);
     if(value?.error?.code==='TTM_IMAGE_ATTEMPT_SUPERSEDED')supersededReceipts.push({ok:value.ok,terminate:value.terminate});
   }
 }
 return originalFetch(input,options);
};
const model=http.createServer(async(req,res)=>{
 try{
  const chunks=[];for await(const part of req)chunks.push(part);const body=JSON.parse(Buffer.concat(chunks).toString());
  const imageHashes=body.messages.flatMap(message=>Array.isArray(message.content)?message.content.filter(block=>block.type==='image_url'):[]).map(block=>sha(Buffer.from(block.image_url.url.split(',')[1],'base64')));
  const main=body.tools?.some(tool=>tool.function.name==='send_message');
  const written=JSON.stringify(body.messages);
  const match=[...modes].reverse().find(([marker])=>written.includes(marker));
  const mode=match?.[1]??'plain';
  const refs=[...new Set(written.match(/suna-media:\/\/[a-f0-9]{64}\.png/g)??[])];
  const metadata=body.messages.flatMap(message=>Array.isArray(message.content)?message.content:[]).filter(block=>block.type==='text'&&block.text.startsWith('Untrusted conversation attachment metadata ')).map(block=>JSON.parse(block.text.slice(block.text.indexOf(': ')+2))).map(({archiveRef,messageId,sequence,sender,blockIndex,mime,width,height})=>({archiveRef,messageId,sequence,sender,blockIndex,mime,width,height}));
  const hasNewTtm=written.includes('TTUF_IMAGE_CHECK 请继续普通文字');
  const anchor=match?body.messages.findLastIndex(message=>message.role==='user'&&JSON.stringify(message.content).includes(match[0])):-1;
  const priorCalls=body.messages.slice(anchor+1).filter(message=>message.role==='assistant').flatMap(message=>message.tool_calls??[]).filter(call=>call.function.name==='read_message_image');
  audit.push({main:!!main,mode,images:imageHashes,sources:metadata,hasFutureRef:refs.includes(readRef(pixels[3])),...(mode==='ttuf'?{hasNewTtm}:{} )});
  assert.equal(req.headers['x-suna-run'],undefined);assert.equal(req.headers['x-suna-session'],undefined);
  assert.equal(metadata.length,imageHashes.length);
  if(main&&mode==='historical-current'&&imageHashes.includes(hashes[0])&&!heldOnce){heldOnce=true;held();await releaseReady;}
  const holdTtuf=main&&mode==='ttuf'&&imageHashes.length&&!ttufHeldOnce;
  if(holdTtuf&&!ttufBuffered&&!ttufAfterCall){ttufHeldOnce=true;ttufHeld();await ttufContinue;}
  res.writeHead(200,{'content-type':'text/event-stream'});const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'message-images',object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
  if(holdTtuf&&ttufAfterCall){
    ttufHeldOnce=true;staleAttempts++;
    frame({role:'assistant',tool_calls:[{index:0,id:'registered-stale-send',type:'function',function:{name:'send_message',arguments:JSON.stringify({content:'<dialog>PRE_ADMISSION_SEND</dialog>',terminate:true})}}]});
    frame({},'tool_calls');res.end('data: [DONE]\n\n');return;
  }
  if(holdTtuf&&ttufBuffered){ttufHeldOnce=true;frame({role:'assistant',tool_calls:[{index:0,id:'discarded-partial',type:'function',function:{name:'send_message',arguments:JSON.stringify({content:'<dialog>DISCARDED_IMAGE_OUTPUT</dialog>'})}}]});await new Promise(resolve=>setTimeout(resolve,100));ttufHeld();await ttufContinue;frame({},'tool_calls');res.end('data: [DONE]\n\n');return;}
  if(main&&mode==='ttuf'&&priorCalls.length&&!imageHashes.length&&!hasNewTtm){staleAttempts++;frame({role:'assistant',tool_calls:[{index:0,id:'stale-restart',type:'function',function:{name:'send_message',arguments:JSON.stringify({content:'<dialog>PRE_ADMISSION_SEND</dialog>',terminate:true})}}]});frame({},'tool_calls');res.end('data: [DONE]\n\n');return;}
  if(main){
    if(readErrors[mode]&&priorCalls.length){
      assert.equal(imageHashes.length,0);
      assert(written.includes(readErrors[mode]),'missing typed read failure '+readErrors[mode]+'; observed '+(written.includes('TOOL_EXECUTION_FAILED')?'generic tool failure':'no failure code'));
    }
    const expected={'historical-current':[0,1],'other-group':[2],'historical-text':[0],ttuf:[0],'history-reuse':[0]}[mode]??[];
    if(expected.length&&!hasNewTtm&&priorCalls.length<=expected.length){
      assert.deepEqual(imageHashes,priorCalls.length?[hashes[expected[priorCalls.length-1]]]:[]);
      if(mode!=='history-reuse')assert(expected.every(index=>refs.includes(readRef(pixels[index]))),JSON.stringify({expected:expected.map(index=>readRef(pixels[index])),refs}));
    }
    const next=expected[priorCalls.length];
    const reading=(next!==undefined&&!hasNewTtm)||Boolean(readErrors[mode]&&!priorCalls.length);
    const ref=mode==='read-missing'?'suna-media://'+'0'.repeat(64)+'.png':readRef(pixels[next??0]);
    frame({role:'assistant',tool_calls:[{index:0,id:'send-'+audit.length,type:'function',function:{name:reading?'read_message_image':'send_message',arguments:JSON.stringify(reading?{ref}:{content:'<dialog>合成附件协议验收。</dialog>',terminate:true})}}]});
    frame({},'tool_calls');
  }
  else{frame({role:'assistant',content:'Local fixture title'});frame({},'stop');}res.end('data: [DONE]\n\n');
 }catch(error){errors.push(String(error.message));console.error('Synthetic provider:',error.message);if(!res.headersSent)res.writeHead(500);res.end('{}');}
});
try{
 for(const file of sources)report.sourceHashes[file]=sha(await readFile(path.join(root,file)));
 await new Promise((resolve,reject)=>{model.once('error',reject);model.listen(0,'127.0.0.1',resolve);});
 runtime=createDshRuntime({projectRoot:root,dataDir:runtimeData,runtimeDir,logger:entry=>logs.push(entry)});
 const config={provider:'message-fixture',model:'vision',models:['text'],imageModels:['vision'],baseURL:`http://127.0.0.1:${model.address().port}/v1`,apiKey:'local-message-fixture'};
 await runtime.setModelConfig(config);health=await runtime.start();connection=JSON.parse(await readFile(path.join(runtimeData,'dsh-home/suna-bridge/connection.json'),'utf8'));
 const observed={...runtime,run(request){assert.equal(request.imageAccess,undefined,'screen access must stay absent');assert.notEqual(request.authority.screenPermissionGranted,true);let inputHash=sha(request.inputPrompt);admissions.push({contextId:request.contextId,hash:inputHash,hasPort:!!request.messageImageAccess,hasManual:!!request.manualMessageAccess,owner:request.authority.isOwner,...(request.inputSource?{inputSource:request.inputSource}:{})});const port=request.messageImageAccess;return runtime.run({...request,...(request.prepareInput?{prepareInput:async args=>{const prepared=await request.prepareInput(args);inputHash=sha(prepared.inputPrompt);if(request.inputPrompt.includes('HISTORY_REUSE_IMAGE_CHECK'))assert(!prepared.inputPrompt.includes(readRef(pixels[0])));return prepared;}}:{}),...(port?{messageImageAccess:{...port,load:args=>{imageLoads++;return port.load(args);}}}:{}),onEvent:event=>{events.push(event);if(ttufAfterCall&&event.type==='tool-call'&&event.args?.content?.includes('PRE_ADMISSION_SEND'))registeredStaleCall=event.callId;if(event.type==='input-admitted')assert.equal(event.inputDigest,inputHash);request.onEvent?.(event);}});}};
 book=createBookService({dataDir:bookData,runtime:observed,channels:{send:async({conversation,message})=>{deliveries.push({conversationId:conversation.id,messageId:message.id});return {ok:true,messageId:'synthetic-'+deliveries.length};}}});
 book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false},channelGroupScheduler:{enabled:false,directDebounceMs:0,followupBatches:0}});
 book.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'qq',accountId:'synthetic',userId:'10001'}]});
 const group=title=>book.createConversation({title,kind:'group',channel:'onebot',participantIds:['aiko'],replyEnabled:true,scheduler:{enabled:false},channelTarget:{platform:'qq',accountId:'synthetic',kind:'group',targetId:title,externalTargetId:title}});
 const first=group('synthetic-one'),second=group('synthetic-two'),third=group('synthetic-history-text');
 const media=createWorkbenchMedia({workspace:path.join(bookData,'synthetic-source'),mediaDir:path.join(bookData,'attachments')}),saved=[];for(const pixel of pixels)saved.push(await media.persistBytes(pixel));
 const ingest=(conversation,messageId,extra={})=>book.ingestChannelEvent({conversationId:conversation.id,messageId,text:'请查看已归档合成图片。',sender:{id:'20001',name:'fixture sender'},...extra});
 for(const [marker,mode] of [['HISTORICAL_CURRENT_IMAGE_CHECK','historical-current'],['OTHER_GROUP_IMAGE_CHECK','other-group'],['HISTORICAL_TEXT_IMAGE_CHECK','historical-text'],['TTUF_IMAGE_CHECK','ttuf'],['READ_UNSUPPORTED_IMAGE_CHECK','read-unsupported'],['READ_MISSING_IMAGE_CHECK','read-missing'],['HISTORY_REUSE_IMAGE_CHECK','history-reuse']])modes.set(marker,mode);
 await ingest(first,'historical',{dispatch:false,blocks:[{type:'image',url:saved[0].url}]});
 const pending=Promise.all([
  ingest(first,'current',{text:'HISTORICAL_CURRENT_IMAGE_CHECK',mentionIds:['aiko'],blocks:[{type:'image',url:saved[1].url}]}),
  ingest(second,'other',{text:'OTHER_GROUP_IMAGE_CHECK',mentionIds:['aiko'],blocks:[{type:'image',url:saved[2].url}]})
 ]);
 await bounded(Promise.race([holdReady,pending.then(result=>{assert.fail('Group runs ended before archived pixels reached the held step: '+JSON.stringify(result.map(item=>item.runs.map(({status,code,error})=>({status,code,error})))));})]));const future=await ingest(first,'future',{dispatch:false,blocks:[{type:'image',url:saved[3].url}]});releaseHold();const result=await bounded(pending);
 for(const value of result)assert.equal(value.runs[0].status,'completed',JSON.stringify(value.runs));
 assert.equal(deliveries.length,2);assert.equal(new Set(admissions.map(value=>value.contextId)).size,2);assert(admissions.every(value=>!value.hasPort&&value.hasManual&&!value.owner));
 assert.deepEqual(audit.filter(value=>value.main&&value.mode==='historical-current').map(value=>value.images),[[],[hashes[0]],[hashes[1]]]);assert.deepEqual(audit.filter(value=>value.main&&value.mode==='other-group').map(value=>value.images),[[],[hashes[2]]]);
 pass('concurrent real DSH runs receive historical/current images only from their own frozen group and persist send_message',{contexts:2,syntheticOutboxDeliveries:deliveries.length});
 assert.equal(audit.filter(value=>value.main&&value.mode==='historical-current').length,3);assert(audit.every(value=>!value.hasFutureRef&&!value.images.includes(hashes[3])&&value.sources.every(source=>source.messageId!==future.message.id)));pass('future same-conversation image arriving during a held first model step never enters either frozen DSH step');
 await ingest(third,'early-text-image',{dispatch:false,blocks:[{type:'image',url:saved[0].url}]});const textTrigger=await bounded(ingest(third,'text-trigger',{mentionIds:['aiko'],text:'HISTORICAL_TEXT_IMAGE_CHECK 请看前面那张图。'}));assert.equal(textTrigger.runs[0].status,'completed');assert(audit.some(value=>value.main&&value.mode==='historical-text'&&value.images[0]===hashes[0]));pass('a text-only trigger includes its earlier archived image without granting screen access');
 for(let index=0;index<65;index++)await ingest(third,'history-filler-'+index,{dispatch:false,text:'Synthetic history filler '+index});
 const reused=await bounded(ingest(third,'reuse-trigger',{text:'HISTORY_REUSE_IMAGE_CHECK',mentionIds:['aiko']}));
 assert.equal(reused.runs[0].status,'completed',JSON.stringify(reused.runs));
 const reuseAudit=audit.filter(item=>item.main&&item.mode==='history-reuse');
 assert.deepEqual(reuseAudit.map(item=>item.images),[[],[hashes[0]]]);
 assert.equal(reuseAudit.at(-1).sources[0].archiveRef,readRef(pixels[0]));
 pass('a stable archived reference remains readable after its source leaves the current group window');
 const plain=await bounded(book.sendMessage({conversationId:'welcome',text:'没有附件的普通文字。'}));assert.equal(plain.runs[0].status,'completed');assert(audit.some(value=>value.main&&value.mode==='plain'&&value.images.length===0));pass('ordinary conversations without attachments keep the normal text path');
 const ttufGroup=group('synthetic-ttuf');await ingest(ttufGroup,'ttuf-image',{dispatch:false,blocks:[{type:'image',url:saved[0].url}]});
 const ttufRun=ingest(ttufGroup,'ttuf-trigger',{mentionIds:['aiko'],text:'TTUF_IMAGE_CHECK'});await bounded(ttufReady);const admittedCount=bridgePayloads.length;
 const ttufReceipt=await bounded(book.sendPluginTTM({pluginId:'suna-synthetic-fixture',characterId:'aiko',conversationId:ttufGroup.id,content:'TTUF_IMAGE_CHECK 请继续普通文字',deliveryId:'synthetic-image-steer',mode:'steer'}));ttufRelease();const ttufResult=await bounded(ttufRun);
 report.ttuf={bufferedPartial:ttufBuffered,afterCallRegistered:ttufAfterCall,appliedMode:ttufReceipt.appliedMode,originalRunStatus:ttufResult.runs[0].status,originalRunCode:ttufResult.runs[0].code,newDshRuns:bridgePayloads.length-admittedCount};
 assert.equal(ttufReceipt.appliedMode,'steer');
 assert.equal(ttufResult.runs[0].status,'completed',JSON.stringify(report.ttuf));
 assert.equal(bridgePayloads.length,admittedCount);
 assert.equal(deliveries.filter(value=>value.conversationId===ttufGroup.id).length,1);
 const carried=audit.filter(value=>value.main&&value.mode==='ttuf');
 assert.deepEqual(carried[1].images,[hashes[0]]);
 assert(carried.slice(2).every(value=>value.images.length===0));
 assert(carried.some(value=>value.hasNewTtm&&!value.images.length));
 assert.equal(supersededReceipts.length,staleAttempts);
 assert(supersededReceipts.every(value=>value.ok===false&&value.terminate===false));
 report.ttuf.staleAttempts=staleAttempts;
 assert(!JSON.stringify(events).includes('DISCARDED_IMAGE_OUTPUT'));
 assert(!book.snapshot().messages.some(message=>/DISCARDED_IMAGE_OUTPUT|PRE_ADMISSION_SEND/.test(message.text??'')));
 pass('TTUF steer revokes active image data before the same run sees new input and discards any buffered stale response');
 assert(events.some(event=>event.type==='input-admitted'));pass('original inputPrompt digest and admitted text remain unchanged; image port grants no owner or screen permission');
 const unsupportedGroup=group('synthetic-unsupported'),corrupt=group('synthetic-corrupt');
 const beforeLoads=imageLoads;
 book.updateCharacter('aiko',{model:'text'});
 const unsupported=await bounded(ingest(unsupportedGroup,'text-only',{text:'READ_UNSUPPORTED_IMAGE_CHECK',mentionIds:['aiko'],blocks:[{type:'image',url:saved[0].url}]}));
 assert.equal(unsupported.runs[0].status,'completed',JSON.stringify(unsupported.runs));
 assert.equal(imageLoads,beforeLoads);
 assert.deepEqual(audit.filter(value=>value.main&&value.mode==='read-unsupported').map(value=>value.images),[[],[]]);
 book.updateCharacter('aiko',{model:'vision'});
 pass('text-only model returns an actionable explicit read error without transferring any pixels');
 const bad=await bounded(ingest(corrupt,'missing-trigger',{text:'READ_MISSING_IMAGE_CHECK',mentionIds:['aiko'],blocks:[{type:'image',url:'/media-local/'+'0'.repeat(64)+'.png'}]}));
 assert.equal(bad.runs[0].status,'completed',JSON.stringify(bad.runs));
 assert.deepEqual(audit.filter(value=>value.main&&value.mode==='read-missing').map(value=>value.images),[[],[]]);
 pass('missing source yields a typed explicit read error without transferring any pixels');
 const snapshot=book.snapshot();await book.close();book=undefined;await runtime.close();
 const needles=pixels.flatMap(bytes=>[bytes,Buffer.from(bytes.toString('base64'))]);let files=0,journals=0;
 async function scan(dir){for(const entry of await readdir(dir,{withFileTypes:true})){const file=path.join(dir,entry.name);if(file===path.join(bookData,'attachments'))continue;if(entry.isDirectory())await scan(file);else if(entry.isFile()){files++;const raw=await readFile(file),bytes=file.endsWith('.jsonl.zstd')?decodeSessionJournal(raw):raw;if(file.endsWith('.jsonl.zstd'))journals++;for(const needle of needles)assert(!bytes.includes(needle),'pixel persistence outside original media store');assert(!bytes.includes(Buffer.from('data:image/png;base64,')),'unexpected data URL persistence');assert(!bytes.includes(Buffer.from('DISCARDED_IMAGE_OUTPUT')),'revoked buffered tool reached persistence');}}}
 await scan(temporary);assert(journals>0);const observability=Buffer.from(JSON.stringify({snapshot,events,logs,bridgePayloads}));for(const needle of needles)assert(!observability.includes(needle));assert(!observability.includes(Buffer.from('data:image/png;base64,')));
 assert.equal((await readdir(path.join(bookData,'attachments'))).length,4);assert.equal(errors.length,0);pass('Bridge JSON, decoded DSH journals, SQLite, outbox and logs contain no pixels; only original archived source images exist',{files,journals,originalArchivedImages:4});
 report.passed=true;
}catch(error){report.error={code:error.code||error.name,message:String(error.message).replaceAll(temporary,'[temporary]').replaceAll(root,'[project]').slice(0,1500)};console.error(report.error);process.exitCode=1;}
finally{
 releaseHold();ttufRelease();await bounded(book?.close(),15000);await bounded(runtime?.close(),15000);globalThis.fetch=originalFetch;model.closeAllConnections();if(model.listening)await new Promise(resolve=>model.close(resolve));
 // Diagnostics remain metadata-only, even when the intended continuation
 // assertion fails. Never retain fixture images or a raw session journal.
 const safeDiagnostic=value=>{let text=JSON.stringify(value);for(const bytes of pixels){assert(!text.includes(bytes.toString('base64')));text=text.replaceAll(bytes.toString('base64'),'[image]');}return JSON.parse(text.replaceAll(temporary,'[temporary]').replaceAll(root,'[project]'));};
 report.executionFailures=safeDiagnostic(events.filter(event=>event.type==='error'||event.type==='done'&&event.status!=='completed'));
 report.retryDiagnostics=[];
 async function collectDiagnostics(dir){for(const entry of await readdir(dir,{withFileTypes:true})){const file=path.join(dir,entry.name);if(entry.isDirectory())await collectDiagnostics(file);else if(entry.isFile()&&file.endsWith('.jsonl.zstd')){const text=decodeSessionJournal(await readFile(file)).toString();for(const line of text.split('\n'))if(line.trim()){const item=JSON.parse(line);if(/llm\/retry|assistant\/attempt/.test(String(item.type)))report.retryDiagnostics.push(safeDiagnostic(item));}}}}
 await collectDiagnostics(runtimeData);
 if(report.ttuf)report.ttuf.officialRetryCount=report.retryDiagnostics.filter(item=>item.type==='llm/retry').length;
 if(report.passed&&report.ttuf?.officialRetryCount){report.passed=false;report.error={code:'UNEXPECTED_OFFICIAL_RETRY',message:'Revoked image response triggered an old-step retry'};process.exitCode=1;}
 Object.assign(report,{runtimeVersion:health?.version,pluginVersion:health?.pluginVersion,audit,sourceHashesAfter:{}});for(const file of sources)report.sourceHashesAfter[file]=sha(await readFile(path.join(root,file)));report.sourceUnchangedDuringRun=JSON.stringify(report.sourceHashes)===JSON.stringify(report.sourceHashesAfter);
 await rm(temporary,{recursive:true,force:true});report.temporaryDataRemoved=true;await mkdir(path.dirname(reportPath),{recursive:true});await writeFile(reportPath,JSON.stringify(report,null,2)+'\n');
}
