import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {toolSchemas} from '../plugins/suna-dsh/index.mjs';

const aliases={websearch:'suna_webserach'};
const allNames=['websearch','webfetch','suna_webfetch','suna_websearch',...Object.values(aliases)];
const mounted=request=>allNames.filter(name=>Object.hasOwn(request.tools,name));
async function fixture(t,{services={},runner,channels}={}){
 const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-web-alias-')),requests=[],errors=[];
 const runtime={run:async request=>{requests.push(request);try{await runner?.(request);if(Object.keys(request.tools).includes('no_reply'))await request.tools.no_reply({});else await request.tools.send_message({content:'隔离验收'});return {};}catch(error){errors.push(error);throw error;}}};
 const book=createBookService({dataDir,runtime,toolServices:services,channels});book.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false},channelGroupScheduler:{enabled:false,directDebounceMs:0,followupBatches:0}});
 for(const name of Object.keys(aliases))book.publishPrompt({scope:'tool',name,metadata:{enabled:true,terminate:false}});
 t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});assert.equal(errors.length,0,errors.map(error=>error.stack).join('\n'));});
 const send=async()=>{const result=await book.sendMessage({conversationId:'welcome',text:'isolated Client web alias test'});assert.equal(result.runs[0].status,'silent',result.runs[0].error);return result;};
 const set=input=>book.setPermission({expectedVersion:book.getPermissions().version,characterId:'aiko',tool:'websearch',scope:'role',field:'local',value:'deny',...input});
 return {book,requests,send,set};
}

test('only exact new Client names are exposed, with old configuration and permission IDs retained',async t=>{
 const f=await fixture(t,{services:{websearch:async()=>({}),webfetch:async()=>({})}});
 for(const name of Object.keys(aliases))f.book.publishPrompt({characterId:'aiko',scope:'tool',name,content:'用户自定义前缀 '+name,metadata:{enabled:true,terminate:true}});
 await f.send();const request=f.requests[0];assert.deepEqual(mounted(request),Object.values(aliases));
 for(const [legacy,name]of Object.entries(aliases)){
  const definition=request.toolDefinitions.find(tool=>tool.name===name);assert(definition.description.startsWith('用户自定义前缀 '+legacy));assert.equal(definition.terminate,true);assert(request.terminalTools.includes(name));assert(!request.terminalTools.includes(legacy));
  assert.deepEqual(definition.parameters,toolSchemas[name].parameters);assert.deepEqual(toolSchemas[legacy].parameters,toolSchemas[name].parameters);
  const permissions=f.book.getPermissions();assert.equal(permissions.tools.find(tool=>tool.id===legacy).available,true);assert.equal(permissions.roleTools.find(role=>role.characterId==='aiko').tools.find(tool=>tool.id===legacy).available,true);assert(!permissions.tools.some(tool=>tool.id===name));
 }
 assert(!f.book.snapshot().capabilities.disabledTools.some(tool=>Object.values(aliases).includes(tool.name)));
});

test('missing service or cleared configuration has no Client aliases and no claimed native fallback',async t=>{
 let configured=false;const services={get websearch(){return configured?async()=>({results:[]}):undefined;},get webfetch(){return configured?async()=>({content:'synthetic'}):undefined;}};
 const f=await fixture(t,{services});await f.send();assert.deepEqual(mounted(f.requests.at(-1)),[]);assert.equal(f.book.getPermissions().tools.find(tool=>tool.id==='websearch').available,false);
 configured=true;await f.send();assert.deepEqual(mounted(f.requests.at(-1)),Object.values(aliases));configured=false;await f.send();assert.deepEqual(mounted(f.requests.at(-1)),[]);
 assert(allNames.every(name=>!f.book.snapshot().capabilities.tools.includes(name)));assert(!f.book.snapshot().capabilities.tools.some(name=>['web_search','web_fetch'].includes(name)));
});

