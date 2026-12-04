// Real Book, managed Bridge and PiAI adapter; model endpoint and user data are local fixtures.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {createBookService} from '../src/core/book-service.mjs';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';

const runtimeDir=path.resolve(process.argv[2]),directory=await mkdtemp(path.join(os.tmpdir(),'suna-single-copy-'));
const wire=[],mark='PRIVATE_FIXTURE_SAME_TEXT',historyMark='PRIVATE_FIXTURE_HISTORY';
const release=Promise.withResolvers();
const model=http.createServer(async(req,res)=>{
 const bytes=[];for await(const chunk of req)bytes.push(chunk);
 const request=JSON.parse(Buffer.concat(bytes));const main=request.tools?.some(tool=>tool.function?.name==='send_message');
 const measured=main&&JSON.stringify(request.messages).includes(mark);
 if(measured){wire.push(request.messages);if(wire.length===1)await release.promise;}
 res.writeHead(200,{'content-type':'text/event-stream'});
 const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'local',object:'chat.completion.chunk',model:'fixture',choices:[{index:0,delta,finish_reason}]})+'\n\n');
 if(main){
  const first=measured&&wire.length===1;
  frame({role:'assistant',tool_calls:[{index:0,id:'call-'+wire.length,type:'function',function:{name:first?'recall_memory':'send_message',arguments:JSON.stringify(first?{query:'fixture'}:{content:'<dialog>fixture complete</dialog>',terminate:true})}}]});
  frame({},'tool_calls');
 }else{frame({role:'assistant',content:'fixture'});frame({},'stop');}
 res.end('data: [DONE]\n\n');
});
const wait=async(check)=>{for(let n=0;n<600;n++){if(await check())return;await new Promise(r=>setTimeout(r,100));}throw Error('timeout waiting for isolated run');};
let runtime,book;
try{
 await new Promise(r=>model.listen(0,'127.0.0.1',r));const root=path.join(directory,'project');await mkdir(root);
 runtime=createDshRuntime({projectRoot:root,dataDir:path.join(directory,'runtime'),runtimeDir,pluginDir:path.resolve('plugins/suna-dsh')});
 await runtime.setModelConfig({provider:'fixture',model:'fixture',api:'openai-completions',baseURL:'http://127.0.0.1:'+model.address().port+'/v1',apiKey:'local-fixture'});
 const health=await runtime.start();assert(health.capabilities.includes('direct-input-context-split-v1'));
 book=createBookService({dataDir:path.join(directory,'book'),runtime});
 book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false}});
 book.publishPrompt({characterId:'aiko',scope:'runtime',name:'user_input',content:'{{message_context}}\n{{recent_messages}}\n{{user_input}}'});
 const previous=await book.sendMessage({conversationId:'welcome',requestId:'history',text:historyMark});
 const send=options=>book.sendMessage({conversationId:'welcome',strategy:'steer',...options});
 await send({requestId:'first',text:mark});await wait(()=>wire.length>0);
 await send({requestId:'second',text:mark,replyToMessageId:previous.messageIds[0]});
 await wait(()=>book.snapshot().directInputs.some(i=>i.requestId==='second'&&i.status==='accepted'));release.resolve();
 await wait(()=>wire.length>=2 && book.snapshot().directInputs.find(item=>item.requestId==='second')?.status==='admitted');
 const count=(messages,needle)=>JSON.stringify(messages).split(needle).length-1;
 assert.equal(count(wire[0],mark),1);assert(count(wire[0],historyMark)>0);
 assert.equal(count(wire.at(-1),mark),2);assert(count(wire.at(-1),'reply_to')>0);
 const result={officialDSH:health.version,modelCalls:wire.length,firstInputCopies:1,identicalTextFromTwoDistinctIds:2,historyAndQuotedContextRetained:true};
 await writeFile(process.argv[3],JSON.stringify(result,null,2));console.log(result);
}finally{release.resolve();await book?.close();await runtime?.close();model.closeAllConnections();await new Promise(r=>model.close(r));await rm(directory,{recursive:true,force:true});}
