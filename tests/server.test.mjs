import {acceptGroupDecision} from './group-decision-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,mkdir,writeFile,readFile,stat,rm,symlink } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createBookServer } from '../src/server.mjs';

class TestChannels extends EventEmitter {
  constructor(){super();this.records=new Map();this.calls=[];this.plugins=[{id:'test-channel',name:'测试协议',version:'1',platform:'test',configSchema:{endpoint:{type:'string',default:'http://localhost'},token:{type:'secret',required:true}},capabilities:['private','group','login-qr','webhook']}];}
  async init(){return this.plugins;}listPlugins(){return this.plugins;}listConnections(){return [...this.records.values()].map(r=>({accountId:r.accountId,pluginId:r.pluginId,status:r.status,detail:''}));}
  async createConnection(input){if(this.records.has(input.accountId))throw Error('exists');this.records.set(input.accountId,{...input,status:'disconnected'});return input;}
  async connect(id){this.records.get(id).status='connected';this.emit('status',{});return this.listConnections().find(r=>r.accountId===id);}
  async disconnect(id){this.records.get(id).status='disconnected';}async removeConnection(id){this.records.delete(id);}
  async execute(id,action,params){this.calls.push({id,action,params});if(action==='get_login_info')return {status:'ok',retcode:0,data:{user_id:`bot-${id}`}};if(action==='send_msg')return {status:'ok',retcode:0,data:{message_id:'receipt',accepted:true}};return {status:'ok',retcode:0,data:{}};}
  async getLoginQr(){return {qrContent:'test-only-qr',session:{id:'qr-session'}};}async pollLogin(id,options){assert.equal(options.id,'qr-session');return {status:'confirmed'};}
  async handleWebhook(id,request){return request.headers.authorization==='Bearer correct'?{status:200,body:{accepted:true}}:{status:401,body:{}};}
  async importPlugin(){throw Error('invalid test plugin');}async close(){}
}
function makeRuntime(){let status='stopped',model={model:'isolated-fixture'};const requests=[];return {requests,async health(){return {ok:status==='running',status,mode:'bundled',modelConfigured:!!model.model};},async start(){status='running';return this.health();},async stop(){status='stopped';},async getModelConfig(){return {...model,apiKey:undefined,hasApiKey:!!model.apiKey};},async setModelConfig(value){model={...model,...value};return this.getModelConfig();},async checkUpdate(){return {current:'1',latest:'2',available:true};},async openGui(){return 'http://127.0.0.1:39999/';},async run(request){requests.push(request);await request.tools.no_reply({reason:'测试不向外部发送'});return {sessionId:'test'};}};}
async function fixture(t,{workerClient}={}){const root=await mkdtemp(path.join(tmpdir(),'book-server-'));await mkdir(path.join(root,'dist'));await writeFile(path.join(root,'dist/index.html'),'<!doctype html><title>沙之书</title>');await writeFile(path.join(root,'package.json'),JSON.stringify({name:'isolated-http-test',version:'9.8.7-test.1'}));const channels=new TestChannels(),runtime=makeRuntime();const app=await createBookServer({projectRoot:root,dataDir:path.join(root,'data'),port:0,runtime,channelHost:channels,...(workerClient?{workerClient}:{})});t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true});});const bootstrap=await (await fetch(app.url+'/api/bootstrap')).json();async function request(url,body,method){const res=await fetch(app.url+'/api'+url,{method:method??(body===undefined?'GET':'POST'),headers:{'content-type':'application/json','x-sandbook-csrf':bootstrap.csrfToken},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:res.status,body:await res.json()};}return {app,request,root,channels,runtime,csrf:bootstrap.csrfToken,bootstrap};}
async function eventually(check){for(let i=0;i<100;i++){if(await check())return;await new Promise(r=>setTimeout(r,10));}assert.fail('state did not settle');}

test('server rejects cross-site, rebinding and tokenless writes; permits only loopback binding',async t=>{
  const {app,request,bootstrap}=await fixture(t);assert.equal(bootstrap.version,'9.8.7-test.1');let res=await fetch(app.url+'/api/characters',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'not permitted'})});assert.equal(res.status,403);
  for(const target of ['/api/bootstrap','/api/snapshot']){res=await fetch(app.url+target,{headers:{origin:'https://evil.example'}});assert.equal(res.status,403);res=await fetch(app.url+target,{headers:{'sec-fetch-site':'cross-site'}});assert.equal(res.status,403);}
  const reboundStatus=await new Promise((resolve,reject)=>{const req=http.get(app.url+'/api/snapshot',{headers:{host:'evil.example'}},response=>{response.resume();resolve(response.statusCode);});req.on('error',reject);});assert.equal(reboundStatus,403);assert.equal((await request('/snapshot')).body.characters.length,1);assert.equal((await request('/characters',{name:'允许'})).status,200);
  await assert.rejects(createBookServer({host:'0.0.0.0'}),/127\.0\.0\.1/);
});