test('legacy global and character metadata inherit independently and role DTO maps to new capabilities',async t=>{
 const f=await fixture(t,{services:{websearch:async()=>({}),webfetch:async()=>({})}});
 f.book.publishPrompt({scope:'tool',name:'websearch',metadata:{enabled:false}});f.book.publishPrompt({characterId:'aiko',scope:'tool',name:'webfetch',metadata:{enabled:false}});
 await f.send();assert.deepEqual(mounted(f.requests.at(-1)),[]);let permissions=f.book.getPermissions();assert.equal(permissions.tools.find(tool=>tool.id==='websearch').available,false);assert.equal(permissions.tools.find(tool=>tool.id==='webfetch'),undefined);assert(permissions.roleTools.find(role=>role.characterId==='aiko').tools.filter(tool=>Object.keys(aliases).includes(tool.id)).every(tool=>!tool.available));
 f.book.publishPrompt({characterId:'aiko',scope:'tool',name:'websearch',metadata:{enabled:true,terminate:false}});await f.send();assert.deepEqual(mounted(f.requests.at(-1)),['suna_webserach']);assert.equal(f.requests.at(-1).toolDefinitions.find(tool=>tool.name==='suna_webserach').terminate,false);
 permissions=f.book.getPermissions();assert.equal(permissions.roleTools.find(role=>role.characterId==='aiko').tools.find(tool=>tool.id==='websearch').available,true);assert.equal(permissions.tools.find(tool=>tool.id==='websearch').available,false);
});

test('legacy role and conversation denials guard both aliases without disabling ordinary replies',async t=>{
 for(const legacy of Object.keys(aliases)){
  let calls=0,allowed=false;const f=await fixture(t,{services:{[legacy]:async()=>{calls++;return {}; }},runner:async request=>{const operation=request.tools[aliases[legacy]],args=legacy==='websearch'?{query:'test'}:{url:'https://public.example/page'};if(allowed)await operation(args);else await assert.rejects(operation(args),{code:'permission.denied'});}});
  f.set({tool:legacy});await f.send();assert.equal(calls,0);f.set({tool:legacy,scope:'conversation',conversationId:'welcome',value:'allow'});allowed=true;await f.send();assert.equal(calls,1);
  f.set({tool:legacy,scope:'conversation',conversationId:'welcome',value:'deny'});allowed=false;await f.send();assert.equal(calls,1);assert(f.requests.every(request=>typeof request.tools.no_reply==='function'));
 }
});

test('legacy channel account and conversation policies use actual account and administrator identity',async t=>{
 let calls=0,allowed=false;const f=await fixture(t,{services:{websearch:async()=>{calls++;return {}; }},channels:{permissionStatus:()=>({ready:true,accountId:'effective-account'}),isAdministrator:({sender})=>sender.id==='real-admin'},runner:async request=>{if(allowed)await request.tools.suna_webserach({query:'x'});else await assert.rejects(request.tools.suna_webserach({query:'x'}),{code:'permission.denied'});}});
 const conv=f.book.createConversation({channel:'onebot',kind:'group',participantIds:['aiko'],channelTarget:{platform:'qq',accountId:'primary-account',kind:'group',targetId:'synthetic-group'}});
 let n=0;const incoming=sender=>f.book.ingestChannelEvent({conversationId:conv.id,messageId:'synthetic-'+n++,sender:{id:sender,name:'fixture'},text:'web test',mentionIds:['aiko']});
 f.set({field:'group',value:'deny'});await incoming('real-admin');assert.equal(calls,0);
 f.set({scope:'account',accountId:'effective-account',field:'group',value:'everyone'});allowed=true;await incoming('stranger');assert.equal(calls,1);
 f.set({scope:'conversation',conversationId:conv.id,field:'group',value:'deny'});allowed=false;await incoming('real-admin');assert.equal(calls,1);
 f.set({scope:'conversation',conversationId:conv.id,field:'group',value:null});allowed=true;await incoming('stranger');assert.equal(calls,2);
});

