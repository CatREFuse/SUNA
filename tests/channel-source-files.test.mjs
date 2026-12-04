import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile,rename,readdir,lstat,symlink,mkdir,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {createBookService} from '../src/core/book-service.mjs';
import {createChannelRouter} from '../src/server/channel-router.mjs';
import {createChannelSourceStore,messageSourcePage,messageSources} from '../src/server/channel-source-files.mjs';

async function temp(t){const root=await mkdtemp(path.join(tmpdir(),'suna-channel-source-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}
const zip=Buffer.from('504b0506000000000000000000000000000000000000','hex');

test('workspace copies are single-link, byte-identical and never delete replacements or symlink targets',async t=>{
  const root=await temp(t),store=createChannelSourceStore(root);
  const lease=store.save('aiko','../../origin.zip',zip);
  assert.equal(path.dirname(lease.path),path.join(await realpath(root),'workspaces/aiko'));
  assert.equal((await lstat(lease.path)).nlink,1);assert.deepEqual(await readFile(lease.path),zip);
  assert.throws(()=>store.save('../other','x',zip));const large=store.save('aiko','x',Buffer.alloc(32*1024*1024+1));assert.equal(large.size,32*1024*1024+1);large.dispose();
  const journal=path.join(root,'channel-source-leases'),[entry]=await readdir(journal);
  await rename(path.join(journal,entry),path.join(journal,entry.replace(/^\d+/,'99999999')));
  createChannelSourceStore(root);await assert.rejects(lstat(lease.path),{code:'ENOENT'});
  const next=store.save('aiko','x.zip',zip);await rm(next.path);await writeFile(next.path,'replacement');next.dispose();assert.equal(await readFile(next.path,'utf8'),'replacement');
  const outside=path.join(root,'other');await mkdir(outside);await symlink(outside,path.join(root,'workspaces','substituted'));assert.throws(()=>store.save('substituted','x',zip));
});

test('nested file and card references are bounded and retain only HTTP(S) public URLs',async()=>{
 const refs=await messageSources([{type:'forward',data:{id:'nested'}},{type:'json',data:{data:JSON.stringify({meta:{url:'https://public.example/book.zip'}})}},{type:'text',data:{text:'http://127.0.0.1/internal'}}],{query:async(action,params)=>{assert.equal(action,'get_forward_msg');assert.deepEqual(params,{message_id:'nested'});return {messages:[{message:[{type:'file',data:{file_id:'x',file_name:'../../paper.zip'}}]}]};}});
 assert.deepEqual(refs.map(r=>[r.type,r.name]),[['file','paper.zip'],['link','book.zip']]);
});

test('source cursor advances beyond sparse segments, nested forward nodes, links and per-page network quotas',async()=>{
 const files=Array.from({length:80},(_,i)=>({type:'file',data:{file_id:'f'+i,file_name:i+'.zip'}}));
 const empty=Array.from({length:520},()=>({type:'text',data:{text:''}}));
 const forwarded=Array.from({length:90},(_,i)=>({message:[{type:'file',data:{file_id:'n'+i,file_name:'n'+i}}]}));
 const entries=[...empty,...files,{type:'forward',data:{content:forwarded}},
   {type:'text',data:{text:Array.from({length:70},(_,i)=>'https://public.example/link'+i).join(' ')}},
   ...Array.from({length:12},(_,i)=>({type:'forward',data:{id:'batch'+i}}))];
 let cursor,emptyPages=0;const keys=new Set(),names=[];
 do{
   let queries=0;const result=await messageSourcePage(entries,{cursor,query:async(_,p)=>{assert.ok(++queries<=4);return {messages:[{message:[{type:'file',data:{file_id:p.message_id,file_name:p.message_id}}]}]};}});
   assert.ok(result.items.length<=32);if(!result.items.length)emptyPages++;
   for(const item of result.items){assert.ok(!keys.has(item.key));keys.add(item.key);names.push(item.name);}
   assert.notEqual(result.nextCursor,cursor??'initial');cursor=result.nextCursor;
 }while(cursor);
 assert.ok(emptyPages>=2);
 assert.deepEqual(names,[...files.map(x=>x.data.file_name),...forwarded.map(x=>x.message[0].data.file_name),...Array.from({length:70},(_,i)=>'link'+i),...Array.from({length:12},(_,i)=>'batch'+i)]);
 await assert.rejects(messageSourcePage(entries,{cursor:'0:1.-4'}),{code:'CHANNEL_SOURCE_UNAVAILABLE'});
});

test('historical QQ run tool enforces conversation, refreshes file, exposes same bytes and releases copy',async t=>{
 const root=await temp(t),calls=[];let book,router,copyPath,runnerError,wrong,origin,inside=false;
 class Host extends EventEmitter{
   listPlugins(){return [{id:'suna-napcat',platform:'qq',configSchema:{}}];}
   listConnections(){return [{accountId:'account',status:'connected'}];}
   async createConnection(){}async close(){}
   async execute(accountId,action,params){
     calls.push({accountId,action,params});
     const data=action==='get_msg'?{message_id:params.message_id,group_id:'12345',message_type:'group',user_id:'22222',message:[{type:'file',data:{file_id:'old-id',file_name:'../../archive.zip',file_size:zip.length,url:'https://public.example/expired'}}]}:{url:'https://public.example/current'};
     return {status:'ok',retcode:0,data};
   }
 }
 const host=new Host();
 book=createBookService({dataDir:path.join(root,'book'),runtime:{async run(request){try{
   const tool=request.tools.suna_channel_source;assert.ok(request.toolDefinitions.some(t=>t.name==='suna_channel_source'));
   assert.ok((await tool({})).recentMessageIds.includes(origin.id));
   await assert.rejects(tool({messageId:wrong.id}),{code:'CHANNEL_SOURCE_NOT_FOUND'});
   await assert.rejects(tool({messageId:origin.id,url:'https://other.example/'}),{code:'CHANNEL_SOURCE_INVALID'});
   const listed=await tool({messageId:origin.externalId});assert.equal(listed.sources[0].name,'archive.zip');
   assert.ok(!JSON.stringify(listed).includes('public.example'));const result=await tool({messageId:origin.id,ref:listed.sources[0].ref});
   copyPath=result.path;assert.equal(path.dirname(copyPath),await realpath(request.workspace));
   assert.deepEqual(await readFile(copyPath),zip);assert.equal(result.sha256,createHash('sha256').update(zip).digest('hex'));inside=true;
   request.onAuthorityRestricted();await assert.rejects(lstat(copyPath),{code:'ENOENT'});await assert.rejects(tool({messageId:origin.id}),{code:'permission.denied'});
   await request.tools.no_reply({reason:'test'});return {};
 }catch(e){runnerError=e;throw e;}}},channels:{channelSource:input=>router.channelSource(input),permissionStatus:()=>({ready:true,accountId:'account'}),canReply:()=>true}});
 router=await createChannelRouter({dataDir:root,book,host,changed(){},log(){},sourceDownload:async url=>{if(url.endsWith('expired'))throw Error('expired');assert.equal(url,'https://public.example/current');return {data:Buffer.from(zip)};}});
 t.after(async()=>{await router.close();await book.close();});
 await router.create({accountId:'account',pluginId:'suna-napcat'});book.setSettings({developerMode:true,groupScheduler:{enabled:false},channelGroupScheduler:{enabled:false,directDebounceMs:0,followupBatches:0}});
 const conv=id=>book.createConversation({kind:'group',participantIds:['aiko'],channel:'onebot',channelTarget:{platform:'qq',kind:'group',accountId:'account',externalTargetId:id,targetId:'qq:group:'+id}});
 const first=conv('12345'),other=conv('54321');
 const ingest=(conv,messageId,dispatch=false)=>book.ingestChannelEvent({conversationId:conv.id,messageId,text:dispatch?'please read':'[文件]',sender:{id:'22222'},mentionIds:dispatch?['aiko']:[],dispatch});
 wrong=(await ingest(other,'999')).message;origin=(await ingest(first,'123')).message;
 await ingest(first,'456',true);if(runnerError)throw runnerError;assert.ok(inside);
 assert.equal(calls.filter(c=>c.action==='get_group_file_url').length,1);
 assert.deepEqual(calls.at(-1).params,{file_id:'old-id',group_id:'12345'});
});

test('bound private message sources support public file links, vanished history, size checks and cancelled lookups',async t=>{
 const root=await temp(t);let response,allowed=true;
 const target={platform:'qq',kind:'private',externalTargetId:'22222',accountId:'account'};
 const message={id:'message',externalId:'123',sender:{type:'human',id:'22222'},conversationId:'conv',admissionAccountId:'account',text:'[文件]'};
 const conversation={id:'conv',channelTarget:target};
 const zipURL='https://public.example/source.zip';
 const actions=[];
 class Host extends EventEmitter{
   listPlugins(){return [{id:'suna-napcat',platform:'qq',configSchema:{}}];}
   listConnections(){return [{accountId:'account',status:'connected'}];}
   async createConnection(){}async close(){}
   async execute(account,action,params){
     actions.push({action,params});return {status:'ok',retcode:0,data:action==='get_msg'?response:{url:zipURL}};
   }
 }
 const book={snapshot:()=>({characters:[{id:'aiko'}],conversations:[],messages:[]})};
 let networkCalls=0;
 const router=await createChannelRouter({dataDir:root,host:new Host(),book,changed(){},log(){},sourceDownload:async url=>{assert.equal(url,zipURL);networkCalls++;return {data:Buffer.from(zip)};}});
 t.after(()=>router.close());await router.create({accountId:'account',pluginId:'suna-napcat'});
 const req={message,conversation,characterId:'aiko',signal:new AbortController().signal,assertCurrent:()=>assert.ok(allowed)};
 const source={type:'file',data:{file_id:'original',file_name:'report.zip',file_size:zip.length}};
 const [{url,...stored}]=await messageSources([source]);const storedFiles=[stored];
 response=null;const missing=await router.channelSource({...req,storedFiles});assert.equal(missing.sources[0].ref,stored.key);
 const copy=await router.channelSource({...req,storedFiles,ref:stored.key});assert.deepEqual(await readFile(copy.path),zip);copy.dispose();assert.deepEqual(actions.at(-1),{action:'get_private_file_url',params:{file_id:'original'}});
 response={message_id:'123',user_id:'22222',message_type:'private',message:[{type:'text',data:{text:zipURL}}]};
 const links=await router.channelSource(req);const linked=await router.channelSource({...req,ref:links.sources[0].ref});assert.deepEqual(await readFile(linked.path),zip);linked.dispose();
 response.message=[...Array.from({length:510},()=>({type:'text',data:{text:'x'}})),...Array.from({length:76},(_,i)=>({...source,data:{...source.data,file_id:'file'+i,file_name:i+'.zip'}}))];
 let cursor,refs=[];do{const page=await router.channelSource({...req,cursor});refs.push(...page.sources);cursor=page.nextCursor;}while(cursor);
 assert.equal(refs.length,76);const late=await router.channelSource({...req,ref:refs.at(-1).ref});assert.deepEqual(await readFile(late.path),zip);late.dispose();
 assert.deepEqual(actions.at(-1),{action:'get_private_file_url',params:{file_id:'file75'}});
 response={...response,user_id:'99999'};await assert.rejects(router.channelSource({...req,ref:stored.key,storedFiles}),{code:'CHANNEL_SOURCE_UNAVAILABLE'});
 response=null;await assert.rejects(router.channelSource({...req,storedFiles:[{...stored,size:zip.length+1}],ref:stored.key}),{code:'CHANNEL_SOURCE_INCOMPLETE'});
 await assert.rejects(router.channelSource({...req,storedFiles:[{...stored,size:32*1024*1024+1}],ref:stored.key}),{code:'CHANNEL_SOURCE_INCOMPLETE'});const prior=networkCalls;
 await assert.rejects(router.channelSource({...req,signal:AbortSignal.abort()}));allowed=false;await assert.rejects(router.channelSource(req));assert.equal(networkCalls,prior);
});

test('a slash UUID stays stable across signed group-file URLs and uses the reading role’s verified message alias',async t=>{
 const root=await temp(t),id='/12345678-1234-5678-abcd-0123456789ab',actions=[];
 let revision=0;
 class Host extends EventEmitter{
  listPlugins(){return [{id:'suna-napcat',platform:'qq',configSchema:{}}];}
  listConnections(){return ['first','second'].map(accountId=>({accountId,status:'connected'}));}
  async createConnection(){} async close(){}
  async execute(accountId,action,params){
   actions.push({accountId,action,params});
   if(action==='get_group_file_url')return {status:'ok',retcode:0,data:{url:'https://public.example/current'}};
   assert.equal(action,'get_msg');
   return {status:'ok',retcode:0,data:{message_id:params.message_id,group_id:'12345',message_type:'group',user_id:'22222',message:[
    {type:'file',data:{file_id:id,file:'测试 图.png',file_size:zip.length,url:'https://public.example/file?ticket='+ ++revision}}]}};
  }
 }
 const book={snapshot:()=>({characters:[{id:'aiko'},{id:'other'}],conversations:[],messages:[]})};
 const router=await createChannelRouter({dataDir:root,host:new Host(),book,changed(){},log(){},sourceDownload:async url=>{
  if(url!=='https://public.example/current')throw Error('expired');return {data:Buffer.from(zip)};
 }});
 t.after(()=>router.close());
 await router.create({accountId:'first',pluginId:'suna-napcat',characterId:'other'});
 await router.create({accountId:'second',pluginId:'suna-napcat',characterId:'aiko'});
 const req={message:{id:'message',conversationId:'conv',admissionAccountId:'first',externalId:'before',channelExternalIds:{first:'before',second:'after'},sender:{type:'human',id:'22222'}},conversation:{id:'conv',channelTarget:{kind:'group',platform:'qq',accountId:'first',externalTargetId:'12345'}},characterId:'aiko',signal:new AbortController().signal,assertCurrent(){}};
 const first=await router.channelSource(req),second=await router.channelSource(req);
 assert.deepEqual(first,second);assert.equal(first.sources[0].name,'测试 图.png');assert(!JSON.stringify(first).includes('ticket'));
 const file=await router.channelSource({...req,ref:first.sources[0].ref});
 try{assert.deepEqual(await readFile(file.path),zip);}finally{file.dispose();}
 assert(actions.every(a=>a.accountId==='second'));
 assert(actions.filter(a=>a.action==='get_msg').every(a=>a.params.message_id==='after'));
 assert.deepEqual(actions.at(-1).params,{group_id:'12345',file_id:id});
 for(const forged of ['/etc/passwd','/../x','file:///tmp/pic','/a/b'])assert.deepEqual(await messageSources([{type:'file',data:{file_id:forged}}]),[]);
});
