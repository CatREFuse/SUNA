// Real Book, SQLite, bundled DSH bridge, manual image relay and archived PNG.
// Only the locally scripted model and channel sink are synthetic.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp,rm} from 'node:fs/promises';
import {createProviderRegistry} from '../src/models/provider-registry.mjs';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createWorkbenchMedia} from '../src/core/workbench-media.mjs';

const dir=await mkdtemp(path.join(os.tmpdir(),'suna-progress-receipt-'));
const registry=createProviderRegistry({dataDir:path.join(dir,'providers')});
const runtime=createDshRuntime({dataDir:path.join(dir,'runtime'),registry,runtimeDir:path.resolve(process.argv[2]??'runtime/dsh')});
const pixel=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNY7coIAAKQAPLQ77/YAAAAAElFTkSuQmCC','base64');
const failures=[],deliveries=[],posts=[];
let step,mode,book;
const model=http.createServer(async(req,res)=>{
  try{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks));
    const main=body.tools?.some(tool=>tool.function.name==='send_message');
    let call;
    if(main){
      step++;
      const history=JSON.stringify(body.messages);
      if(step===1)call=['send_message',{content:'<dialog>progress</dialog>',terminate:false}];
      else if(step===2){
        assert.match(history,/accepted/);
        const [ref]=history.match(/suna-media:\/\/[a-f0-9]{64}\.(?:png|jpg|gif|webp)/)??[];
        assert.ok(ref);call=['read_message_image',{ref}];
      }else if(step===3){
        assert.ok(history.includes(pixel.toString('base64')),'the next model step received archived PNG bytes');
        call=['send_message',{content:'<dialog>finished</dialog>',terminate:true}];
      }else assert.fail('unexpected model step');
    }
    res.writeHead(200,{'content-type':'text/event-stream'});
    const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
    if(call){frame({role:'assistant',tool_calls:[{index:0,id:'call-'+step,type:'function',function:{name:call[0],arguments:JSON.stringify(call[1])}}]});frame({},'tool_calls');}
    else{frame({role:'assistant',content:'Fixture title'});frame({},'stop');}
    res.end('data: [DONE]\n\n');
  }catch(error){failures.push(error);res.writeHead(500);res.end('{}');}
});
const fetchOriginal=globalThis.fetch;
globalThis.fetch=async(url,options)=>{
  if(options?.method==='POST'&&new URL(url).pathname.endsWith('/tools')){
    const body=JSON.parse(options.body);
    if(body.value?.terminate===false&&body.value?.task_id){
      posts.push(body);
      if(posts.length===1&&mode==='after')await fetchOriginal(url,options);
      if((posts.length===1&&mode!=='callback')||mode==='unrecoverable')throw new Error('synthetic receipt connection lost');
    }
  }
  return fetchOriginal(url,options);
};
try{
  await new Promise((resolve,reject)=>{model.once('error',reject);model.listen(0,'127.0.0.1',resolve);});
  await registry.saveProvider({id:'fixture',name:'Fixture',kind:'api-key',api:'openai-completions',baseURL:'http://127.0.0.1:'+model.address().port+'/v1',apiKey:'local-fixture',models:[{id:'vision',imageInput:true,contextWindow:272000,maxTokens:4096}]});
  await registry.saveAssignments({conversation:{providerId:'fixture',modelId:'vision',reasoningEffort:''}});
  await runtime.start();
  const bookDir=path.join(dir,'book');
  const observed={...runtime,run(request){
    const send=request.tools.send_message;
    return runtime.run({...request,tools:{...request.tools,send_message:async(args,execution)=>{
      if(mode==='uncommitted'&&args.terminate===false)throw new Error('synthetic uncommitted callback');
      const receipt=await send(args,execution);
      if(mode==='callback'&&args.terminate===false)throw new Error('synthetic committed callback lost');
      return receipt;
    }}});
  }};
  book=createBookService({dataDir:bookDir,runtime:observed,channels:{canReply:()=>true,send:async({message})=>{
    deliveries.push(message.text);return {ok:true,status:'completed',messageId:'local-'+deliveries.length};
  }}});
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false}});
  book.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'qq',accountId:'isolated',userId:'bot'}]});
  const media=createWorkbenchMedia({workspace:path.join(dir,'images'),mediaDir:path.join(bookDir,'attachments')});
  const archived=await media.persistBytes(pixel);
  for(mode of ['before','after','callback','unrecoverable','uncommitted']){
    step=0;posts.length=0;deliveries.length=0;
    const group=book.createConversation({kind:'group',channel:'onebot',participantIds:['aiko'],replyEnabled:true,scheduler:{enabled:false},channelTarget:{platform:'qq',accountId:'isolated',kind:'group',targetId:mode}});
    const result=await book.ingestChannelEvent({conversationId:group.id,messageId:'trigger-'+mode,text:'Read the attached fixture image.',sender:{id:'human',name:'Fixture'},mentionIds:['aiko'],blocks:[{type:'image',url:archived.url}]});
    if(failures.length)throw failures[0];
    if(mode==='uncommitted'){
      assert.equal(result.runs[0].code,'DELIVERY_UNCERTAIN');assert.equal(step,1);
      assert.deepEqual(deliveries,[]);assert.deepEqual(posts,[]);console.log('PASS uncommitted: no progress or retry');continue;
    }
    if(mode==='unrecoverable'){
      assert.equal(result.runs[0].code,'DELIVERY_UNCERTAIN');assert.deepEqual(deliveries,['progress']);assert.equal(step,1);
    }else{
      assert.equal(result.runs[0].status,'completed',JSON.stringify(result.runs));
      assert.deepEqual(deliveries,['progress','finished']);assert.equal(step,3);
    }
    assert.equal(posts.length,mode==='callback'?1:2);if(posts.length===2)assert.deepEqual(posts[0],posts[1]);
    const db=new DatabaseSync(path.join(bookDir,'book.sqlite'),{readOnly:true});
    try{
      const counts=db.prepare('SELECT count(*) AS n FROM messages WHERE conversation_id=? AND json_extract(payload,\'$.text\')=?').get(group.id,'progress');
      assert.equal(counts.n,1);
      const task=JSON.parse(db.prepare("SELECT payload FROM entities WHERE kind='outbox-task' AND id=?").get(posts[0].value.task_id).payload);
      assert.equal(task.status,'completed');assert.equal(task.completionKind,'progress');assert.equal(task.published_message_ids.length,1);
    }finally{db.close();}
    console.log('PASS',mode,JSON.stringify({posts:posts.length,deliveries,modelSteps:step}));
  }
}finally{
  globalThis.fetch=fetchOriginal;
  await book?.close();await runtime.close();model.closeAllConnections();await new Promise(resolve=>model.close(resolve));
  await rm(dir,{recursive:true,force:true});
}
