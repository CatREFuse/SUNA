// Manual integration: real Book handlers, SQLite/outbox, official DSH and Bridge.
// Only the model is a deterministic localhost protocol fixture; this does not
// demonstrate any real LLM's autonomous choice of progress or final replies.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,realpath,readFile,mkdir,writeFile,rm} from 'node:fs/promises';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createBookService} from '../src/core/book-service.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const runtimeDir=path.resolve(process.argv[2]||process.env.SAND_SMOKE_RUNTIME_DIR||path.join(root,'runtime/dsh'));
const reportPath=path.resolve(process.argv[3]||process.env.SAND_SMOKE_REPORT_PATH||path.join(root,'artifacts/dsh-send-termination.json'));
const temporary=await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-send-termination-integration-')));
const runtimeData=path.join(temporary,'runtime'),bookData=path.join(temporary,'book');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const sourceFiles=['src/runtime/dsh-runtime.mjs','src/runtime/ephemeral-images.mjs','src/core/book-service.mjs','src/core/tool-termination-contract.mjs','plugins/suna-dsh/index.mjs'];
const report={checkedAt:new Date().toISOString(),passed:false,checks:[],sourceHashes:{},evidence:'Production Book, SQLite/outbox, runtime, official DSH Agent and Bridge. Only the model uses a fixed localhost protocol fixture. No real LLM, account, channel transport, screenshot or external transmission.'};
const pass=(name,details={})=>{report.checks.push({name,passed:true,...details});console.log('PASS '+name);};
const bounded=async(promise,ms=30000)=>{let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Object.assign(Error('Isolated termination integration timeout'),{code:'SMOKE_TIMEOUT'})),ms);timer.unref?.();})]);}finally{clearTimeout(timer);}};
const progress='合成验收：正在处理。',final='合成验收：记忆已保存，处理完成。',memory='Synthetic termination integration persisted memory';
let runtime,book,health,mainRequests=0,auxiliaryRequests=0,runtimeRuns=0,releaseSecond,enteredSecond;
const secondReady=new Promise(resolve=>enteredSecond=resolve),secondContinue=new Promise(resolve=>releaseSecond=resolve);
const events=[],wireReceipts=[],errors=[];
const toolContent=content=>typeof content==='string'?content:Array.isArray(content)?content.map(item=>item.text||'').join(''):JSON.stringify(content);
const model=http.createServer(async(req,res)=>{
 try{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=JSON.parse(Buffer.concat(chunks).toString());
  const main=body.tools?.some(tool=>tool.function.name==='send_message');
  let call;
  if(main){
   const step=++mainRequests;assert(step<=3,'final terminal receipt must not request another model step');
   const schema=body.tools.find(tool=>tool.function.name==='send_message').function;
   assert.equal(schema.parameters.properties.terminate.type,'boolean');assert.match(schema.description,/terminate:false/);assert.match(schema.description,/terminate:true/);
   const receipts=body.messages.filter(message=>message.role==='tool');
   wireReceipts.push({step,receiptCount:receipts.length});
   if(step===1)call=['send_message',{content:`<dialog>${progress}</dialog>`,terminate:false}];
   if(step===2){
    assert(receipts.some(message=>/"terminate"\s*:\s*false/.test(toolContent(message.content))),'next step must receive the actual nonterminal send receipt');
    enteredSecond();await secondContinue;
    call=['add_work_memory',{content:memory,impression_score:7}];
   }
   if(step===3){
    assert(receipts.some(message=>toolContent(message.content).includes(memory)),'final step must receive the real memory tool result');
    call=['send_message',{content:`<dialog>${final}</dialog>`,terminate:true}];
   }
  }else auxiliaryRequests++;
  res.writeHead(200,{'content-type':'text/event-stream'});
  const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'termination-'+mainRequests,object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
  if(call){frame({role:'assistant',tool_calls:[{index:0,id:'termination-call-'+mainRequests,type:'function',function:{name:call[0],arguments:JSON.stringify(call[1])}}]});frame({},'tool_calls');}
  else{frame({role:'assistant',content:'Synthetic termination title'});frame({},'stop');}
  res.end('data: [DONE]\n\n');
 }catch(error){errors.push(String(error.message));if(!res.headersSent)res.writeHead(500,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'Synthetic fixture assertion failed'}}));}
});