test('HTTP conversation, prompt and settings routes preserve validation and version conflict behavior',async t=>{
  const {request}=await fixture(t);const person=(await request('/characters',{name:'小舟'})).body;const conv=(await request('/conversations',{title:'共读',participantIds:[person.id]})).body;
  assert.equal((await request(`/conversations/${conv.id}/participants`,{ids:['aiko']})).body.kind,'group');assert.equal((await request(`/characters/${person.id}`,{persona:'新的人格',expectedVersion:person.version},'PATCH')).status,200);assert.equal((await request(`/characters/${person.id}`,{persona:'旧覆盖',expectedVersion:person.version},'PATCH')).status,409);
  assert.equal((await request('/prompts/draft',{characterId:person.id,content:'你好 {{character_name}}'})).status,200);assert.equal((await request('/prompts/publish',{characterId:person.id})).status,200);assert.equal((await request('/prompts/preview',{characterId:person.id})).body.text,'你好 小舟');assert.equal((await request('/prompts/history',{characterId:person.id})).body.length,1);
  assert.equal((await request('/settings',{theme:'dark'},'PATCH')).body.theme,'dark');const result=await request('/conversations/welcome/messages',{text:'测试消息',requestId:'server-test'});assert.equal(result.body.runs[0].status,'silent');assert.equal((await request('/snapshot')).body.messages[0].text,'测试消息');
});

test('developer APIs enforce mode and expose isolated tests only after explicit enable',async t=>{
  const {request}=await fixture(t);assert.equal((await request('/developer/logs')).status,403);assert.equal((await request('/developer/tests',{})).status,403);await request('/settings',{developerMode:true},'PATCH');const session=(await request('/developer/tests',{characterId:'aiko'})).body;const run=(await request(`/developer/tests/${session.id}/run`,{input:'隔离测试'})).body;assert.equal(run.status,'completed');assert.equal((await request('/snapshot')).body.messages.length,0);assert.ok(Array.isArray((await request('/developer/logs')).body));assert.equal((await request(`/developer/tests/${session.id}`)).body.runs.length,1);
  await request('/settings',{developerMode:false},'PATCH');assert.equal((await request(`/developer/tests/${session.id}`)).status,403);assert.equal((await request('/developer/diagnostics')).status,403);
});

test('HTTP prompt metadata, publish conflicts and checkpoint lifecycle preserve draft boundaries',async t=>{
  const {request}=await fixture(t),key={scope:'worker',name:'env_update'};
  const original=(await request('/snapshot')).body.prompts.find(p=>p.scope===key.scope&&p.name===key.name);
  const draft=(await request('/prompts/draft',{...key,content:original.content,metadata:{model:'http-worker-route',enabled:false}})).body;
  assert.equal(draft.metadata.enabled,true);assert.equal(draft.draftMetadata.model,'http-worker-route');
  const before=(await request('/prompts/export')).body;
  const cp=(await request('/prompts/checkpoints',{...key,label:'未发布的路由现场',expectedVersion:draft.version})).body;
  assert.equal(cp.metadata.model,'http-worker-route');assert.equal(cp.content,original.content);
  const after=(await request('/prompts/export')).body;
  assert.equal(after.revision,before.revision);assert.deepEqual(after.prompts,before.prompts);
  assert.equal((await request(`/prompts/checkpoints/${cp.id}`)).body.label,'未发布的路由现场');
  const renamed=(await request(`/prompts/checkpoints/${cp.id}`,{label:'路由快照',expectedVersion:cp.version},'PATCH')).body;
  assert.equal(renamed.label,'路由快照');assert.equal((await request(`/prompts/checkpoints/${cp.id}`,{label:'过期',expectedVersion:cp.version},'PATCH')).status,409);
  await request('/prompts/draft',{...key,metadata:{model:'newer-route',enabled:false}});
  assert.equal((await request('/prompts/publish',{...key,expectedVersion:draft.version})).status,409);
  const head=(await request('/snapshot')).body.prompts.find(p=>p.scope===key.scope&&p.name===key.name);
  const published=(await request('/prompts/publish',{...key,expectedVersion:head.version})).body;
  assert.equal(published.metadata.model,'newer-route');assert.equal(published.metadata.enabled,false);
  assert.equal((await request(`/prompts/checkpoints/${cp.id}?expectedVersion=${renamed.version}`,undefined,'DELETE')).status,200);
  assert.equal((await request(`/prompts/checkpoints/${cp.id}`)).status,404);
});

