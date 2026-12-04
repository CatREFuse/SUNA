// Explicit local acceptance: selected official DSH + SUNA bridge + deterministic
// localhost model protocol. No provider account, installed profile or Channel.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,mkdir,writeFile,rm,readFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {MOMENT_TOOL} from '../src/core/role-activity-time.mjs';

const selected=path.resolve(process.argv[2]), resultPath=path.resolve(process.argv[3]);
const temporary=await mkdtemp(path.join(os.tmpdir(),'suna-role-moments-dsh-')), dataDir=path.join(temporary,'book');
const observed=[],protocol=[],unhandled=[];
let runtime,book,interval,now='2026-11-11T00:59:00.000Z',ownedPid,report;
function entities(kind){
  const db=new DatabaseSync(path.join(dataDir,'book.sqlite'),{readOnly:true});
  try{return (kind==='run'?db.prepare('SELECT payload FROM runs ORDER BY rowid').all():db.prepare('SELECT payload FROM entities WHERE kind=? ORDER BY rowid').all(kind)).map(r=>JSON.parse(r.payload));}
  finally{db.close();}
}
async function until(check,label){
  const deadline=Date.now()+25000;
  while(Date.now()<deadline){const value=check();if(value)return value;if(unhandled.length)throw Error(unhandled.join(' / '));await new Promise(r=>setTimeout(r,30));}
  throw Error('未等到 '+label+': '+JSON.stringify(entities('run').map(r=>[r.route,r.status,r.code,r.error])));
}
const provider=http.createServer(async(req,res)=>{
  try{
    const buffers=[];for await(const value of req)buffers.push(value);
    const body=JSON.parse(Buffer.concat(buffers).toString()),tools=(body.tools??[]).map(value=>value.function?.name??value.name);
    const moment=tools.includes(MOMENT_TOOL), wire=JSON.stringify(body.messages);
    let name,args;
    if(moment){
      assert.deepEqual(tools,[MOMENT_TOOL]);
      assert.match(wire,/推演当前行程/);
      const ref=/msg_[0-9a-f-]+#0/.exec(wire)?.[0];assert.ok(ref,'Host-scoped image reference available');
      name=MOMENT_TOOL;args={text:'上午在图书馆整理笔记。',location:'图书馆',imageRefs:[ref]};
    }else if(tools.includes('send_message')){
      name='send_message';args={content:'<img src="fixture.gif" alt="主私聊中的角色素材"/>',terminate:true};
    }else if(tools.length) throw Error('unexpected localhost call '+JSON.stringify(tools));
    protocol.push({moment,tools});
    res.writeHead(200,{'content-type':'text/event-stream'});
    const base={id:'fixture-'+protocol.length,object:'chat.completion.chunk',created:1,model:'moment-fixture'};
    const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta,finish_reason}]})+'\n\n');
    if(!name){frame({role:'assistant',content:'隔离标题'});frame({},'stop');res.end('data: [DONE]\n\n');return;}
    frame({role:'assistant',tool_calls:[{index:0,id:'fixture-call-'+protocol.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
    frame({},'tool_calls');res.end('data: [DONE]\n\n');
  }catch(error){unhandled.push(String(error.message));res.writeHead(400);res.end('fixture contract rejected');}
});
try{
  await new Promise((resolve,reject)=>{provider.once('error',reject);provider.listen(0,'127.0.0.1',resolve);});
  const privateProject=path.join(temporary,'project');await mkdir(privateProject);
  runtime=createDshRuntime({projectRoot:privateProject,dataDir:path.join(temporary,'runtime'),runtimeDir:selected,pluginDir:path.resolve('plugins/suna-dsh')});
  const registered=await runtime.setModelConfig({provider:'moment-fixture',model:'moment-fixture',api:'openai-completions',
    baseURL:'http://127.0.0.1:'+provider.address().port+'/v1',apiKey:'synthetic-local-fixture'});
  const health=await runtime.start();
  assert.ok(health.capabilities.includes('ttm'));assert.ok(health.version);
  ownedPid=JSON.parse(await readFile(path.join(temporary,'runtime/dsh-home/suna-bridge/connection.json'),'utf8')).pid;
  assert.ok(Number.isSafeInteger(ownedPid));
  const run=runtime.run;
  runtime.run=request=>{const record={contextId:request.contextId,conversationId:request.conversation.id,source:request.inputSource};observed.push(record);
    return run({...request,onEvent:event=>{if(event.type==='input-admitted')record.admitted={id:event.messageId,sessionId:event.sessionId};request.onEvent?.(event);}});};
  book=createBookService({dataDir,runtime,clock:()=>now,builtinTimers:{setInterval(fn){interval=fn;return {}},clearInterval(){}},
    workerClient:{request:async()=>assert.fail('no Client Worker provider in this flow')},
    channels:{canReply:()=>false,send:async()=>assert.fail('no Channel broadcast')}});
  book.setSettings({timeZone:'Asia/Shanghai',toneEnabled:false,background:{diaryEnabled:false,dreamCron:''}});
  book.updateCharacter('aiko',{provider:registered.provider??'moment-fixture',model:registered.model??'moment-fixture'});
  const workspace=path.join(dataDir,'workspaces/aiko');await mkdir(workspace,{recursive:true});
  await writeFile(path.join(workspace,'fixture.gif'),Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64'));
  await book.start();
  await book.sendMessage({conversationId:'welcome',text:'隔离的主私聊输入'});
  await until(()=>entities('run').some(r=>r.route==='direct'&&r.status==='completed'),'正常主私聊运行结束');
  const before=book.snapshot().messages;
  assert.equal(before.length,2);assert.equal(before[1].blocks[0].type,'image');
  now='2026-11-11T01:00:05.000Z';interval();
  await until(()=>entities('run').some(r=>r.route==='ttm'&&r.status==='completed'),'真实TTUF动态运行结束');
  const posts=book.listCharacterMoments('aiko').items;
  assert.equal(posts.length,1);assert.equal(posts[0].text,'上午在图书馆整理笔记。');
  assert.equal(posts[0].location,'图书馆');assert.equal(posts[0].images[0].url,before[1].blocks[0].url);
  assert.deepEqual(book.snapshot().messages,before);
  assert.equal(observed.length,2);
  assert.equal(observed[1].contextId,observed[0].contextId);
  assert.equal(observed[1].admitted?.sessionId,observed[0].admitted?.sessionId);
  assert.ok(observed[1].admitted?.id);assert.equal(observed[1].source.kind,'suna-ttuf');
  assert.equal(observed[1].source.deliveryId,posts[0].id);
  assert.equal(book.listSchedule('aiko').items[0].lastRunAt,now);
  assert.equal(book.listPublishedMomentImages('aiko').items[0].postId,posts[0].id);
  report={passed:true,runtimeVersion:health.version,bridgeVersion:health.pluginVersion,actualAgentAdmittedBoth:true,sameContext:true,sameSession:true,
    source:'suna-ttuf',role:'aiko',conversation:'welcome',posts:1,validatedImage:true,modelProtocolCalls:protocol.length,visibleChatWritesDuringMoment:0,
    realProviderCalls:0,channelSends:0,productionWrites:0};
}catch(error){
  report={passed:false,error:String(error.message),protocol,observed:observed.map(row=>({source:row.source?.kind,admitted:!!row.admitted})),unhandled};
  console.error(error);process.exitCode=1;
}finally{
  await book?.close();await runtime?.close();provider.closeAllConnections();
  await new Promise(resolve=>provider.close(resolve));await rm(temporary,{recursive:true,force:true});
  if(ownedPid){try{process.kill(ownedPid,0);report.ownedRuntimeExited=false;process.exitCode=1;}catch(error){report.ownedRuntimeExited=error.code==='ESRCH';}}
  report.temporaryDirectoryRemoved=true;
  await writeFile(resultPath,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
}
