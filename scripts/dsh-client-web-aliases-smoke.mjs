import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,stat,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {pathToFileURL} from 'node:url';

const root=path.resolve(import.meta.dirname,'..');
const dist=path.resolve(process.argv[2]??path.join(root,'runtime/dsh'));
const reportFile=path.resolve(process.argv[3]??path.join(root,'artifacts/dsh-client-web-aliases.json'));
const {createBookService}=await import(pathToFileURL(path.join(root,'src/core/book-service.mjs')));
const {createWebAccessService,TAVILY_SEARCH_ENDPOINT,DEEPSEEK_WEB_BASE_URL}=await import(pathToFileURL(path.join(root,'src/core/web-access.mjs')));
const {createDshRuntime}=await import(pathToFileURL(path.join(root,'src/runtime/dsh-runtime.mjs')));
async function scenario(which){
const child=which==='child',dir=await mkdtemp(path.join(os.tmpdir(),'suna-final-native-web-'));
const modelKey='isolated-model-only',profileKey='isolated-native-profile-only';
const page='https://fixture.example/official-article',searchUrl='https://fixture.example/index',snippet='来源摘要'.repeat(200)+'隔离摘要末尾',tail='来自原文第4152行',raw='第一页\n'+'普通段落内容\n'.repeat(4150)+tail;
const alias=['websearch','webfetch','web_search','suna_webfetch','suna_websearch'];
let n=0,parentN=0,searchPath,fetchPath,book,runtime,clientSearch,backendCount=0;
const events=[],errors=[],backend=[];
function stream(res,op){res.writeHead(200,{'content-type':'text/event-stream'});const frame=(d,why=null)=>res.write('data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta:d,finish_reason:why}]})+'\n\n');if(op){frame({role:'assistant',tool_calls:[{index:0,id:'call-'+events.length+'-'+parentN,type:'function',function:{name:op[0],arguments:JSON.stringify(op[1])}}]});frame({},'tool_calls');}else{frame({role:'assistant',content:'临时验证'});frame({},'stop');}res.end('data: [DONE]\n\n');}
const server=http.createServer(async(req,res)=>{try{
 const parts=[];for await(const c of req)parts.push(c);const body=JSON.parse(Buffer.concat(parts));
 if(req.url==='/client/tavily'||req.url==='/client/deepseek'){
  backend.push(req.url);const first=req.url.endsWith('tavily');assert.equal(req.headers.authorization,'Bearer '+(first?'isolated-tavily-key':'isolated-client-search-key'));assert.equal(body.query,'资料');
  res.writeHead(first?429:200,{'content-type':'application/json'});res.end(JSON.stringify(first?{}:{results:[{url:searchUrl,title:'隔离文献',snippet:'Client 服务商摘要',raw_content:snippet,date:null}]}));return;
 }
 if(req.url.startsWith('/harness/')){
  assert.equal(req.headers.authorization,'Bearer '+profileKey);backend.push(req.url);
  res.writeHead(200,{'content-type':'application/json'});
  if(req.url.endsWith('/search')){assert.equal(body.query,'资料');res.end(JSON.stringify({results:[{url:searchUrl,title:'隔离文献',snippet,date:null}]}));}
  else {assert.equal(req.url,'/harness/fetch');assert.equal(body.url,page);res.end(JSON.stringify({content:raw}));}
  return;
 }
 const names=body.tools?.map(x=>x.function.name)??[],history=JSON.stringify(body.messages);
 for(const key of [profileKey,'isolated-tavily-key','isolated-client-search-key'])assert(!JSON.stringify(body).includes(key));assert(!names.some(name=>alias.includes(name)));
 let op;
 if(child?names.includes('submit_task_result'):names.includes('send_message')){
  n++;const last=body.messages.filter(m=>m.role==='tool').at(-1);const wire=last?(typeof last.content==='string'?last.content:last.content.map(b=>b.text??'').join('')):'';
  let r;try{r=JSON.parse(wire);}catch{r=wire;}
  events.push({n,names:names.filter(i=>['suna_webserach','web_fetch','read','bash','submit_task_result'].includes(i)),keys:r&&typeof r==='object'?Object.keys(r):[],wireChars:history.length});
  assert(names.includes('suna_webserach')&&names.includes('web_fetch'));assert(names.includes('read'));assert(!names.includes('bash'));
  if(n===1)op=['suna_webserach',{query:'资料'}];
  else if(n===2){assert(!history.includes('隔离摘要末尾'));assert(r.results[0].url===searchUrl,wire.slice(0,800));searchPath=r.results[0].path;assert((await stat(searchPath)).isFile());op=['suna_webserach',{path:searchPath,offset:780,limit:80}];}
  else if(n===3){assert(wire.includes('隔离摘要末尾'),wire);op=['web_fetch',{url:page}];}
  else if(n===4){assert(!history.includes(tail)&&!history.includes('普通段落内容'));assert.deepEqual(Object.keys(r),['path']);fetchPath=r.path;assert.equal(await readFile(fetchPath,'utf8'),raw);
   op=child?['web_fetch',{path:fetchPath,offset:[...raw].length-100,limit:100}]:['read',{file_path:fetchPath,offset:4152,limit:1}];}
  else if(n===5){assert(wire.includes(tail),wire.slice(0,700));const fragment=child?{text:tail,sources:[searchUrl,page]}:{content:tail+' '+page,terminate:true};op=[child?'submit_task_result':'send_message',fragment];}
  else throw Error('unexpected step '+n+' last='+wire.slice(0,800));
 } else if(child&&names.includes('send_message')){
  parentN++;
  if(names.includes('start_task')&&parentN===1)op=['start_task',{prompt:'查阅来源并引用末段',callback_msg:'交付原文末段及链接'}];
  else if(names.includes('start_task'))op=['send_message',{content:'正在查询',terminate:true}];
  else {assert(history.includes(tail)&&history.includes(page));op=['send_message',{content:tail+' '+page,terminate:true}];}
 }stream(res,op);
}catch(e){errors.push(String(e.stack));if(!res.headersSent)res.writeHead(500);res.end('{}');}});
try{
 await new Promise((yes,no)=>server.once('error',no).listen(0,'127.0.0.1',yes));const endpoint='http://127.0.0.1:'+server.address().port;
 const dataDir=path.join(dir,'runtime'),profile=path.join(dataDir,'dsh-home/profiles/suna');await mkdir(profile,{recursive:true});
 await writeFile(path.join(profile,'cordis.patch.yml'),JSON.stringify([{id:'web',config:{searchProvider:'unconfigured-search-fixture',fetchProvider:'deepseek-fetch-api'}},{id:'web-deepseek-api',config:{apiKey:profileKey,baseURL:endpoint+'/harness'}}]));
 runtime=createDshRuntime({projectRoot:root,runtimeDir:dist,dataDir});await runtime.setModelConfig({provider:'fixture',model:'fixture',apiKey:modelKey,baseURL:endpoint+'/v1'});const health=await runtime.start();
 const native=await runtime.getNativeTools();await runtime.setNativeTools({expectedVersion:native.version,targetId:native.targetId,generation:native.generation,catalogRevision:native.catalogRevision,changes:['read','web_fetch'].map(n=>({id:'native:'+n,enabled:true}))});
 clientSearch=await createWebAccessService({dataDir:path.join(dir,'client-web'),fetchImpl:(url,options)=>{assert([TAVILY_SEARCH_ENDPOINT,DEEPSEEK_WEB_BASE_URL+'/search'].includes(url));return fetch(endpoint+(url===TAVILY_SEARCH_ENDPOINT?'/client/tavily':'/client/deepseek'),options);}});
 for(const [provider,key] of [['deepseek','isolated-client-search-key'],['tavily','isolated-tavily-key']])await clientSearch.updateSettings({operation:'search',action:'add',provider,apiKey:key,enabled:true,expectedVersion:clientSearch.status().version});
 await clientSearch.updateSettings({operation:'search',action:'reorder',order:['tavily','deepseek'],expectedVersion:clientSearch.status().version});
 const old=async()=>{backendCount++;throw Error('Obsolete Client web service used');};
 book=createBookService({runtime,dataDir:path.join(dir,'book'),toolServices:{websearch:clientSearch.search,webfetch:old}});book.setSettings({toneEnabled:false,developerMode:true,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false}});
 book.publishPrompt({scope:'tool',name:'websearch',metadata:{enabled:true,terminate:false}});
 const perm=await book.getRuntimePermission('aiko');await book.setRuntimePermission({characterId:'aiko',preset:'read-only',expectedVersion:perm.version,catalogRevision:perm.catalog.revision});
 await book.start();const result=await book.sendMessage({conversationId:'welcome',text:'使用网页工具阅读文章，引用具体位置。'});
 let visible;const end=Date.now()+25000;while(Date.now()<end){visible=book.snapshot().messages.find(m=>m.role==='assistant'&&m.text?.includes(tail)&&m.status==='delivered');if(visible||errors.length)break;await new Promise(r=>setTimeout(r,75));}
 assert.equal(errors.length,0,errors[0]);assert(visible,JSON.stringify(book.snapshot().runs.map(r=>[r.status,r.error])));assert(visible.text.includes(page));assert.equal(n,5);assert.equal(backendCount,0);
 assert.deepEqual(backend,['/client/tavily','/client/deepseek','/harness/fetch']);for(const file of [fetchPath,searchPath])await assert.rejects(stat(file),{code:'ENOENT'});
 return {ok:true,which,version:health.version,events,backend,backendCount,parentN};
}finally{await book?.close();await runtime?.close();await clientSearch?.close();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
}
const results=[];
try{
 for(const which of ['main','child'])results.push(await scenario(which));
}finally{
 await mkdir(path.dirname(reportFile),{recursive:true});
 await writeFile(reportFile,JSON.stringify({passed:results.length===2,results},null,2)+'\n');
}
console.log('PASS Client search and Harness fetch in main and delegated runs');