test('channel accounts persist privately, redact secrets and keep QR session state',async t=>{
  const {request,root}=await fixture(t);const result=await request('/channels/accounts',{pluginId:'test-channel',accountId:'one',characterId:'aiko',config:{token:'sensitive-value'}});assert.equal(result.status,200);assert.equal(result.body.config.token,undefined);
  const listing=(await request('/channels')).body;assert.equal(listing.connections[0].configuredSecrets[0],'token');assert.match(listing.connections[0].webhookUrl,/one\/webhook$/);assert.doesNotMatch(JSON.stringify(listing),/sensitive-value/);const saved=path.join(root,'data/channels/accounts.json');assert.equal((await stat(saved)).mode&0o777,0o600);assert.equal(JSON.parse(await readFile(saved,'utf8')).accounts[0].config.token,'sensitive-value');
  await request('/channels/accounts/one',{config:{endpoint:'http://new.local'}},'PATCH');assert.equal(JSON.parse(await readFile(saved,'utf8')).accounts[0].config.token,'sensitive-value');assert.equal((await request('/channels/accounts/one/qr',{})).body.qrContent,'test-only-qr');const loggedIn=(await request('/channels/accounts/one/poll',{})).body;assert.equal(loggedIn.status,'connected');assert.equal(loggedIn.connectionStatus,'connected');
});

test('multiple account receptions merge one group but each character consumes the event once',async t=>{
  const {app,request,channels,runtime}=await fixture(t,{workerClient:acceptGroupDecision()});const person=(await request('/characters',{name:'另一位'})).body;await request('/settings',{channelGroupScheduler:{enabled:true,idleMs:15}},'PATCH');await request('/channels/accounts',{pluginId:'test-channel',accountId:'one',characterId:'aiko',config:{token:'one-secret'}});await request('/channels/accounts',{pluginId:'test-channel',accountId:'two',characterId:person.id,config:{token:'two-secret'}});
  const event={post_type:'message',message_type:'group',self_id:'bot-one',group_id:'group',user_id:'human',message_id:'shared',message:[{type:'text',data:{text:'同一条消息'}}],sender:{nickname:'朋友'}};
  await app.channelRouter.connect('one');await app.channelRouter.connect('two');
  await app.channelRouter.incoming({accountId:'one',pluginId:'test-channel',event:{...event,message_id:'initial-disabled'}});
  const initial=(await request('/snapshot')).body.conversations.find(c=>c.channel==='onebot');assert.equal(initial.replyEnabled,false);assert.equal(runtime.requests.length,0);
  assert.equal((await request(`/conversations/${initial.id}`,{replyEnabled:true,scheduler:{enabled:true},expectedVersion:initial.version},'PATCH')).status,200);
  await app.channelRouter.incoming({accountId:'one',pluginId:'test-channel',event:{...event,message_id:'initial-disabled'}});assert.equal(runtime.requests.length,0,'switching on does not replay the disabled arrival');
  await app.channelRouter.incoming({accountId:'one',pluginId:'test-channel',event});await app.channelRouter.incoming({accountId:'two',pluginId:'test-channel',event:{...event,self_id:'bot-two'}});await eventually(()=>runtime.requests.length===2);
  await app.channelRouter.incoming({accountId:'two',pluginId:'test-channel',event:{...event,self_id:'bot-two'}});await new Promise(r=>setTimeout(r,30));assert.equal(runtime.requests.length,2,'duplicate source does not create duplicate per-role runs');
  const snapshot=(await request('/snapshot')).body,groups=snapshot.conversations.filter(c=>c.channel==='onebot');assert.equal(groups.length,1);assert.deepEqual(new Set(groups[0].participantIds),new Set(['aiko',person.id]));assert.equal(snapshot.messages.filter(m=>m.externalId==='shared').length,1);assert.deepEqual(new Set(runtime.requests.map(r=>r.character.id)),new Set(['aiko',person.id]));assert.equal(channels.calls.filter(c=>c.action==='send_msg').length,0);
});