try{
 for(const file of sourceFiles)report.sourceHashes[file]=hash(await readFile(path.join(root,file)));
 await new Promise((resolve,reject)=>{model.once('error',reject);model.listen(0,'127.0.0.1',resolve);});
 runtime=createDshRuntime({projectRoot:root,dataDir:runtimeData,runtimeDir});
 await runtime.setModelConfig({provider:'termination-fixture',model:'termination-fixture',baseURL:`http://127.0.0.1:${model.address().port}/v1`,apiKey:'local-termination-fixture'});
 health=await runtime.start();
 const observed={...runtime,run(request){
  runtimeRuns++;assert.equal(request.imageAccess,undefined);assert.equal(request.messageImageAccess,undefined);
  assert.equal(request.toolDefinitions.find(tool=>tool.name==='send_message').terminate,true);
  assert.equal(request.toolDefinitions.find(tool=>tool.name==='add_work_memory').terminate,false);
  return runtime.run({...request,onEvent:event=>{events.push(event);request.onEvent?.(event);}});
 }};
 book=createBookService({dataDir:bookData,runtime:observed});
 book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false}});
 book.publishPrompt({scope:'tool',name:'send_message',metadata:{terminate:true}});
 book.publishPrompt({scope:'tool',name:'add_work_memory',metadata:{terminate:false}});
 let settled=false;const pending=book.sendMessage({conversationId:'welcome',text:'Synthetic termination check: progress, save a memory, final reply.'});
 void pending.then(()=>settled=true,()=>settled=true);
 await bounded(secondReady);
 await bounded((async()=>{while(!book.snapshot().messages.some(message=>message.role==='assistant'&&message.text===progress))await new Promise(resolve=>setTimeout(resolve,20));})());
 assert.equal(settled,false);assert.equal(book.snapshot().activity.length,1);
 assert.equal(book.getCharacterMemories({characterId:'aiko'}).total,0);
 pass('explicit false publishes progress while the same real DSH run remains active under configured default true');
 releaseSecond();const result=await bounded(pending);assert.equal(result.runs[0].status,'completed',JSON.stringify(result.runs));
 assert.equal(runtimeRuns,1);assert.equal(mainRequests,3);assert.equal(errors.length,0,errors.join('; '));
 const receipts=events.filter(event=>event.type==='tool-receipt').map(({name,terminate})=>({name,terminate}));
 assert.deepEqual(receipts,[{name:'send_message',terminate:false},{name:'add_work_memory',terminate:false},{name:'send_message',terminate:true}]);
 pass('official SDK performs progress send, a real memory tool, then final send in exactly three model steps',{runtimeRuns,modelSteps:mainRequests,receipts});
 const snapshot=book.snapshot(),messages=snapshot.messages.filter(message=>message.role==='assistant');assert.deepEqual(messages.map(message=>message.text),[progress,final]);
 assert.equal(snapshot.prompts.find(prompt=>prompt.id==='*:tool:send_message').metadata.terminate,true);
 const memoryView=book.getCharacterMemories({characterId:'aiko'});assert.equal(memoryView.total,1);assert.equal(memoryView.items[0].desc,memory);
 pass('explicit true ends the final step, preserves both visible messages and leaves the configured default unchanged');
 await bounded(book.close(),15000);book=undefined;await bounded(runtime.close(),15000);
 const db=new DatabaseSync(path.join(bookData,'book.sqlite'),{readOnly:true});
 try{
  const tasks=db.prepare("SELECT payload FROM entities WHERE kind='outbox-task'").all().map(row=>JSON.parse(row.payload));assert.equal(tasks.length,2);assert(tasks.every(task=>task.status==='completed'));
  const memories=db.prepare("SELECT payload FROM entities WHERE kind='memory'").all().map(row=>JSON.parse(row.payload));assert.equal(memories.length,1);assert.equal(memories[0].desc,memory);assert.equal(memories[0].impression_score,7);
  pass('both actual outbox deliveries and the intermediate tool write survive SQLite close',{completedOutboxTasks:tasks.length,persistedMemories:memories.length});
 }finally{db.close();}
 report.passed=true;
}catch(error){report.error={code:error.code||error.name,message:String(error.message).replaceAll(temporary,'[temporary]').replaceAll(root,'[project]').slice(0,1500)};process.exitCode=1;console.error(report.error);}
finally{
 releaseSecond();await bounded(book?.close(),15000);await bounded(runtime?.close(),15000);model.closeAllConnections();if(model.listening)await new Promise(resolve=>model.close(resolve));
 Object.assign(report,{runtimeVersion:health?.version,pluginVersion:health?.pluginVersion,mainRequests,auxiliaryRequests,wireReceipts,fixtureErrors:errors,sourceHashesAfter:{}});
 for(const file of sourceFiles)report.sourceHashesAfter[file]=hash(await readFile(path.join(root,file)));
 report.sourceUnchangedDuringRun=JSON.stringify(report.sourceHashes)===JSON.stringify(report.sourceHashesAfter);
 await rm(temporary,{recursive:true,force:true});report.temporaryDataRemoved=true;await mkdir(path.dirname(reportPath),{recursive:true});await writeFile(reportPath,JSON.stringify(report,null,2)+'\n');
}
