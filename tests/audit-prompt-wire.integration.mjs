// Isolated official DSH + Book and a local SSE provider; no external account.
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createProviderRegistry} from '../src/models/provider-registry.mjs';
const tmp=await mkdtemp(path.join(tmpdir(),'suna-audit-wire-')),wires=[];
let book,runtime;
const server=http.createServer(async(req,res)=>{
  const chunks=[];for await(const part of req)chunks.push(part);
  const {tools=[],messages=[]}=JSON.parse(Buffer.concat(chunks)),main=tools.some(t=>t.function.name==='send_message');
  if(main)wires.push(messages);
  res.writeHead(200,{'content-type':'text/event-stream'});
  const delta=main?{role:'assistant',tool_calls:[{index:0,id:'call'+wires.length,type:'function',function:{name:'send_message',arguments:JSON.stringify({content:'<dialog>收到。</dialog>',terminate:true})}}]}:{role:'assistant',content:'测试'};
  const frame=(delta,finish_reason)=>res.write('data: '+JSON.stringify({id:'result',object:'chat.completion.chunk',created:1,model:'local',choices:[{index:0,delta,finish_reason}]})+'\n\n');
  frame(delta,null);frame({},main?'tool_calls':'stop');res.end('data: [DONE]\n\n');
});
try{
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  const registry=createProviderRegistry({dataDir:path.join(tmp,'models')});
  await registry.saveProvider({id:'local',kind:'api-key',name:'Local',api:'openai-completions',baseURL:'http://127.0.0.1:'+server.address().port+'/v1',apiKey:'local-fixture',models:[{id:'local',contextWindow:131072,maxTokens:4096}]});
  await registry.saveAssignments({conversation:{providerId:'local',modelId:'local'}});
  runtime=createDshRuntime({projectRoot:process.cwd(),dataDir:path.join(tmp,'runtime'),...(process.argv[2]?{runtimeDir:process.argv[2]}:{}),registry});
  book=createBookService({dataDir:path.join(tmp,'book'),runtime});
  book.setSettings({toneEnabled:false,background:{enabled:false}});await book.start();
  const dev=book.snapshot().prompts.find(p=>p.scope==='runtime'&&p.name==='dev'&&!p.characterId);
  book.publishPrompt({scope:'runtime',name:'dev',content:'',metadata:{enabled:true,developerSource:'dsh-original'},expectedRevision:dev.revision,expectedVersion:dev.version});
  const outcome=await book.sendMessage({conversationId:'welcome',text:'这是一条测试消息。'});
  assert.equal(outcome.runs[0]?.status,'completed',outcome.runs[0]?.error);
  assert.equal(wires.length,1);
  const system=wires[0].filter(m=>['system','developer'].includes(m.role)).map(m=>JSON.stringify(m.content)).join('\n');
  const user=wires[0].filter(m=>m.role==='user').map(m=>JSON.stringify(m.content)).join('\n');
  assert.equal(system.split('用户要求委派编码代理开发时').length-1,1);
  assert.match(system,/workspace_access/);assert.match(system,/DeepSeek Harness/);
  assert.doesNotMatch(system,/<suna_person_profile>/);assert.match(user,/<suna_person_profile>/);
  console.log(JSON.stringify({officialDsh:true,delegationInstructions:1,workspaceRules:true,profileInUserOnly:true,visibleReplies:1}));
}finally{await book?.close();await runtime?.close();server.closeAllConnections();if(server.listening)await new Promise(r=>server.close(r));await rm(tmp,{recursive:true,force:true});}