test('web tools inherit everyone independently in both Channel scopes and retain channel guards',async t=>{
 let calls=0,fetchCalls=0,ready=true,allowSearch=true;
 const f=await fixture(t,{services:{websearch:async()=>{calls++;return {results:[]};},webfetch:async()=>{fetchCalls++;return {content:'fixture'};}},
  channels:{permissionStatus:()=>({ready,accountId:'effective-account'}),isAdministrator:()=>false,send:async()=>({messageId:'fixture'})},
  runner:async request=>{
   const search=request.tools.suna_webserach({query:'fixture'});
   if(allowSearch)await search;else await assert.rejects(search,{code:'permission.denied'});
   assert.equal(request.tools.suna_webfetch,undefined);
  }});
 const group=f.book.createConversation({channel:'onebot',kind:'group',participantIds:['aiko'],channelTarget:{platform:'qq',accountId:'primary-account',kind:'group',targetId:'fixture-group'}});
 const direct=f.book.createConversation({channel:'onebot',kind:'direct',participantIds:['aiko'],channelTarget:{platform:'qq',accountId:'primary-account',kind:'private',targetId:'fixture-direct'}});
 let n=0;
 const incoming=conv=>f.book.ingestChannelEvent({conversationId:conv.id,messageId:'web-default-'+n++,sender:{id:'member',name:'fixture'},text:'fixture',mentionIds:['aiko']});
 await incoming(group);await incoming(direct);assert.equal(calls,2);
 const policy=f.book.getPermissions();
 assert.deepEqual(policy.tools.find(tool=>tool.id==='websearch').defaultPolicy,{local:'allow',group:'everyone',direct:'everyone'});
 assert(!policy.tools.some(tool=>tool.id==='webfetch'));
 assert.deepEqual(policy.records,[],'inherited defaults need no persisted migration');

 for(const field of ['group','direct'])f.set({field,value:'admins'});
 allowSearch=false;await incoming(group);await incoming(direct);assert.equal(calls,2);
 for(const field of ['group','direct'])f.set({field,value:null});
 ready=false;await incoming(group);assert.equal(calls,2,'administrator binding is still required');
 ready=true;allowSearch=true;await incoming(group);assert.equal(calls,3);assert.equal(fetchCalls,0);
});

test('metadata disabled after registration and restricted authority cannot reach Client adapters',async t=>{
 let f,calls=0;f=await fixture(t,{services:{websearch:async()=>{calls++;return {};},webfetch:async()=>{calls++;return {};}},runner:async request=>{
  f.book.publishPrompt({characterId:'aiko',scope:'tool',name:'websearch',metadata:{enabled:false}});await assert.rejects(request.tools.suna_webserach({query:'x'}),{code:'tool.disabled'});
  assert.equal(request.tools.suna_webfetch,undefined);
 }});await f.send();assert.equal(calls,0);
});

test('TTUF system runs cannot inherit owner authority through the new aliases',async t=>{
 let ran;const ready=new Promise(resolve=>ran=resolve);let calls=0;
 const f=await fixture(t,{services:{websearch:async()=>{calls++;return {};},webfetch:async()=>{calls++;return {};}},runner:async request=>{assert.equal(request.inputSource.kind,'suna-ttuf');for(const name of Object.values(aliases))await assert.rejects(request.tools[name]({query:'x',url:'https://public.example'}),{code:'permission.denied'});ran();}});
 await f.book.sendPluginTTM({pluginId:'suna-synthetic',characterId:'aiko',conversationId:'welcome',deliveryId:'new-web-alias-ttm',content:'test',mode:'queue'});await ready;assert.equal(calls,0);
});

test('Client search returns ordered bounded safe failures and externalizes full text',async t=>{
 const secret='synthetic-secret-must-never-enter-receipt';
 for(const [legacy,name]of Object.entries(aliases)){
  const attempts=[{provider:'tavily',ok:false,code:'SEARCH_AUTH_FAILED',raw:secret},{provider:'deepseek',ok:false,code:'SEARCH_BALANCE_REQUIRED',authorization:secret}];
  let failure=Object.assign(new Error(secret),{code:'SEARCH_BALANCE_REQUIRED',attempts,source:'tavily',apiKey:secret});const success={source:'deepseek',content:'unchanged',attempts:[{provider:'deepseek',ok:true}]};
  const f=await fixture(t,{services:{[legacy]:async()=>{if(failure)throw failure;return success;}},runner:async request=>{
   const operation=request.tools[name],args=legacy==='websearch'?{query:'test'}:{url:'https://public.example/'};
   assert.deepEqual(await operation(args),{ok:false,error:{code:'SEARCH_BALANCE_REQUIRED',message:'网页服务账户余额不足'},attempts:[{provider:'tavily',ok:false,code:'SEARCH_AUTH_FAILED'},{provider:'deepseek',ok:false,code:'SEARCH_BALANCE_REQUIRED'}],source:'deepseek'});
   failure=Object.assign(new Error(secret),{code:'SEARCH_DISABLED',attempts:[],source:'deepseek'});const empty=await operation(args);assert.equal(empty.error.code,'SEARCH_DISABLED');assert.deepEqual(empty.attempts,[]);assert(!Object.hasOwn(empty,'source'));assert(!JSON.stringify(empty).includes(secret));
   failure=undefined;const saved=await operation(args);assert(!JSON.stringify(saved).includes('unchanged'));assert.equal((await operation({path:saved.path})).text,'unchanged');
  }});
  f.book.setSettings({developerMode:true});await f.send();assert(!JSON.stringify(f.book.getLogs({limit:500})).includes(secret));
 }
});

