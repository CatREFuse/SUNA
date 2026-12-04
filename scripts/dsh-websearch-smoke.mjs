// Actual application HTTP -> official DSH -> websearch -> local Tavily protocol
// fixture -> official DSH -> send_message/outbox. No paid model or search calls.
import http from 'node:http';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {createBookServer} from '../src/server.mjs';
import {TAVILY_SEARCH_ENDPOINT} from '../src/core/websearch.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),dataDir=await mkdtemp(path.join(os.tmpdir(),'sandbook-dsh-search-'));
const runtimeDir=path.resolve(process.argv[2]||path.join(root,'runtime/dsh')),reportPath=path.resolve(process.argv[3]||path.join(root,'artifacts/dsh-websearch-smoke.json'));
const sourceFiles=['src/server.mjs','src/core/book-service.mjs','src/core/web-access.mjs','plugins/suna-dsh/index.mjs'],sourceHashes={},sourceHashesAfter={},hash=value=>createHash('sha256').update(value).digest('hex');
const searchKey='tvly-local-dsh-integration-fixture-only',query='沙之书真实搜索链路验收',requests=[],searchCalls=[],receipts=[],checks=[],fixtureErrors=[];
let app,token,stage='unconfigured',holdSearch=false,failed,health;
const pass=name=>{checks.push({name,passed:true});console.log('PASS '+name);};
const upstream=http.createServer(async(req,res)=>{try{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=JSON.parse(Buffer.concat(chunks).toString());
  assert.equal(req.method,'POST');assert.equal(req.headers.authorization,'Bearer '+searchKey);assert.equal(body.query,query);assert.equal(body.include_raw_content,false);assert.equal(body.include_answer,false);assert.equal(body.max_results,5);
  searchCalls.push({stage,query:body.query});
  res.writeHead(200,{'content-type':'application/json'});
  if(holdSearch){res.flushHeaders();res.write('{"results":');return;}
  res.end(JSON.stringify({results:[{title:'已验证来源 '+searchKey,url:'https://example.invalid/verified-source',content:'本机 Tavily 协议响应摘要 '+searchKey,published_date:'2026-10-30'},{title:'不带日期的来源',url:'https://example.invalid/undated',content:'日期应为 null'},{title:'密钥URL应剔除',url:'https://example.invalid/?token='+searchKey,content:'不可进入模型'}]}));
}catch(error){fixtureErrors.push(error.message);if(!res.headersSent)res.writeHead(500);res.end('{}');}});
const model=http.createServer(async(req,res)=>{try{
  const chunks=[];for await(const part of req)chunks.push(part);const body=JSON.parse(Buffer.concat(chunks).toString());requests.push({stage,body});
  const names=body.tools?.map(tool=>tool.function.name)??[];
  res.writeHead(200,{'content-type':'text/event-stream'});
  const frame=(delta,finish_reason=null)=>res.write(`data: ${JSON.stringify({id:'search-'+requests.length,object:'chat.completion.chunk',created:1,model:'search-fixture',choices:[{index:0,delta,finish_reason}]})}\n\n`);
  if(!names.length){frame({role:'assistant',content:'Search protocol QA'});frame({},'stop');}
  else{
    let name,args;
    if(body.messages.at(-1)?.role==='tool'){
      let value=body.messages.at(-1).content;if(Array.isArray(value))value=value.map(block=>block.text??'').join('');value=JSON.parse(value);
      assert.equal(value.source,'tavily');assert.equal(value.query,query);assert.equal(value.results.length,2);assert.equal(value.results[0].published_date,'2026-10-30');assert.equal(value.results[1].published_date,null);assert.equal(JSON.stringify(value).includes(searchKey),false);receipts.push(value);
      name='send_message';args={content:`<dialog>搜索结果来自 ${value.results[0].url}：${value.results[0].content}</dialog>`};
    }else if(names.includes('suna_webserach')){name='suna_webserach';args={query};}
    else{name='send_message';args={content:`<dialog>搜索未开放边界：${stage}</dialog>`};}
    frame({role:'assistant',tool_calls:[{index:0,id:'call-'+requests.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]});frame({},'tool_calls');
  }
  res.end('data: [DONE]\n\n');
}catch(error){fixtureErrors.push(error.message);if(!res.headersSent)res.writeHead(500);res.end(JSON.stringify({error:{message:error.message}}));}});
async function listen(server){await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return `http://127.0.0.1:${server.address().port}`;}
async function call(route,body,method){const response=await fetch(app.url+'/api'+route,{method:method??(body===undefined?'GET':'POST'),headers:{'content-type':'application/json',...(token?{'x-sandbook-csrf':token}:{})},signal:AbortSignal.timeout(90000),...(body===undefined?{}:{body:JSON.stringify(body)})});const value=await response.json();assert(response.ok,JSON.stringify(value));return value;}
async function configure(action,values={}){const status=await call('/search/status');assert.equal(status.schemaVersion,4);return call('/search/settings',{operation:'search',action,...values,expectedVersion:status.version},'PATCH');}
async function waitFor(check){const deadline=Date.now()+12000;while(Date.now()<deadline){if(await check())return;await new Promise(resolve=>setTimeout(resolve,40));}throw Error('Timed out waiting for official DSH search');}
try{
  for(const file of sourceFiles)sourceHashes[file]=hash(await readFile(path.join(root,file)));
  const upstreamUrl=await listen(upstream),modelUrl=await listen(model);
  app=await createBookServer({projectRoot:root,dataDir,runtimeDir,port:0,searchTransport:(endpoint,options)=>{assert.equal(endpoint,TAVILY_SEARCH_ENDPOINT);assert.equal(options.redirect,'manual');return fetch(upstreamUrl+'/search',options);}});
  token=(await call('/bootstrap')).csrfToken;await call('/settings',{toneEnabled:false,developerMode:true,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false}});
  const providers=await call('/model-providers');const saved=await call('/model-providers/save',{id:'suna-search-fixture',name:'Isolated search fixture',kind:'api-key',models:[{id:'search-fixture'}],baseURL:modelUrl+'/v1',apiKey:'local-model-fixture-not-a-secret',expectedVersion:providers.version});await call('/model-providers/assignments',{assignments:{conversation:{providerId:'suna-search-fixture',modelId:'search-fixture',reasoningEffort:''}},expectedVersion:saved.version});
  assert.equal((await call('/search/status')).available,false);
  const unopened=await call('/conversations/welcome/messages',{text:'未配置搜索时的工具边界',requestId:'unconfigured-search'});assert.equal(unopened.runs[0].status,'completed',String(unopened.runs[0].code??'')+': '+String(unopened.runs[0].error??''));assert(requests.some(request=>request.stage==='unconfigured'&&request.body.tools?.length));assert(requests.filter(request=>request.stage==='unconfigured').every(request=>!request.body.tools?.some(tool=>tool.function.name==='suna_webserach')));assert.equal(searchCalls.length,0);pass('unconfigured search is absent from actual official DSH model tool definitions');
  health=await call('/runtime/status');stage='enabled';const configured=await configure('add',{provider:'tavily',apiKey:searchKey,enabled:true});assert.equal(configured.available,true);assert.equal(configured.fetchAvailable,false);assert.deepEqual(configured.operations.fetch.order,[]);assert.equal(JSON.stringify(configured).includes(searchKey),false);
  const completed=await call('/conversations/welcome/messages',{text:'请搜索并根据真实回执回答',requestId:'enabled-search'});assert.equal(completed.runs[0].status,'completed');assert.equal(searchCalls.length,1);assert.equal(receipts.length,1);
  const snapshot=await call('/snapshot'),sent=snapshot.messages.filter(message=>message.sender.type==='character').at(-1);assert.equal(sent.status,'delivered');assert(sent.text.includes('https://example.invalid/verified-source'));assert(sent.text.includes('[已隐藏]'));assert(snapshot.messageTasks.some(task=>task.published_message_ids.includes(sent.id)&&task.status==='completed'));pass('official DSH invokes real search service and consumes a bounded, redacted r601 receipt');pass('DSH follow-up send_message publishes search-backed content through durable outbox');
  stage='disabled';await configure('set-enabled',{enabled:false});await call('/conversations/welcome/messages',{text:'停用后不应挂载搜索',requestId:'disabled-search'});assert(requests.filter(request=>request.stage==='disabled').every(request=>!request.body.tools?.some(tool=>tool.function.name==='suna_webserach')));assert.equal(searchCalls.length,1);pass('disabling search removes it from the next actual model request');
  stage='cancelled';await configure('set-enabled',{enabled:true});holdSearch=true;const visibleBefore=(await call('/snapshot')).messages.filter(message=>message.sender.type==='character').length;
  const pending=call('/conversations/welcome/messages',{text:'取消正在读取的搜索响应',requestId:'cancel-search'});await waitFor(()=>searchCalls.length===2);await call('/conversations/welcome/cancel',{});await pending;await waitFor(async()=>(await call('/snapshot')).activity.length===0);assert.equal((await call('/snapshot')).messages.filter(message=>message.sender.type==='character').length,visibleBefore);assert.equal(receipts.length,1);pass('cancelling the real DSH turn aborts a streaming search with no late visible reply');
  for(const route of ['/search/status','/snapshot','/developer/diagnostics','/developer/logs'])assert.equal(JSON.stringify(await call(route)).includes(searchKey),false,route+' leaked search key');assert.equal(JSON.stringify(requests).includes(searchKey),false);assert.equal(fixtureErrors.length,0,fixtureErrors.join('\n'));
  await app.close();app=undefined;assert.equal((await readFile(path.join(dataDir,'logs/server.json'),'utf8')).includes(searchKey),false);assert.equal((await readFile(path.join(dataDir,'book/book.sqlite'))).includes(Buffer.from(searchKey)),false);pass('search credential stays out of model requests, receipts, HTTP diagnostics, logs and SQLite');
}catch(error){failed=error;console.error(error.message);}finally{
  if(app)await app.close();for(const server of [model,upstream]){server.closeAllConnections();if(server.listening)await new Promise(resolve=>server.close(resolve));}await rm(dataDir,{recursive:true,force:true});
  for(const file of sourceFiles)sourceHashesAfter[file]=hash(await readFile(path.join(root,file)));const sourceUnchangedDuringRun=JSON.stringify(sourceHashes)===JSON.stringify(sourceHashesAfter);if(!sourceUnchangedDuringRun)failed??=new Error('Source changed during the smoke test');
  await mkdir(path.dirname(reportPath),{recursive:true});await writeFile(reportPath,JSON.stringify({createdAt:new Date().toISOString(),packaged:false,configurationSchemaVersion:4,runtimeVersion:health?.version,pluginVersion:health?.pluginVersion,checks,passed:!failed,sourceHashes,sourceHashesAfter,sourceUnchangedDuringRun,modelRequests:requests.length,providerRequests:searchCalls.length,searchReceipts:receipts,ownedRuntimeStopped:true,temporaryDataRemoved:true,realProviderAccountsTested:false,externalCalls:false,evidence:'Actual app HTTP -> Core -> official bundled DSH -> production websearch service -> localhost Tavily protocol fixture -> official DSH -> send_message/outbox. Only model and search providers are local fixtures; no UI automation.',...(failed?{error:String(failed.message).replaceAll(searchKey,'[fixture-key]')}:{})},null,2));
}
if(failed)process.exitCode=1;else console.log('PASS '+checks.length+' official DSH websearch checks');
