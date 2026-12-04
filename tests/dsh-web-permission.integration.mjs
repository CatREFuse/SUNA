// Isolated production Book / Client web adapter / DSH RPC and Bridge.
// All provider responses are local, deterministic fixtures.
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {createBookService} from '../src/core/book-service.mjs';
import {createWebsearchService} from '../src/core/websearch.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const temporary=await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-dsh-web-permission-')));
const name='suna_webserach';
const marker='PRIVATE_FIXTURE_DETAIL_7f0f548f';
const checks=[
  {label:'inherited',code:null,calls:1},
  {label:'explicit-admins',code:'permission.denied',message:'当前角色或会话无权使用此工具。',calls:1},
  {label:'prompt-disabled-during-run',code:'tool.disabled',message:'此工具已停用或当前不可用。',calls:1},
  {label:'unknown',code:'TOOL_EXECUTION_FAILED',message:'工具执行失败。',calls:1},
];
let active,phase,requests=0,upstreamCalls=0;
const observed=[],failed=[];
const toolText=content=>typeof content==='string'?content:Array.isArray(content)?content.map(item=>item.text??'').join(''):JSON.stringify(content);
const model=http.createServer(async(req,res)=>{
  try {
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString());
    const step=++phase;
    assert.ok(body.tools.some(tool=>tool.function.name===name));
    assert.ok(step===1||step===2);
    if(step===2){
      const receipts=body.messages.filter(message=>message.role==='tool');
      const receipt=toolText(receipts.at(-1)?.content);
      assert.ok(receipt);
      assert.ok(!receipt.includes(marker),'model-facing receipt must omit private error details');
      if(active.code){
        const parsed=JSON.parse(receipt);
        assert.deepEqual(parsed,{ok:false,error:{code:active.code,message:active.message},terminate:false});
      }else assert.match(receipt,/Fixture result/);
      observed.push(active.label);
    }
    requests++;
    const [tool,args]=step===1?[name,{query:'public fixture'}]:['no_reply',{}];
    res.writeHead(200,{'content-type':'text/event-stream'});
    const frame=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'web-permission-'+requests,object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
    frame({role:'assistant',tool_calls:[{index:0,id:'web-permission-call-'+requests,type:'function',function:{name:tool,arguments:JSON.stringify(args)}}]});
    frame({},'tool_calls');
    res.end('data: [DONE]\n\n');
  }catch(error){
    failed.push(error.message);
    if(!res.headersSent)res.writeHead(500,{'content-type':'application/json'});
    res.end(JSON.stringify({error:{message:'Isolated fixture assertion failed'}}));
  }
});
const bounded=async fn=>{
  let timer;
  try{return await Promise.race([fn,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Isolated DSH web permission timeout')),30000);})]);}
  finally{clearTimeout(timer);}
};
let runtime,book,search;
try{
  search=await createWebsearchService({dataDir:path.join(temporary,'search'),fetchImpl:async(_url,request)=>{
    assert.equal(JSON.parse(request.body).query,'public fixture');
    upstreamCalls++;
    return Response.json({results:[{title:'Fixture result',url:'https://example.test',content:'Fixture body'}]});
  }});
  await search.updateSettings({operation:'search',action:'add',provider:'tavily',apiKey:'fixture-only-web-key',enabled:true,expectedVersion:0});
  await new Promise((resolve,reject)=>{model.once('error',reject);model.listen(0,'127.0.0.1',resolve);});
  runtime=createDshRuntime({projectRoot:root,dataDir:path.join(temporary,'runtime'),runtimeDir:path.resolve(process.argv[2]??path.join(root,'runtime/dsh'))});
  await runtime.setModelConfig({provider:'web-permission-fixture',model:'web-permission-fixture',baseURL:`http://127.0.0.1:${model.address().port}/v1`,apiKey:'fixture-only-model-key'});
  const health=await bounded(runtime.start());
  assert.equal(health.status,'running');
  const observedRuntime={...runtime,run(request){
    if(active.label==='prompt-disabled-during-run')book.publishPrompt({characterId:'aiko',scope:'tool',name:'websearch',metadata:{enabled:false}});
    const handler=request.tools[name];
    request.tools[name]=async(...args)=>{
      try{return await handler(...args);}
      catch(error){throw Object.assign(new Error(marker),{code:error.code});}
    };
    return runtime.run(request);
  }};
  book=createBookService({dataDir:path.join(temporary,'book'),runtime:observedRuntime,
    toolServices:{websearch:async(...args)=>{
      if(active.label==='unknown')throw Object.assign(new Error(marker),{code:marker});
      return search.search(...args);
    }},channels:{permissionStatus:()=>({ready:true,accountId:'fixture-role-account'}),isAdministrator:()=>false}});
  book.setSettings({toneEnabled:false,background:{enabled:false},channelGroupScheduler:{enabled:false,directDebounceMs:0,followupBatches:0}});
  book.publishPrompt({scope:'tool',name:'websearch',metadata:{enabled:true,terminate:false}});
  const conversation=book.createConversation({title:'Isolated Channel group',channel:'onebot',kind:'group',participantIds:['aiko'],
    channelTarget:{platform:'qq',accountId:'fixture-role-account',kind:'group',targetId:'fixture-group'}});
  function set(value){
    return book.setPermission({expectedVersion:book.getPermissions().version,characterId:'aiko',tool:'websearch',scope:'role',field:'group',value});
  }
  for(const check of checks){
    active=check;phase=0;
    if(check.label==='explicit-admins'){
      book.publishPrompt({scope:'tool',name:'websearch',metadata:{enabled:true,terminate:true}});
      set('admins');
    }
    if(check.label==='prompt-disabled-during-run')set(null);
    if(check.label==='unknown')book.publishPrompt({characterId:'aiko',scope:'tool',name:'websearch',metadata:{enabled:true}});
    const result=await bounded(book.ingestChannelEvent({conversationId:conversation.id,messageId:check.label,sender:{id:'fixture-member',name:'Fixture member'},text:'Search fixture',mentionIds:['aiko']}));
    assert.equal(failed.length,0,failed.join('; '));
    assert.equal(result.runs[0]?.status,'silent',result.runs[0]?.error);
    assert.equal(phase,2);
    assert.equal(upstreamCalls,check.calls);
    console.log('PASS '+check.label+' / upstream calls '+upstreamCalls);
  }
  assert.deepEqual(observed,checks.map(check=>check.label));
  assert.equal(requests,8);
  console.log('PASS '+JSON.stringify({runtimeVersion:health.version,pluginVersion:health.pluginVersion,requests,upstreamCalls}));
}finally{
  await bounded(book?.close());
  await bounded(runtime?.close());
  await search?.close();
  model.closeAllConnections();
  if(model.listening)await new Promise(resolve=>model.close(resolve));
  await rm(temporary,{recursive:true,force:true});
}