test('private Channel routes retain their original account and role instead of falling back or turning into a group',async t=>{
  const {app,request,channels}=await fixture(t);const other=(await request('/characters',{name:'新绑定角色'})).body;
  for(const accountId of ['one','two'])await request('/channels/accounts',{pluginId:'test-channel',accountId,characterId:'aiko',config:{token:`${accountId}-secret`}});
  const event={post_type:'message',message_type:'private',self_id:'bot-one',user_id:'same-user',message_id:'first',message:[{type:'text',data:{text:'原角色私聊'}}],sender:{nickname:'朋友'}};
  await app.channelRouter.incoming({accountId:'one',pluginId:'test-channel',event});
  const original=app.book.snapshot().conversations.find(c=>c.channel==='onebot');assert.equal(original.kind,'direct');
  await app.channelRouter.incoming({accountId:'two',pluginId:'test-channel',event:{...event,self_id:'bot-two',message_id:'second'}});
  assert.equal(app.book.snapshot().conversations.filter(c=>c.channel==='onebot').length,2);
  await request('/channels/accounts/one',{characterId:other.id},'PATCH');
  await app.channelRouter.incoming({accountId:'one',pluginId:'test-channel',event:{...event,message_id:'rebound',message:[{type:'text',data:{text:'新角色独立私聊'}}]}});
  const snapshot=app.book.snapshot(),originalAfter=snapshot.conversations.find(c=>c.id===original.id),rebound=snapshot.conversations.find(c=>c.channel==='onebot'&&c.participantIds.includes(other.id));
  assert.equal(originalAfter.kind,'direct');assert.deepEqual(originalAfter.participantIds,['aiko']);assert.notEqual(rebound.id,original.id);assert.equal(rebound.kind,'direct');assert.deepEqual(rebound.participantIds,[other.id]);
  const before=channels.calls.length;
  await assert.rejects(app.channelRouter.send({conversation:originalAfter,character:snapshot.characters.find(c=>c.id==='aiko'),message:{text:'不得改用two账号发送'}}),{code:'CHANNEL_ROUTE_UNAVAILABLE'});
  assert.equal(channels.calls.length,before);
});

test('conversation display projects actual participants and Channel account/peer/group metadata without settings secrets',async t=>{
  const {app,request}=await fixture(t);const token='display-metadata-secret';await request('/channels/accounts',{pluginId:'test-channel',accountId:'actual-account',characterId:'aiko',config:{token}});await app.channelRouter.connect('actual-account');
  const base={post_type:'message',self_id:'actual-bot',user_id:'actual-peer',sender:{nickname:'真实朋友'},message:[{type:'text',data:{text:'最近一条实际消息'}}]};
  await app.channelRouter.incoming({accountId:'actual-account',pluginId:'test-channel',event:{...base,message_type:'private',message_id:'display-private'}});
  await app.channelRouter.incoming({accountId:'actual-account',pluginId:'test-channel',event:{...base,message_type:'group',group_id:'actual-group',group_name:`真实群 ${token}`,message_id:'display-group'}});
  const snapshot=(await request('/snapshot')).body,privateConv=snapshot.conversations.find(c=>c.channel==='onebot'&&c.kind==='direct'),group=snapshot.conversations.find(c=>c.channel==='onebot'&&c.kind==='group');
  assert.deepEqual(privateConv.display.participantNames,['助手']);assert.equal(privateConv.display.preview,'最近一条实际消息');assert.equal(privateConv.display.lastMessageAt,privateConv.lastMessageAt);
  assert.deepEqual(privateConv.display.channel,{platform:'test',accountId:'actual-account',accountLabel:'渠道账号',selfId:'actual-bot',peerId:'actual-peer',peerName:'真实朋友'});
  assert.equal(group.display.channel.groupId,'actual-group');assert.equal(group.display.channel.groupName,'真实群 [已隐藏]');
  assert.equal('peerId'in group.display.channel,false);assert.doesNotMatch(JSON.stringify(snapshot.conversations.map(c=>c.display)),/display-metadata-secret|config|password|authorization/);
  app.book.updateCharacter('aiko',{name:'助手新名字'});assert.deepEqual((await request('/snapshot')).body.conversations.find(c=>c.id===privateConv.id).display.participantNames,['助手新名字']);
});

