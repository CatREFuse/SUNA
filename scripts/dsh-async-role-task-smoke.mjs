// Actual bundled DSH and SUNA bridge with isolated model, web, and Channel transports.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdtemp,rm} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import sharp from 'sharp';
import {createBookService} from '../src/core/book-service.mjs';
import {createComposerAttachments} from '../src/core/composer-attachments.mjs';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';

const projectRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-async-dsh-smoke-'));
const steps=[],deliveries=[],runtimeEvents=[],fixtureErrors=[];
const childSteps=new Map(),receipts=new Map(),callbackPrompts=[];
let releaseChild,book,runtime,composerAttachments,phase='weather',needsAdmission=true;
const holdChild=new Promise(resolve=>{releaseChild=resolve;});
const pixels=await sharp({create:{width:2,height:2,channels:3,background:'#277398'}}).png().toBuffer();
const notes={overflow:'说明任务达到步数上限',weather:'向原请求人交付天气 CSV',failure:'如实交代资料核验失败',image:'用原角色语气交付海獭照片',generation:'交付异步生成图',selfie:'交付异步自拍'};
const authoredReplies={weather:'天气表整理好了，CSV 随回复附上。',failure:'资料来源不可用，这次未能完成核验。',image:'海獭照片随回复附上。',generation:'图片已生成，随回复附上。',selfie:'自拍已完成，随回复附上。',overflow:'本次检索已达到任务步数上限，未能完成。'};
const stages={overflow:'查找更多资料直到步数耗尽',weather:'整理天气表',failure:'查找失败来源',image:'找海獭图片',generation:'生成新图',selfie:'自拍'};
const fixture=http.createServer(async(req,res)=>{
  try{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const request=JSON.parse(Buffer.concat(chunks).toString());
    const tools=request.tools?.map(tool=>tool.function?.name)??[];
    if(!tools.length){res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: [DONE]\n\n');return;}
    const activePhase=phase;
    if(activePhase==='weather'&&tools.includes('start_task')&&!needsAdmission){
      const toolRows=request.messages.filter(message=>message.role==='tool');
      const receipt=toolRows.map(message=>{
        try{return JSON.parse(message.content);}catch{return null;}
      }).find(value=>value?.status==='accepted');
      assert(receipt?.uid&&receipt.uid===receipt.taskId,'missing matching uid and taskId in provider tool message: '+JSON.stringify(toolRows).slice(-600));
      const stateMessage=request.messages.findLast(message=>message.role==='user');
      const stateText=typeof stateMessage?.content==='string'?stateMessage.content:(stateMessage?.content??[]).map(part=>part.text??'').join('');
      const block=stateText.match(/<state_updated>([^]*?)<\/state_updated>/);
      const ownTasks=block?JSON.parse(block[1]).tasks.mine:[];
      assert(ownTasks.some(task=>task.uid===receipt.uid&&task.status==='running'),'missing running task uid in current provider state');
    }
    let name,args;
    if(tools.includes('submit_task_result')){
      assert(!['send_message','start_task','cancel_task','update_task','bash','subagent'].some(tool=>tools.includes(tool)));
      const step=(childSteps.get(activePhase)??0)+1;
      childSteps.set(activePhase,step);
      if(activePhase==='weather'){
        if(step===1)await holdChild;
        if(step<=97){name='suna_webserach';args={query:'weather'};}
        else if(step===98){name='suna_task_create_file';args={name:'weather.csv',text:'city,weather\nShanghai,sunny\n'};}
        else{name='submit_task_result';args={text:'上海晴',attachments:[{ref:receipts.get('weather').ref}],sources:['https://example.org/weather']};}
      }else if(activePhase==='overflow'){
        assert(step<=99,'provider received a 100th step');
        name='suna_webserach';args={query:'more'};
      }else if(activePhase==='failure'){
        name='submit_task_result';args={failure:'资料来源不可用'};
      }else if(step===1){
        name='suna_task_collect_image';args={url:'https://example.org/otter'};
      }else{
        name='submit_task_result';args={attachments:[{ref:receipts.get('image').ref}]};
      }
    }else if(['generation','selfie'].includes(activePhase)&&needsAdmission){
      needsAdmission=false;name=activePhase==='generation'?'suna_generate_image':'suna_selfie';
      assert(tools.includes(name));
      args={prompt:stages[activePhase],async:true,callback_msg:notes[activePhase]};
    }else if(tools.includes('start_task')&&needsAdmission){
      needsAdmission=false;name='start_task';args={prompt:stages[activePhase],callback_msg:notes[activePhase]};
    }else if(tools.includes('send_message')){
      name='send_message';args={content:tools.length===1?authoredReplies[activePhase]:'快速回复',terminate:true};
    }else throw Error('unexpected tools '+tools.join(','));
    steps.push({name,phase:activePhase});
    res.writeHead(200,{'content-type':'text/event-stream'});
    const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({
      id:'async-'+steps.length,object:'chat.completion.chunk',created:1,model:'async-fixture',
      choices:[{index:0,delta,finish_reason}],
    })+'\n\n');
    frame({role:'assistant',tool_calls:[{index:0,id:'call-'+steps.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
    frame({},'tool_calls');res.end('data: [DONE]\n\n');
  }catch(error){fixtureErrors.push(error.message);if(!res.headersSent)res.writeHead(500);res.end('{}');}
});

async function wait(check){
  for(let i=0;i<1500;i++){if(check())return;await sleep(30);}
  throw Error('callback did not finish: '+JSON.stringify({childSteps:[...childSteps],deliveries:deliveries.map(row=>row.message.text),fixtureErrors}));
}

try{
  await new Promise((resolve,reject)=>{fixture.once('error',reject);fixture.listen(0,'127.0.0.1',resolve);});
  runtime=createDshRuntime({projectRoot,dataDir,...(process.argv[2]?{runtimeDir:path.resolve(process.argv[2])}:{})});
  await runtime.setModelConfig({provider:'async-fixture-provider',model:'async-fixture',baseURL:`http://127.0.0.1:${fixture.address().port}/v1`,apiKey:'isolated-fixture'});
  const health=await runtime.start();
  assert(health.capabilities.includes('task-model-step-limit-v1'));
  const instrumented={...runtime,run:input=>{
    const activePhase=phase;
    const callback=input.inputSource?.kind==='suna-ttuf'&&input.inputSource.pluginId==='suna-async-task';
    if(callback)callbackPrompts.push({phase:activePhase,input:input.inputPrompt});
    if(input.delegatedTask)assert.equal(input.maxSteps,99);
    const tools={...input.tools};
    for(const name of ['suna_task_create_file','suna_task_collect_image']){
      if(!tools[name])continue;
      const wrap=tools[name];
      tools[name]=async(...args)=>{const output=await wrap(...args);receipts.set(activePhase,output);return output;};
    }
    return runtime.run({...input,tools,onEvent:event=>{
      if(event.type==='tool-receipt')runtimeEvents.push({route:input.route,context:input.contextId,...event,callback});
      input.onEvent?.(event);
    }});
  }};
  const bookDir=path.join(dataDir,'book');
  composerAttachments=await createComposerAttachments({root:path.join(dataDir,'composer'),mediaDir:path.join(bookDir,'attachments'),
    getConversation:id=>book?.getStoredConversation(id)});
  book=createBookService({dataDir:bookDir,runtime:instrumented,composerAttachments,
    toolServices:{websearch:async({query})=>({results:[{title:query,url:'https://example.org/'+query}]}),
      fetchTaskImage:async url=>({bytes:Buffer.from(pixels),sourceUrl:url,imageUrl:url+'/image.png'}),
      toolPlugins:{createBindings({runId,media,allowed}){
        const names=['suna_generate_image','suna_selfie'];
        const definitions=names.map(name=>({name,description:'隔离图片工具 fixture',permissionId:'plugin:suna-codex-image:'+name,
          parameters:{type:'object',properties:{prompt:{type:'string'},references:{type:'array',items:{type:'object'}}},required:['prompt'],additionalProperties:false}}))
          .filter(tool=>allowed(tool.permissionId));
        return {definitions,handlers:Object.fromEntries(definitions.map(({name})=>[name,async args=>{
          assert.match(runId,/^async-edit:/);
          assert.equal(args.async,undefined);assert.equal(args.callback_msg,undefined);
          return {ok:true,media:await media.persistBytes(pixels)};
        }])),dispose:async()=>{}};
      }}},

    channels:{permissionStatus:()=>({ready:true,accountId:'fixture-account'}),canReply:()=>true,
      replyLease:({conversation,character})=>({...conversation.channelTarget,characterId:character.id,conversationId:conversation.id,generation:1,selfId:'80001'}),
      send:async row=>{deliveries.push(row);return {ok:true,messageId:'fixture-'+deliveries.length,accountId:'fixture-account'};}},
  });
  book.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false},
    channelGroupScheduler:{enabled:false,directDebounceMs:0,followupBatches:0}});
  const conv=book.createConversation({kind:'group',channel:'onebot',participantIds:['aiko'],replyEnabled:true,
    channelTarget:{platform:'qq',accountId:'fixture-account',kind:'group',targetId:'qq:group:89001',externalTargetId:'89001'}});
  await book.start();
  const ingest=(messageId,senderId,text)=>book.ingestChannelEvent({conversationId:conv.id,messageId,text,
    sender:{id:senderId,name:senderId},mentionIds:['aiko'],admissionAccountId:'fixture-account'});
  const source=await ingest('101','10001','整理天气表');
  assert.equal(source.runs[0].status,'completed',JSON.stringify(source.runs[0]));
  assert.equal(deliveries.length,0);
  const quick=await ingest('102','10001','简单问题');
  assert.equal(quick.runs[0].status,'completed',JSON.stringify(quick.runs[0]));
  assert.equal(deliveries[0].message.replyToMessageId,quick.message.id);
  releaseChild();
  await wait(()=>deliveries.length===2&&runtimeEvents.filter(event=>event.callback&&event.name==='send_message').length===1);
  assert.equal(childSteps.get('weather'),99);
  assert.equal(deliveries[1].message.replyToMessageId,source.message.id);
  const file=deliveries[1].message.blocks.find(block=>block.type==='file');
  assert.equal(file.name,'weather.csv');
  assert.equal((await composerAttachments.download({conversationId:conv.id,attachmentId:file.attachmentId})).bytes.toString(),'city,weather\nShanghai,sunny\n');
  assert.equal(deliveries[1].message.text,authoredReplies.weather);
  phase='failure';needsAdmission=true;
  const failure=await ingest('103','10001','查找失败资料');
  await wait(()=>deliveries.length===3&&runtimeEvents.filter(event=>event.callback&&event.name==='send_message').length===2);
  assert.equal(deliveries[2].message.replyToMessageId,failure.message.id);
  assert.equal(deliveries[2].message.text,authoredReplies.failure);
  phase='image';needsAdmission=true;
  const image=await ingest('104','10001','找海獭图');
  await wait(()=>deliveries.length===4&&runtimeEvents.filter(event=>event.callback&&event.name==='send_message').length===3);
  assert.equal(deliveries[3].message.replyToMessageId,image.message.id);
  assert.equal(deliveries[3].message.blocks.at(-1).type,'image');
  assert.equal(deliveries[3].message.text,authoredReplies.image);
  for(const [key,messageId,expected] of [['generation','105',5],['selfie','106',6]]){
    phase=key;needsAdmission=true;
    const submitted=await ingest(messageId,'10001',stages[key]);
    assert.equal(submitted.runs[0].status,'completed',JSON.stringify(submitted.runs[0]));
    await wait(()=>deliveries.length===expected&&runtimeEvents.filter(event=>event.callback&&event.name==='send_message').length===expected-1);
    const sent=deliveries.at(-1).message;
    assert.equal(sent.replyToMessageId,submitted.message.id);
    assert.equal(sent.blocks.at(-1).type,'image');
    assert.equal(sent.text,authoredReplies[key]);
  }
  phase='overflow';needsAdmission=true;
  const overflow=await ingest('107','10001',stages.overflow);
  await wait(()=>deliveries.length===7&&runtimeEvents.filter(event=>event.callback&&event.name==='send_message').length===6);
  assert.equal(childSteps.get('overflow'),99);
  assert.equal(deliveries.at(-1).message.replyToMessageId,overflow.message.id);
  assert.equal(deliveries.at(-1).message.text,authoredReplies.overflow);
  assert.equal(callbackPrompts.length,6);
  for(const {phase:callbackPhase,input} of callbackPrompts){
    assert(input.includes(JSON.stringify(notes[callbackPhase])));
    assert(input.includes('"result":{'));
  }
  const child=runtimeEvents.find(event=>event.name==='submit_task_result');
  const parent=runtimeEvents.find(event=>event.name==='start_task');
  assert(parent?.terminate);
  assert(child?.terminate&&child.context!==parent.context);
  assert.equal(fixtureErrors.length,0,fixtureErrors.join('\n'));
  console.log(JSON.stringify({pass:true,dsh:health.runtimeVersion,bridge:health.pluginVersion,
    checks:['silent-acceptance','provider-tool-uid','provider-running-state-uid','next-mention-before-child','separate-child-context','99th-step-submits','100th-step-blocked-before-provider','downloadable-csv','failed-child-callback','queued-role-reply','original-quote','readable-image-and-source','role-authored-reply-and-verified-attachments','direct-async-generation','direct-async-selfie'],
    modelSteps:steps.length,childSteps:Object.fromEntries(childSteps),channelDeliveries:deliveries.length,realQQ:false}));
}finally{
  releaseChild();
  await book?.close();
  await composerAttachments?.close();
  await runtime?.close();
  fixture.closeAllConnections();
  if(fixture.listening)await new Promise(resolve=>fixture.close(resolve));
  await rm(dataDir,{recursive:true,force:true});
}
