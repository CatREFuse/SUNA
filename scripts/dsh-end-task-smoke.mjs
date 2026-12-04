// Official DSH and SUNA plugin; model and OneBot use isolated loopback fixtures.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {mkdtemp,rm} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {createBookService} from '../src/core/book-service.mjs';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';

const projectRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-end-task-dsh-'));
const deliveries=[],calls=[],errors=[],receipts=[];
const heldResponses=new Set();
let runtime,book,oldTask,newTask,endReceipt,oldChildEntered=false,oldChildAborted=false,oldStreamClosed=false;
const fixture=http.createServer(async(req,res)=>{
  try{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const request=JSON.parse(Buffer.concat(chunks).toString());
    const names=request.tools?.map(tool=>tool.function?.name)??[];
    if(!names.length){res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: [DONE]\n\n');return;}
    let name,args;
    if(names.includes('submit_task_result')){
      assert(!names.includes('end_task'));
      const text=JSON.stringify(request.messages);
      if(text.includes('END_TASK_OLD_JOB')){
        oldChildEntered=true;
        heldResponses.add(res);
        res.once('close',()=>{oldStreamClosed=true;heldResponses.delete(res);});
        return;
      }
      assert(text.includes('END_TASK_NEW_JOB'));
      name='submit_task_result';args={text:'Replacement result'};
    }else if(names.length===1&&names[0]==='send_message'){
      name='send_message';args={content:'Replacement delivered',terminate:true};
    }else if(!oldTask){
      assert(names.includes('start_task'));
      name='start_task';args={prompt:'END_TASK_OLD_JOB',callback_msg:'Deliver the old result'};
    }else if(!endReceipt){
      assert(names.includes('end_task'));
      const definition=request.tools.find(tool=>tool.function?.name==='end_task');
      assert.equal(definition.function.parameters.properties.revision.type,'integer');
      name='end_task';args={uid:oldTask.uid,revision:oldTask.revision};
    }else{
      assert(names.includes('start_task'));
      assert.equal(endReceipt.status,'cancelled');
      name='start_task';args={prompt:'END_TASK_NEW_JOB',callback_msg:'Deliver the replacement result'};
    }
    calls.push(name);
    const id='end-task-fixture-'+calls.length;
    res.writeHead(200,{'content-type':'text/event-stream'});
    const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({
      id,object:'chat.completion.chunk',created:1,model:'end-task-fixture',
      choices:[{index:0,delta,finish_reason}],
    })+'\n\n');
    frame({role:'assistant',tool_calls:[{index:0,id:'call-'+calls.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
    frame({},'tool_calls');res.end('data: [DONE]\n\n');
  }catch(error){errors.push(error.message);if(!res.headersSent)res.writeHead(500);res.end('{}');}
});
async function wait(check){
  for(let i=0;i<1000;i++){if(check())return;await sleep(25);}
  throw Error('End-task fixture did not settle '+JSON.stringify({calls,errors,oldChildEntered,oldChildAborted,oldStreamClosed}));
}
try{
  await new Promise((resolve,reject)=>{fixture.once('error',reject);fixture.listen(0,'127.0.0.1',resolve);});
  runtime=createDshRuntime({projectRoot,dataDir,...(process.argv[2]?{runtimeDir:path.resolve(process.argv[2])}:{})});
  await runtime.setModelConfig({provider:'end-task-fixture-provider',model:'end-task-fixture',baseURL:'http://127.0.0.1:'+fixture.address().port+'/v1',apiKey:'isolated-fixture'});
  const health=await runtime.start();
  assert(health.capabilities.includes('delegated-task-v1'));
  const instrumented={...runtime,run:input=>{
    if(input.delegatedTask&&JSON.parse(input.inputPrompt).prompt==='END_TASK_OLD_JOB'){
      input.signal.addEventListener('abort',()=>{oldChildAborted=true;},{once:true});
    }
    const tools={...input.tools};
    for(const name of ['start_task','end_task']){
      if(!tools[name])continue;
      const original=tools[name];
      tools[name]=async(...args)=>{
        const output=await original(...args);
        if(name==='start_task'){if(!oldTask)oldTask=output;else newTask=output;}
        else endReceipt=output;
        return output;
      };
    }
    return runtime.run({...input,tools,onEvent:event=>{
      if(event.type==='tool-receipt')receipts.push({type:event.type,name:event.name});
      input.onEvent?.(event);
    }});
  }};
  book=createBookService({dataDir:path.join(dataDir,'book'),runtime:instrumented,
    channels:{permissionStatus:()=>({ready:true,accountId:'end-task-fixture'}),canReply:()=>true,
      replyLease:({conversation,character})=>({...conversation.channelTarget,characterId:character.id,conversationId:conversation.id,generation:1,selfId:'80001'}),
      send:async request=>{deliveries.push(request);return {ok:true,messageId:'delivered-'+deliveries.length,accountId:'end-task-fixture'};}},
  });
  book.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false},
    channelGroupScheduler:{enabled:false,directDebounceMs:0,followupBatches:0}});
  const conv=book.createConversation({kind:'group',channel:'onebot',participantIds:['aiko'],replyEnabled:true,
    channelTarget:{platform:'qq',accountId:'end-task-fixture',kind:'group',targetId:'fixture-group',externalTargetId:'89001'}});
  await book.start();
  const ingest=(id,text)=>book.ingestChannelEvent({conversationId:conv.id,messageId:id,text,sender:{id:'10001',name:'Requester'},mentionIds:['aiko'],admissionAccountId:'end-task-fixture'});
  const first=await ingest('101','Start an old background task');
  assert.equal(first.runs[0].status,'completed');
  await wait(()=>oldChildEntered);
  const amendment=await ingest('102','Replace the obsolete task with the new requirement');
  assert.equal(amendment.runs[0].status,'completed');
  assert.equal(endReceipt.status,'cancelled');
  assert.equal(endReceipt.terminate,false);
  assert.notEqual(oldTask.uid,newTask.uid);
  await wait(()=>oldChildAborted&&oldStreamClosed&&deliveries.length===1);
  assert.equal(deliveries[0].message.source.taskId,newTask.uid);
  assert.equal(deliveries[0].message.replyToMessageId,amendment.message.id);
  assert.match(deliveries[0].message.text,/Replacement/);
  assert(receipts.some(e=>e.name==='end_task'));
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,runtime:health.version,bridge:health.pluginVersion,
    oldChildAborted,oldStreamClosed,endTaskReceipt:true,newTaskDelivered:true,quoteMatchesNewRequest:true,
    providerTools:calls,toolReceiptNames:receipts.map(e=>e.name),realQQ:false,externalModelCalls:0}));
}finally{
  for(const res of heldResponses)res.destroy();
  await book?.close();
  await runtime?.close();
  fixture.closeAllConnections();
  if(fixture.listening)await new Promise(resolve=>fixture.close(resolve));
  await rm(dataDir,{recursive:true,force:true});
}
