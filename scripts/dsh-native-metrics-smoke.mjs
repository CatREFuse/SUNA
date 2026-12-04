// Real Book -> official DSH -> restricted Bash -> host metrics. The language
// model is a deterministic localhost fixture, never a paid or real account.
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdtemp,realpath,readFile,writeFile,mkdir,rm,statfs} from 'node:fs/promises';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createBookService} from '../src/core/book-service.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
let selected=process.argv[2];if(!selected){try{selected=JSON.parse(await readFile(path.join(root,'.suna-dev/runtime/dsh-selected.json'),'utf8')).path;}catch(error){if(error.code!=='ENOENT')throw error;}}
const runtimeDir=path.resolve(selected||path.join(root,'runtime/dsh'));
const reportPath=path.resolve(process.argv[3]||path.join(root,'artifacts/dsh-native-metrics-smoke.json'));
const temporary=await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-native-metrics-'))),runtimeData=path.join(temporary,'runtime'),bookData=path.join(temporary,'book');
const checks=[],cases=new Map(),report={checkedAt:new Date().toISOString(),passed:false,checks,evidence:'Real official DSH, Core permission gate and kernel-confined native Bash with real aggregate host metrics. Only model responses are a localhost fixture. No real provider/account, QQ, production data, credentials, or settings.'};
let runtime,book;
const pass=(name,detail={})=>{checks.push({name,passed:true,...detail});console.log('PASS '+name);};
function objects(value,seen=new Set()){
 if(value===null||value===undefined||seen.has(value))return[];
 if(typeof value==='string'){
  const candidates=[value],start=value.indexOf('{'),end=value.lastIndexOf('}');if(start>=0&&end>=start)candidates.push(value.slice(start,end+1));
  for(const text of candidates){try{return objects(JSON.parse(text),seen);}catch{}}return[];
 }
 if(typeof value!=='object')return[];seen.add(value);return [value,...Object.values(value).flatMap(item=>objects(item,seen))];
}
function extractMetrics(receipt){return objects(receipt).find(value=>value.cpu&&value.memory&&value.disk);}
function validateMetrics(value){
 assert.ok(value,'native Bash receipt must contain metrics JSON');assert.equal(value.schemaVersion,1);assert.equal(new Date(value.capturedAt).toISOString(),value.capturedAt);assert.ok(Math.abs(Date.now()-Date.parse(value.capturedAt))<15000);
 assert.deepEqual(Object.keys(value).sort(),['capturedAt','cpu','disk','machine','memory','schemaVersion']);
 assert.deepEqual(Object.keys(value.machine).sort(),['architecture','machine','modelIdentifier','platform']);assert.equal(JSON.stringify(value).includes(os.hostname()),false,'metrics must not include the hostname');
 assert.equal(value.machine.platform,os.platform());assert.equal(value.machine.architecture,os.arch());assert.equal(value.machine.machine,os.machine());if(value.machine.modelIdentifier!==null)assert.match(value.machine.modelIdentifier,/^[A-Za-z][A-Za-z0-9,._-]{0,79}$/);
 assert.equal(value.cpu.logicalCores,os.cpus().length);assert.ok(Number.isFinite(value.cpu.utilizationPercent)&&value.cpu.utilizationPercent>=0&&value.cpu.utilizationPercent<=100);assert.ok(Number.isFinite(value.cpu.sampleIntervalMs)&&value.cpu.sampleIntervalMs>=50&&value.cpu.sampleIntervalMs<10000,'CPU sample interval must be explicit and measured');
 assert.equal(value.memory.totalBytes,os.totalmem());assert.equal(value.memory.usedIncludesCaches,true);assert.ok(Number.isSafeInteger(value.memory.freeBytes)&&value.memory.freeBytes>=0&&value.memory.freeBytes<=value.memory.totalBytes);assert.equal(value.memory.usedBytes,value.memory.totalBytes-value.memory.freeBytes);
 assert.equal(value.disk.scope,'workspace-volume');for(const key of ['totalBytes','freeBytes','availableBytes','usedBytes'])assert.ok(Number.isSafeInteger(value.disk[key])&&value.disk[key]>=0);assert.ok(value.disk.availableBytes<=value.disk.freeBytes&&value.disk.freeBytes<=value.disk.totalBytes);assert.equal(value.disk.usedBytes,value.disk.totalBytes-value.disk.freeBytes);
}
const fixture=http.createServer(async(req,res)=>{try{
 const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=JSON.parse(Buffer.concat(chunks).toString());
 const marker=JSON.stringify(body.messages).match(/__NATIVE_METRICS_([A-Z_]+)__/g)?.at(-1),item=cases.get(marker),names=body.tools?.map(tool=>tool.function.name)||[];
 res.writeHead(200,{'content-type':'text/event-stream'});const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'metrics-fixture',object:'chat.completion.chunk',created:1,model:'metrics-fixture',choices:[{index:0,delta,finish_reason}]})+'\n\n');
 if(!item||!names.length){frame({role:'assistant',content:'Isolated metrics fixture title'});frame({},'stop');}
 else{
  item.requests++;item.schemas.push(names);const receipts=body.messages.filter(message=>message.role==='tool');
  if(!receipts.length){item.toolStartedAt=performance.now();if(item.name==='elevation')item.deadline=setTimeout(()=>{item.approvalTimeout=true;book.cancelConversation(item.conversationId);},5000);frame({role:'assistant',tool_calls:[{index:0,id:'metrics-'+item.name,type:'function',function:{name:'bash',arguments:JSON.stringify({description:'Read aggregate host metrics',command:'suna_system_metrics',...(item.name==='elevation'?{sandbox_permissions:'danger-full-access',justification:'Fixture verifies unsupported elevation without interactive wait'}:{})})}}]});frame({},'tool_calls');}
  else if(receipts.length===1){clearTimeout(item.deadline);item.receipt=receipts[0];item.toolElapsedMs=performance.now()-item.toolStartedAt;let text;
   if(item.name==='metrics'){item.metrics=extractMetrics(item.receipt);validateMetrics(item.metrics);text=JSON.stringify(item.metrics);}
   else text='fixture-'+item.name+'-completed';
   frame({role:'assistant',tool_calls:[{index:0,id:'send-'+item.name,type:'function',function:{name:'send_message',arguments:JSON.stringify({text})}}]});frame({},'tool_calls');
  }else{frame({role:'assistant',content:'Private fixture completion'});frame({},'stop');}
 }
 res.end('data: [DONE]\n\n');
}catch(error){report.fixtureError=String(error.stack||error);res.write('data: '+JSON.stringify({error:{message:String(error.message)}})+'\n\n');res.end('data: [DONE]\n\n');}});
function newCase(name){const character=book.createCharacter({name:'Metrics fixture '+name}),conversation=book.createConversation({title:name,channel:'desktop',kind:'direct',participantIds:[character.id]});const item={name,marker:'__NATIVE_METRICS_'+name.toUpperCase()+'__',characterId:character.id,conversationId:conversation.id,requests:0,schemas:[]};cases.set(item.marker,item);return item;}
async function run(item){
 const task=book.sendMessage({conversationId:item.conversationId,text:item.marker,requestId:'metrics-'+item.name});let timer;
 try{const result=await Promise.race([task,new Promise((_,reject)=>{timer=setTimeout(()=>{book.cancelConversation(item.conversationId);reject(Error(item.name+' fixture timed out'));},15000);})]);assert.equal(result.runs[0].status,'completed',report.fixtureError||result.runs[0].error);}
 finally{clearTimeout(timer);}
 const visible=book.snapshot().messages.filter(message=>message.conversationId===item.conversationId&&message.sender.type==='character');assert.equal(visible.length,1);return visible[0].text;
}
try{
 report.sourceHashes={};for(const name of ['index.mjs','native-backends.mjs','native-preset.mjs','native-execution.mjs','system-metrics.mjs'])report.sourceHashes[name]=createHash('sha256').update(await readFile(path.join(root,'plugins/suna-dsh',name))).digest('hex');
 await new Promise((resolve,reject)=>{fixture.once('error',reject);fixture.listen(0,'127.0.0.1',resolve);});
 runtime=createDshRuntime({projectRoot:root,dataDir:runtimeData,runtimeDir});await runtime.setModelConfig({provider:'metrics-fixture',model:'metrics-fixture',apiKey:'local-fixture-not-a-real-key',baseURL:`http://127.0.0.1:${fixture.address().port}/v1`});const health=await runtime.start();report.runtimeVersion=health.version;
 const catalog=await runtime.getNativeTools();assert.equal(catalog.status,'connected');const bash=catalog.tools.find(tool=>tool.id==='native:bash');assert.ok(bash?.available,'restricted Bash must be truly available');
 await runtime.setNativeTools({expectedVersion:catalog.version,targetId:catalog.targetId,generation:catalog.generation,catalogRevision:catalog.catalogRevision,changes:[{id:'native:bash',enabled:true}]});
 book=createBookService({dataDir:bookData,runtime});book.setSettings({toneEnabled:false,background:{enabled:false}});
 const metrics=newCase('metrics'),answer=await run(metrics);assert.deepEqual(JSON.parse(answer),metrics.metrics);const disk=await statfs(path.join(bookData,'workspaces',metrics.characterId),{bigint:true});assert.equal(metrics.metrics.disk.totalBytes,Number(disk.blocks*disk.bsize));pass('official DSH Bash helper returns real metrics and sends the same actual result',{metrics:metrics.metrics});
 const elevation=newCase('elevation');assert.equal(await run(elevation),'fixture-elevation-completed');assert.ok(elevation.toolElapsedMs<5000,'unsupported elevation must not wait for human approval');assert.match(JSON.stringify(elevation.receipt),/不支持 sandbox_permissions 权限变更/);assert.match(JSON.stringify(elevation.receipt),/未进入审批/);assert.doesNotMatch(JSON.stringify(elevation.receipt),/未获授权|授权已失效/);assert.equal(extractMetrics(elevation.receipt),undefined);pass('unsupported danger-full-access returns promptly and Client send remains operational',{toolElapsedMs:Math.round(elevation.toolElapsedMs)});
 const denied=newCase('denied');book.setPermission({expectedVersion:book.getPermissions().version,characterId:denied.characterId,tool:'native:bash',scope:'conversation',conversationId:denied.conversationId,field:'local',value:'deny'});assert.equal(await run(denied),'fixture-denied-completed');assert.equal(extractMetrics(denied.receipt),undefined);assert.match(JSON.stringify(denied.receipt),/denied|permission|权限/i);pass('normal native permission denial exposes no host metrics and preserves Client send');
 report.passed=true;
}catch(error){report.error=String(error.stack||error);process.exitCode=1;console.error(report.error);}
finally{for(const item of cases.values())clearTimeout(item.deadline);await book?.close();await runtime?.close();fixture.closeAllConnections();if(fixture.listening)await new Promise(resolve=>fixture.close(resolve));await rm(temporary,{recursive:true,force:true});report.temporaryDataRemoved=true;await mkdir(path.dirname(reportPath),{recursive:true});await writeFile(reportPath,JSON.stringify(report,null,2));}