test('static files reject links outside dist and native file imports require native proof',async t=>{
  const {app,request,root}=await fixture(t);await writeFile(path.join(root,'secret.txt'),'private');await symlink(path.join(root,'secret.txt'),path.join(root,'dist/leak.txt'));let res=await fetch(app.url+'/leak.txt');assert.equal(res.status,403);res=await fetch(app.url+'/');assert.equal(res.status,200);assert.match(res.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  assert.equal((await request('/assets/import',{path:path.join(root,'secret.txt')})).status,403);assert.equal((await request('/runtime/install-plugin',{dshHome:root,executable:'/bin/sh',cliPath:'anything'})).status,403);
});

test('SSE publishes changes and updates contract exposes display aliases',async t=>{
  const {app,request}=await fixture(t);const abort=new AbortController(),response=await fetch(app.url+'/api/events',{signal:abort.signal}),reader=response.body.getReader();const first=await reader.read();assert.match(new TextDecoder().decode(first.value),/connected/);await request('/characters',{name:'事件角色'});const event=await reader.read();assert.match(new TextDecoder().decode(event.value),/changed/);await reader.cancel();abort.abort();const updates=(await request('/runtime/updates')).body;assert.equal(updates.updateAvailable,true);assert.equal(updates.latestVersion,'2');
});

test('connected accounts restore their receiving connection after restart and explicit disconnect disables restoration',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'book-reconnect-'));let first,second;const setup=()=>({projectRoot:root,dataDir:path.join(root,'data'),port:0,runtime:makeRuntime(),channelHost:new TestChannels()});t.after(async()=>{await first?.close();await second?.close();await rm(root,{recursive:true,force:true});});
  first=await createBookServer(setup());await first.channelRouter.create({pluginId:'test-channel',accountId:'restore',characterId:'aiko',config:{token:'restored-secret'}});await first.channelRouter.connect('restore');await first.close();second=await createBookServer(setup());await eventually(()=>second.channelRouter.list().connections[0]?.status==='connected');assert.equal(second.channelRouter.list().connections[0].autoConnect,true);await second.channelRouter.disconnect('restore');assert.equal(second.channelRouter.list().connections[0].autoConnect,false);assert.equal(JSON.parse(await readFile(path.join(root,'data/channels/accounts.json'),'utf8')).accounts[0].autoConnect,false);
});

test('server shutdown blocks uploads and late channel ingress, awaits runtime close and shares its completion',async t=>{
  const {app,runtime,channels,csrf,root}=await fixture(t);let finishRuntime,closingRuntime=false;const blocked=new Promise(resolve=>finishRuntime=resolve);runtime.close=async()=>{closingRuntime=true;await blocked;};
  await app.channelRouter.create({pluginId:'test-channel',accountId:'shutdown',characterId:'aiko',config:{token:'shutdown-secret'}});
  const inbound=app.channelRouter.incoming({accountId:'shutdown',pluginId:'test-channel',event:{post_type:'message',message_type:'private',self_id:'bot',user_id:'late',message_id:'late',message:[{type:'text',data:{text:'late event'}}]}});
  const upload=http.request(app.url+'/api/characters',{method:'POST',headers:{'content-type':'application/json','x-sandbook-csrf':csrf}});upload.on('error',()=>{});upload.flushHeaders();upload.write('{"name":');
  const closing=app.close();assert.equal(app.close(),closing);await eventually(()=>closingRuntime);channels.emit('event',{accountId:'shutdown',pluginId:'test-channel',event:{post_type:'message'}});await inbound;assert.equal(runtime.requests.length,0);finishRuntime();await closing;upload.destroy();
  const {createBookService}=await import('../src/core/book-service.mjs');const reopened=createBookService({dataDir:path.join(root,'data/book')});try{assert.equal(reopened.snapshot().messages.length,0);assert.equal(reopened.snapshot().characters.length,1);}finally{await reopened.close();}
});

test('channel display removes configured credentials from echoed details and URL values',async t=>{
  const {app,request,channels}=await fixture(t);await request('/channels/accounts',{pluginId:'test-channel',accountId:'private',config:{token:'literal-channel-secret',endpoint:'https://user:password@example.test?access_token=hidden-value'}});
  const original=channels.listConnections.bind(channels);channels.listConnections=()=>original().map(value=>({...value,detail:'provider rejected literal-channel-secret'}));const listing=await request('/channels');assert.doesNotMatch(JSON.stringify(listing.body),/literal-channel-secret|user:password|hidden-value/);assert.equal(listing.body.connections[0].configuredSecrets[0],'token');
});

