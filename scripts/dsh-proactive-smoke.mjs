// Isolated official DSH role loop. All displays, Channel delivery and the model
// endpoint are fixtures. The test never reads a real screen or account.
import http from 'node:http';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {decodeSessionJournal} from './session-journal.mjs';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createProviderRegistry} from '../src/models/provider-registry.mjs';
import {createBookService} from '../src/core/book-service.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const temp=await mkdtemp(path.join(os.tmpdir(),'suna-proactive-'));
const image='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/hcAAAAASUVORK5CYII=';
const wire=[],sent=[],captures=[],journals=[];
let tick,at=new Date(2026,10,24,12).getTime(),runtime,book,db,modelCase='silent',step=0;
const lease={accountId:'fixture',generation:1,characterId:'aiko',targetId:'qq:200',externalTargetId:'200',kind:'private',platform:'qq'};
const model=http.createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);
  const body=JSON.parse(Buffer.concat(chunks)),tools=body.tools?.map(t=>t.function.name)??[];
  const count=(body.messages??[]).flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(b=>b.type==='image_url').length;
  res.writeHead(200,{'content-type':'text/event-stream'});
  const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'qa',object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
  if(tools.includes('update_activity')){
    step++;wire.push({modelCase,step,count,tools});
    const name=step===1?'update_activity':modelCase==='silent'?'no_reply':'send_message';
    const args=step===1?{activity:'在窗边看完了一章书。'}:name==='send_message'?{content:'<dialog>刚读到一句话，想分享给你。</dialog>'}:{reason:'让对方休息'};
    frame({role:'assistant',tool_calls:[{index:0,id:'call-'+step,type:'function',function:{name,arguments:JSON.stringify(args)}}]});frame({},'tool_calls');
  }else{frame({role:'assistant',content:'fixture'});frame({},'stop');}
  res.end('data: [DONE]\n\n');
});
async function scan(dir){
  for(const item of await readdir(dir,{withFileTypes:true})){
    const file=path.join(dir,item.name);
    if(item.isDirectory()){await scan(file);continue;}
    if(!/\.jsonl(?:\.zstd)?$|\.sqlite(?:-wal)?$/.test(file))continue;
    const bytes=await readFile(file),content=file.endsWith('.zstd')?decodeSessionJournal(bytes):bytes;
    assert(!content.includes(image),'pixel data in '+path.basename(file));
    if(/\.jsonl(?:\.zstd)?$/.test(file)){
      for(const line of content.toString().trim().split('\n').filter(Boolean)){
        const event=JSON.parse(line);
        if(event.type==='user/message')journals.push(event.data?.message??event.data);
      }
    }
  }
}
async function waitRun(number){
  const deadline=Date.now()+45000;
  while(Date.now()<deadline){
    const rows=db.prepare('SELECT payload FROM runs ORDER BY rowid').all().map(x=>JSON.parse(x.payload)).filter(r=>r.proactive);
    const run=rows[number-1];
    if(run&&!['queued','running'].includes(run.status))return run;
    await new Promise(r=>setTimeout(r,100));
  }
  throw Error('Timeout '+JSON.stringify(book.getLogs({limit:10}).map(l=>[l.event,l.payload?.code,l.payload?.error])));
}
try{
  await new Promise((ok,fail)=>model.once('error',fail).listen(0,'127.0.0.1',ok));
  const registry=createProviderRegistry({dataDir:path.join(temp,'models')});
  await registry.saveProvider({id:'fixture',kind:'api-key',name:'Local fixture',api:'openai-completions',
    baseURL:'http://127.0.0.1:'+model.address().port+'/v1',apiKey:'local-fixture-only',
    models:[{id:'vision',imageInput:true,contextWindow:131072,maxTokens:4096}]});
  await registry.saveAssignments({conversation:{providerId:'fixture',modelId:'vision'}});
  runtime=createDshRuntime({projectRoot:root,dataDir:path.join(temp,'runtime'),registry});
  book=createBookService({dataDir:path.join(temp,'book'),runtime,proactiveMessages:true,clock:()=>new Date(at).toISOString(),
    builtinTimers:{setInterval:fn=>{tick=fn;return {unref(){}};},clearInterval(){}},
    channels:{canReply:()=>true,replyLease:({conversation})=>({...lease,conversationId:conversation.id}),
      permissionStatus:()=>({ready:true,accountId:'fixture',characterId:'aiko',administratorUid:'200'}),
      send:async input=>{input.assertCurrent();assert.equal(input.strictAccount,true);assert.equal(input.replyLease.accountId,'fixture');sent.push(input.message);return {ok:true,messageId:'receipt-'+sent.length};}},
    toolServices:{screenAccess:{capture:async binding=>{
      assert(book.checkScreenCapture(Object.fromEntries(Object.entries(binding).filter(([key])=>key!=='signal'))).allowed);
      captures.push(binding.triggerId);return {grantRevision:binding.grantRevision,images:['primary','secondary'].map(displayId=>({displayId,data:image,width:1,height:1,mime:'image/png',grantRevision:binding.grantRevision}))};
    }}}
  });
  db=new DatabaseSync(path.join(temp,'book/book.sqlite'),{readOnly:true});
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false}});
  book.updateCharacter('aiko',{proactiveMessagesEnabled:true});
  const conv=book.createConversation({kind:'direct',channel:'onebot',participantIds:['aiko'],channelTarget:{...lease,accountId:'fixture'}});
  await book.ingestChannelEvent({conversationId:conv.id,messageId:'anchor',sender:{id:'200',name:'管理员'},text:'午安',dispatch:false});
  await book.start();
  at+=10*60000;tick();const silent=await waitRun(1);assert.equal(silent.status,'silent',JSON.stringify({silent,wire,lastLogs:book.getLogs({limit:15}).map(l=>[l.event,l.payload?.event?.type,l.payload?.event?.code,l.payload?.event?.metrics])}));
  assert.equal(sent.length,0);assert.equal(book.snapshot().characters.find(c=>c.id==='aiko').state.environment,'在窗边看完了一章书。');
  modelCase='send';step=0;at+=20*60000;tick();const delivered=await waitRun(2);assert.equal(delivered.status,'completed',JSON.stringify(delivered));
  assert.equal(sent.length,1);assert.equal(sent[0].source.type,'proactive-message');assert.equal(sent[0].conversationId,conv.id);
  for(const label of ['silent','send']){
    const rows=wire.filter(r=>r.modelCase===label);assert.deepEqual(rows.map(r=>r.count),[2,0]);
    assert(rows.every(r=>r.tools.includes('no_reply')&&!r.tools.includes('screenshot')&&!r.tools.includes('bash')&&!r.tools.includes('suna_read_attachment')));
  }
  tick();assert.equal(captures.length,2);
  await book.close();book=null;await runtime.close();runtime=null;
  await scan(temp);const persisted=journals.filter(m=>m.source?.kind==='suna-ttuf'&&m.source.pluginId==='suna-proactive');
  assert.equal(persisted.length,2);assert.equal(new Set(persisted.map(m=>m.source.deliveryId)).size,2);
  console.log(JSON.stringify({passed:true,engine:'bundled DSH',ttmQueueInputs:persisted.length,firstStepImageCounts:wire.map(r=>r.count),stateUpdated:true,terminalOutcomes:[silent.status,delivered.status],fixtureChannelDeliveries:sent.length,realScreen:false,realAccount:false,pixelsInJournalsOrBook:false}));
}finally{
  await book?.close();await runtime?.close();db?.close();model.closeAllConnections();if(model.listening)await new Promise(ok=>model.close(ok));await rm(temp,{recursive:true,force:true});
}