test('unknown or malformed Client web errors keep the original throw contract',async t=>{
 const code='SEARCH_PROVIDER_FAILED',valid={provider:'deepseek',ok:false,code};
 const malformed=[new Error('ordinary unknown error'),Object.assign(new Error('known code without attempts'),{code}),
  Object.assign(new Error('unknown code'),{code:'UNREVIEWED_CODE',attempts:[]}),
  ...[[valid,valid,valid],[valid,valid],[{...valid,provider:'untrusted'}],[{...valid,ok:'false'}],[{...valid,code:'UNSAFE\nCODE'}],[{provider:'deepseek',ok:false}],new Array(1)].map(attempts=>Object.assign(new Error('invalid bounded contract'),{code,attempts})),
  Object.assign(new Error('accessor is not a receipt'),{code,attempts:[{get provider(){throw new Error('must not run');},ok:false,code}]})];
 for(const [legacy,name]of Object.entries(aliases)){
  let failure;const f=await fixture(t,{services:{[legacy]:async()=>{throw failure;}},runner:async request=>{for(const value of malformed){failure=value;await assert.rejects(request.tools[name]({query:'x',url:'https://public.example/'}),error=>error===value);}}});await f.send();
 }
});

test('Client search pages are scoped to the running search, retain Unicode and expire on completion',async t=>{
 let activePath,calls=0;
 const raw='汉🌊'.repeat(23000)+'尾部',url='https://example.org/';
 const f=await fixture(t,{services:{websearch:async()=>{calls++;return {results:[{title:'标题',url,snippet:'短摘要',content:raw}]};}},
  runner:async request=>{
   if(activePath)await assert.rejects(request.tools.suna_webserach({path:activePath}),{code:'WEB_FILE_UNKNOWN'});
   const found=await request.tools.suna_webserach({query:'资料'}),row=found.results[0];
   assert.equal(row.content,'短摘要');assert.equal(row.title,'标题');assert.equal(row.url,url);assert(!JSON.stringify(found).includes('尾部'));
   activePath=row.path;assert.equal(await readFile(activePath,'utf8'),raw);
   const page=await request.tools.suna_webserach({path:activePath,offset:45999,limit:2});
   assert.equal(page.text,'🌊尾');assert.equal(page.nextOffset,46001);
   assert.equal((await request.tools.suna_webserach({path:activePath,offset:page.nextOffset})).text,'部');
   await assert.rejects(request.tools.suna_webserach({path:activePath,query:'资料'}),{code:'WEB_FILE_ARGUMENTS'});
  }});
 await f.send();await assert.rejects(readFile(activePath),{code:'ENOENT'});await f.send();assert.equal(calls,2);
});

test('revoking a Client search grant removes issued files immediately and rejects late results',async t=>{
 let f,file;
 f=await fixture(t,{services:{websearch:async()=>({results:[{url:'https://example.org/',title:'页',content:'摘要',raw_content:'独立正文'}]})},
  runner:async request=>{
   file=(await request.tools.suna_webserach({query:'资料'})).results[0].path;
   assert.equal(await readFile(file,'utf8'),'独立正文');
   f.set({tool:'websearch',value:'deny'});
   await assert.rejects(readFile(file),{code:'ENOENT'});
   await assert.rejects(request.tools.suna_webserach({path:file}),{code:'permission.denied'});
  }});
 await f.send();
});
