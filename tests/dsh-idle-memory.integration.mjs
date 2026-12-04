// Manual loopback integration. Uses the official DSH installation with a temporary
// profile and a local SSE model. No online account, real provider or QQ traffic.
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createProviderRegistry} from '../src/models/provider-registry.mjs';
import {IDLE_MEMORY_TTM} from '../src/core/idle-work-memory.mjs';
const tmp=await mkdtemp(path.join(os.tmpdir(),'suna-idle-memory-wire-'));
let at=Date.now(),timer,runtime,book,db;
const wire=[];
const model=http.createServer(async(req,res)=>{
  const chunks=[];for await(const part of req)chunks.push(part);
  const {tools=[],messages=[]}=JSON.parse(Buffer.concat(chunks));
  const names=tools.map(tool=>tool.function.name);
  const action=messages.some(message=>typeof message.content==='string'?message.content.includes(IDLE_MEMORY_TTM):message.content?.some?.(block=>block.text?.includes(IDLE_MEMORY_TTM)));
  wire.push({action,names,ttms:messages.filter(message=>JSON.stringify(message.content).includes('根据刚才的对话内容')).length});
  res.writeHead(200,{'content-type':'text/event-stream'});
  const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'step',object:'chat.completion.chunk',created:1,model:'local',choices:[{index:0,delta,finish_reason}]})+'\n\n');
  const name=action?'add_work_memory':'send_message',args=action?{who:'我和老师',where:'公园',what:'约好周末散步',feel:'期待'}:{content:'<dialog>周末见。</dialog>',terminate:true};
  frame({role:'assistant',tool_calls:[{index:0,id:'test-'+wire.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]});frame({},'tool_calls');res.end('data: [DONE]\n\n');
});
try{
  await new Promise((resolve,reject)=>model.once('error',reject).listen(0,'127.0.0.1',resolve));
  const registry=createProviderRegistry({dataDir:path.join(tmp,'models')});
  await registry.saveProvider({id:'fixture',kind:'api-key',name:'Local',api:'openai-completions',baseURL:'http://127.0.0.1:'+model.address().port+'/v1',apiKey:'local-fixture',models:[{id:'local',contextWindow:131072,maxTokens:4096}]});
  await registry.saveAssignments({conversation:{providerId:'fixture',modelId:'local'}});
  runtime=createDshRuntime({projectRoot:process.cwd(),dataDir:path.join(tmp,'runtime'),registry});
  const sent=[];
  book=createBookService({dataDir:path.join(tmp,'book'),runtime,clock:()=>new Date(at).toISOString(),idleMemoryTimers:{
    setTimeout(fn,ms){timer={fn,ms,unref(){}};return timer;},clearTimeout(value){if(value===timer)timer=null;}},
    channels:{canReply:()=>true,permissionStatus:()=>({ready:true,accountId:'fixture',administratorUid:'200'}),send:async input=>{sent.push(input);return {ok:true,messageId:'local-'+sent.length};}}});
  book.setSettings({toneEnabled:false,background:{enabled:false}});await book.start();
  db=new DatabaseSync(path.join(tmp,'book/book.sqlite'),{readOnly:true});
  const conv=book.createConversation({channel:'onebot',title:'散步',kind:'direct',participantIds:['aiko'],replyEnabled:true,channelTarget:{platform:'qq',accountId:'fixture',kind:'private',targetId:'qq:200',externalTargetId:'200'}});
  const initial=await book.ingestChannelEvent({conversationId:conv.id,messageId:'input',sender:{id:'200',name:'老师'},text:'周末去公园散步吧'});
  assert.equal(initial.runs[0].status,'completed',initial.runs[0].error);
  assert.equal(timer.ms,120000);at+=120000;timer.fn();
  const deadline=Date.now()+60000;
  let run;
  do{await new Promise(r=>setTimeout(r,100));run=db.prepare("select runs.payload from runs join entities as trigger on trigger.kind='trigger' and trigger.id=runs.trigger_id where runs.conversation_id=? and json_extract(trigger.payload,'$.source.type')='idle-work-memory' and json_extract(trigger.payload,'$.source.originRunId')=?").get(conv.id,initial.runs[0].id);run=run&&JSON.parse(run.payload);}while(Date.now()<deadline&&(!run||['running','queued'].includes(run.status)));
  assert.equal(run?.status,'completed',JSON.stringify({run,wire}));
  const action=wire.filter(row=>row.action);
  assert.equal(action.length,1);assert.equal(action[0].ttms,1);
  assert.deepEqual(action[0].names,['add_work_memory']);
  const [item]=db.prepare("select payload from entities where kind='memory'").all().map(r=>JSON.parse(r.payload));
  assert.equal(item.reminderRunId,run.id);assert.equal(item.sourceRunId,initial.runs[0].id);
  assert.equal(item.sourceChannel.targetId,'200');assert.equal(item.where,'QQ私聊·散步 / 公园');assert.equal(sent.length,1);
  assert.equal(db.prepare('select count(*) n from messages where conversation_id=?').get(conv.id).n,2);
  console.log(JSON.stringify({engine:'official DSH',model:'local SSE',actionTools:action[0].names,noticeCount:action[0].ttms,sourceChannel:item.where,workingMemories:1,extraDeliveries:0}));
}finally{await book?.close();await runtime?.close();db?.close();model.closeAllConnections();if(model.listening)await new Promise(r=>model.close(r));await rm(tmp,{recursive:true,force:true});}