test('channel main-list HTTP setting enforces CSRF and CAS without mixing account ownership',async t=>{
  const {app,request}=await fixture(t);
  for(const accountId of ['account-a','account-b'])assert.equal((await request('/channels/accounts',{pluginId:'test-channel',accountId,characterId:'aiko',config:{token:'account-secret-'+accountId}})).status,200);
  const create=accountId=>request('/conversations',{title:'同名频道',channel:'onebot',kind:'direct',participantIds:['aiko'],channelTarget:{platform:'test',accountId,kind:'private',targetId:`test:${accountId}:peer`,externalTargetId:'peer'}});
  const a=(await create('account-a')).body,b=(await create('account-b')).body;
  assert.equal(a.showInMainList,false);assert.equal(b.showInMainList,false);
  const blocked=await fetch(app.url+`/api/conversations/${a.id}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({showInMainList:true,expectedVersion:a.version})});assert.equal(blocked.status,403);
  assert.equal((await request(`/conversations/${a.id}`,{showInMainList:true})).body.code,'EXPECTED_VERSION_REQUIRED');
  assert.equal((await request(`/conversations/${a.id}`,{showInMainList:'true',expectedVersion:a.version})).body.code,'INVALID_CONVERSATION_DISPLAY');
  assert.equal((await request('/conversations/welcome',{showInMainList:true,expectedVersion:1})).body.code,'INVALID_CONVERSATION_DISPLAY');
  const saved=await request(`/conversations/${a.id}`,{showInMainList:true,expectedVersion:a.version});assert.equal(saved.status,200);assert.equal(saved.body.showInMainList,true);
  assert.equal((await request(`/conversations/${a.id}`,{showInMainList:false,expectedVersion:a.version})).status,409);
  const snapshot=(await request('/snapshot')).body;assert.equal(snapshot.capabilities.channelConversationMainListV1,true);
  for(const [id,accountId,visible]of [[a.id,'account-a',true],[b.id,'account-b',false]]){const c=snapshot.conversations.find(c=>c.id===id);assert.equal(c.channelTarget.accountId,accountId);assert.equal(c.display.channel.accountId,accountId);assert.equal(c.showInMainList,visible);}
  assert.doesNotMatch(JSON.stringify(snapshot),/account-secret-/);
});

test('two SSE subscribers receive display, account and connection refresh signals without config payloads',async t=>{
  const {app,request,channels}=await fixture(t);
  await request('/channels/accounts',{pluginId:'test-channel',accountId:'sync-account',config:{token:'sse-private-value'}});
  const conv=(await request('/conversations',{title:'同步频道',channel:'onebot',kind:'direct',participantIds:['aiko'],channelTarget:{platform:'test',accountId:'sync-account',kind:'private',targetId:'test:sync:peer',externalTargetId:'peer'}})).body;
  const clients=[];
  async function next(client,pattern){for(let i=0;i<20;i++){const read=await client.reader.read();assert.equal(read.done,false);const value=new TextDecoder().decode(read.value);assert.doesNotMatch(value,/sse-private-value|token|endpoint/);if(pattern.test(value))return value;}assert.fail('Expected authoritative refresh signal');}
  try{
    for(let i=0;i<2;i++){const abort=new AbortController(),response=await fetch(app.url+'/api/events',{signal:AbortSignal.any([abort.signal,AbortSignal.timeout(10000)])}),reader=response.body.getReader();const client={abort,reader};clients.push(client);await next(client,/connected/);}
    await request(`/conversations/${conv.id}`,{showInMainList:true,expectedVersion:conv.version});
    for(const client of clients){const event=await next(client,/conversations\.changed/);assert.match(event,new RegExp(conv.id));}
    await request('/channels/accounts/sync-account',{config:{endpoint:'https://sync.invalid'}},'PATCH');
    for(const client of clients)await next(client,/"type":"changed"/);
    channels.emit('status',{accountId:'sync-account',status:'disconnected'});
    for(const client of clients)await next(client,/"type":"changed"/);
  }finally{for(const client of clients){await client.reader.cancel().catch(()=>{});client.abort.abort();}}
});

test('channel main-list receipt filters removed shared-group accounts without a full snapshot and preserves the committed version',async t=>{
  const {app,request}=await fixture(t);
  for(const accountId of ['primary','removed'])await request('/channels/accounts',{pluginId:'test-channel',accountId,config:{token:'private-'+accountId}});
  const group=(await request('/conversations',{title:'共享群',channel:'onebot',kind:'group',participantIds:['aiko'],replyEnabled:false,scheduler:{enabled:false},channelTarget:{platform:'test',accountId:'primary',kind:'group',targetId:'test:group:receipt',externalTargetId:'receipt'}})).body;
  await app.book.ingestChannelEvent({conversationId:group.id,messageId:'receipt-fixture',sender:{id:'fixture-human'},text:'已有记录',dispatch:false,admissionAccountId:'removed',roleEligibility:{aiko:false}});
  assert.deepEqual(app.book.snapshot().conversations.find(c=>c.id===group.id).channelAccountIds,['removed']);
  assert.equal((await request('/channels/accounts/removed',undefined,'DELETE')).status,200);
  const current=(await request('/snapshot')).body.conversations.find(c=>c.id===group.id);
  const original=app.book.snapshot;let snapshotCalls=0;app.book.snapshot=(...args)=>{snapshotCalls++;return original(...args);};
  let saved;try{saved=await request(`/conversations/${group.id}`,{showInMainList:true,expectedVersion:current.version});}finally{app.book.snapshot=original;}
  assert.equal(saved.status,200);assert.equal(snapshotCalls,0);assert.equal(saved.body.version,current.version+1);assert.equal(saved.body.showInMainList,true);
  assert.deepEqual(saved.body.channelAccountIds,['primary']);assert.equal(saved.body.channelTarget.accountId,'primary');assert.equal(saved.body.display.channel.accountId,'primary');
  assert.equal((await request('/snapshot')).body.conversations.find(c=>c.id===group.id).version,saved.body.version);
});

test('scoped snapshots preserve navigation summaries while reading message pages only for the selected conversation',async t=>{
  const {app,root,request}=await fixture(t);
  const conversation=(await request('/conversations',{kind:'group',participantIds:['aiko'],title:'group'})).body;
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(path.join(root,'data/book/book.sqlite'));
  try{
    const historic={...app.book.getStoredConversation('welcome'),id:'archived-private',createdAt:'2000-01-01T00:00:00Z'};
    db.prepare("INSERT INTO entities VALUES('conversation',?,1,?)").run(historic.id,JSON.stringify(historic));
    for(const id of ['welcome',conversation.id])db.prepare('INSERT INTO messages VALUES(?,?,?,?)').run('seed-'+id,id,1,JSON.stringify({id:'seed-'+id,conversationId:id,sequence:1,role:'user',sender:{id:'user',type:'human'},status:'sent',text:'fixture '+id}));
  }finally{db.close();}
  assert.equal(app.book.getAttachmentConversation('archived-private').active,false);
  const denied=await request('/conversations/archived-private/attachments',{requestId:'archived-write',name:'test.txt',mime:'text/plain',data:'YQ=='});
  assert.equal(denied.body.code,'CONVERSATION_INACTIVE');
  const all=(await request('/snapshot')).body;
  const selected=(await request('/snapshot?conversationId='+conversation.id)).body;
  const management=(await request('/snapshot?scope=management')).body;
  assert.deepEqual(selected.messages,all.messages.filter(row=>row.conversationId===conversation.id));
  assert.deepEqual(management.messages,[]);
  assert.deepEqual(selected.conversations,all.conversations);
  assert.deepEqual(management.conversations,all.conversations);
  const {createAppRefreshController}=await import('../src/ui/app-refresh.mjs');
  let selectedPath='/snapshot?scope=management',view;
  const reader=createAppRefreshController({request:async url=>(await request(url)).body,snapshotPath:()=>selectedPath,
    onSnapshot:value=>{view=value;},onRuntime:()=>{},onError:assert.fail});
  try{
    assert.equal(await reader.refresh(),true);assert.deepEqual(view.messages,[]);
    for(const id of ['welcome',conversation.id]){
      selectedPath='/snapshot?conversationId='+id;assert.equal(await reader.refresh(),true);
      assert.deepEqual(view.messages.map(row=>row.id),['seed-'+id]);
    }
  }finally{reader.close();}

});
