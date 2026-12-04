import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createBookServer} from '../src/server.mjs';
import {createZip,sha256,validateManifest} from '../src/channels/archive.mjs';
import {validateTtufPackage} from '../src/plugins/ttuf-package.mjs';
import {readPluginUI} from '../src/plugins/ui-package.mjs';
const source=Buffer.from(`export function createAdapter(){return {start(){},stop(){},execute(){return {status:'ok',data:{user_id:'fixture-qq'}}},getLoginQr({refresh}){return {status:'wait',online:false,qrContent:'https://example.invalid/qr',refreshed:refresh}}}}`);
function archive(id,ui={entry:'ui.html'},administratorProtocol){const html=Buffer.from('<h2>Fixture UI</h2><script>suna.request("context")</script>');const manifest={id,name:'UI fixture',version:'1.0.0',apiVersion:1,entry:'index.mjs',kind:'channel',protocol:'onebot-11',platform:'qq',...(administratorProtocol?{administratorProtocol}:{}),capabilities:['private','login-qr'],configSchema:{secret:{type:'secret',label:'密钥'},transport:{type:'select',label:'连接',options:[{value:'http',label:'HTTP'}],default:'http'}},ui,files:{'index.mjs':sha256(source),'ui.html':sha256(html)}};const files=new Map([['manifest.json',Buffer.from(JSON.stringify(manifest))],['index.mjs',source],['ui.html',html]]);return {manifest,files,bytes:createZip(files)}}

test('custom UI packages require declared bounded integrity-checked HTML for both plugin kinds',async t=>{
 const {manifest,files}=archive('suna-fixture');assert.equal(validateManifest(manifest,files).ui.entry,'ui.html');
 for(const ui of [{entry:'../ui.html'},{entry:'index.mjs'},{entry:'ui.html',url:'https://example.com'}])assert.throws(()=>validateManifest({...manifest,ui},files),/UI_INVALID/);
 const ttuf={...manifest,kind:'ttuf',runtime:'node',capabilities:[]};assert.equal(validateTtufPackage(ttuf,files).ui.entry,'ui.html');
 const folder=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'suna-ui-integrity-')));t.after(()=>fs.rm(folder,{recursive:true,force:true}));await fs.writeFile(path.join(folder,'ui.html'),files.get('ui.html'));assert.match(await readPluginUI({directory:folder,manifest}),/Fixture UI/);
 await fs.writeFile(path.join(folder,'ui.html'),'changed');await assert.rejects(readPluginUI({directory:folder,manifest}),/INTEGRITY/);
 files.set('ui.html',Buffer.alloc(512*1024+1));const big={...manifest,files:{...manifest.files,'ui.html':sha256(files.get('ui.html'))}};assert.throws(()=>validateManifest(big,files),/UI_INVALID/);
});

test('plugin UI HTTP serves opaque sandbox and scoped RPC with masked credentials and CSRF',async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'suna-ui-http-'));
 const app=await createBookServer({projectRoot:directory,dataDir:path.join(directory,'data'),port:0,runtime:{health:async()=>({status:'stopped'}),stop:async()=>{}}});t.after(async()=>{await app.close();await fs.rm(directory,{recursive:true,force:true})});
 const {csrfToken}=await (await fetch(app.url+'/api/bootstrap')).json();
 async function call(route,body){const res=await fetch(app.url+'/api'+route,{method:body?'POST':'GET',headers:{'content-type':'application/json','x-sandbook-csrf':csrfToken},body:body?JSON.stringify(body):undefined});return {status:res.status,data:await res.json()}}
 for(const id of ['suna-ui-a','suna-ui-b'])assert.equal((await call('/plugins/import',{name:'ui.zip',data:archive(id).bytes.toString('base64')})).status,200);
 const rpc=(id,method,params={})=>call(`/plugins/${id}/ui/rpc`,{method,params});
 const a=await rpc('suna-ui-a','channels.create',{characterId:'aiko',config:{secret:'fixture-never-disclose'}});assert.equal(a.status,200);const key=a.data.accountId;
 assert.doesNotMatch(JSON.stringify(await rpc('suna-ui-a','context')),/fixture-never-disclose/);
 assert.equal((await rpc('suna-ui-b','context')).data.accounts.length,0);
 for(const method of ['channels.update','channels.remove','channels.connect','channels.disconnect','channels.qr','channels.poll','channels.avatar'])assert.equal((await rpc('suna-ui-b',method,{accountId:key})).status,400);
 assert.equal((await rpc('suna-ui-a','fetch',{url:'http://127.0.0.1:9999'})).status,400);
 assert.equal((await rpc('suna-ui-a','channels.update',{accountId:key,config:{transport:'invalid'}})).status,400);
 const poll=await rpc('suna-ui-a','channels.poll',{accountId:key});assert.equal(poll.data.refreshed,false);assert.equal((await rpc('suna-ui-a','context')).data.accounts[0].autoConnect,false);
 assert.equal((await rpc('suna-ui-a','channels.qr',{accountId:key})).data.refreshed,true);
 assert.equal((await rpc('suna-ui-a','channels.update',{accountId:key,config:{transport:'http'}})).status,200);assert.equal((await rpc('suna-ui-a','context')).data.accounts[0].configuredSecrets.includes('secret'),true);
 const doc=await fetch(app.url+'/api/plugins/suna-ui-a/ui');assert.equal(doc.status,200);assert.match(doc.headers.get('content-security-policy'),/sandbox allow-scripts/);assert.doesNotMatch(doc.headers.get('content-security-policy'),/allow-same-origin/);assert.match(doc.headers.get('content-security-policy'),/connect-src 'none'/);assert.equal(doc.headers.get('x-frame-options'),null);assert.match(await doc.text(),/suna-ui-v1/);
 const untrusted=await fetch(app.url+'/api/plugins/suna-ui-a/ui/rpc',{method:'POST',headers:{'content-type':'application/json',origin:'null'},body:JSON.stringify({method:'context',params:{}})});assert.equal(untrusted.status,403);
 const nocsrf=await fetch(app.url+'/api/plugins/suna-ui-a/ui/rpc',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({method:'context',params:{}})});assert.equal(nocsrf.status,403);
 assert.equal((await rpc('suna-ui-a','channels.remove',{accountId:key})).status,200);
});

test('administrator RPC requires declared protocol, exact plugin account and current role binding',async t=>{
 const protocol={version:1,field:'administratorUid',scope:'character-account',managedBy:'host'};
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'suna-ui-admin-'));
 const app=await createBookServer({projectRoot:directory,dataDir:path.join(directory,'data'),port:0,runtime:{health:async()=>({status:'stopped'}),stop:async()=>{}}});t.after(async()=>{await app.close();await fs.rm(directory,{recursive:true,force:true})});
 const {csrfToken}=await (await fetch(app.url+'/api/bootstrap')).json();
 async function call(route,body,token=csrfToken,native=true){const response=await fetch(app.url+'/api'+route,{method:'POST',headers:{'content-type':'application/json',...(token?{'x-sandbook-csrf':token}:{}),...(native?{'x-sandbook-native':app.nativeHeaders['x-sandbook-native']}:{})},body:JSON.stringify(body)});return {status:response.status,data:await response.json()};}
 for(const id of ['suna-admin-a','suna-admin-b','suna-admin-legacy'])assert.equal((await call('/plugins/import',{data:archive(id,undefined,id.endsWith('legacy')?undefined:protocol).bytes.toString('base64')})).status,200);
 const rpc=(id,method,params={})=>call(`/plugins/${id}/ui/rpc`,{method,params});
 const a=(await rpc('suna-admin-a','channels.create',{characterId:'aiko',config:{secret:'fixture-secret'}})).data;
 const old=(await rpc('suna-admin-legacy','channels.create',{characterId:'aiko'})).data;
 const params={accountId:a.accountId,characterId:'aiko',administratorUid:'123456'};
 assert.equal(a.administratorStatus.ready,false);assert.equal(a.administratorStatus.reason,'administrator-missing');
 assert.equal((await rpc('suna-admin-b','channels.administrator.save',params)).status,400);
 assert.equal((await rpc('suna-admin-legacy','channels.administrator.save',{...params,accountId:old.accountId})).status,400);
 assert.equal((await rpc('suna-admin-a','channels.administrator.save',{...params,characterId:'other-role'})).status,409);
 assert.equal((await rpc('suna-admin-a','channels.administrator.save',{...params,administratorUid:'123456,234567'})).status,400);
 const result=await rpc('suna-admin-a','channels.administrator.save',params);assert.equal(result.status,200);assert.equal(result.data.administratorStatus.ready,true);assert.equal(result.data.administratorUid,'123456');assert.equal(result.data.config.administratorUid,undefined);
 const context=(await rpc('suna-admin-a','context')).data;assert.deepEqual(context.plugin.administratorProtocol,protocol);assert.equal(context.accounts[0].administratorUid,'123456');assert.doesNotMatch(JSON.stringify(context),/fixture-secret/);
 const denied=await call('/plugins/suna-admin-a/ui/rpc',{method:'channels.administrator.save',params:{...params,administratorUid:''}},'');assert.equal(denied.status,403);assert.equal(app.channelRouter.permissionStatus({accountId:a.accountId,characterId:'aiko'}).ready,true);
 const browserDenied=await call('/plugins/suna-admin-a/ui/rpc',{method:'channels.administrator.save',params},csrfToken,false);assert.equal(browserDenied.status,403);
 assert.equal((await rpc('suna-admin-a','channels.administrator.save',{...params,administratorUid:''})).data.administratorStatus.ready,false);
});

test('administrator protocol cannot be malformed or smuggled through connector configSchema',()=>{
 const protocol={version:1,field:'administratorUid',scope:'character-account',managedBy:'host'};
 const {manifest,files}=archive('suna-admin-contract',undefined,protocol);assert.equal(validateManifest(manifest,files).administratorProtocol.version,1);
 assert.throws(()=>validateManifest({...manifest,administratorProtocol:{...protocol,version:2}},files),/ADMINISTRATOR_PROTOCOL/);
 assert.throws(()=>validateManifest({...manifest,configSchema:{...manifest.configSchema,administratorUid:{type:'string',label:'Admin'}}},files),/CONFIG_SCHEMA/);
});

test('managed NapCat creation requires native authority and preserves one account across service restart',async t=>{
 const directory=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'suna-ui-managed-'))),instances=[],calls=[];
 const manager={availability:async()=>({available:true,canCreate:true}),list:()=>instances,
  create:async({characterId,requestId})=>{let record=instances.find(row=>row.requestId===requestId);if(record&&record.characterId!==characterId)throw new Error('NAPCAT_REQUEST_CONFLICT');if(!record){record={id:'fixture-instance',characterId,requestId,status:'running'};instances.push(record);calls.push('spawn');}return record;},
  connection:()=>({transport:'webui-action',webuiUrl:'http://127.0.0.1:12345',webuiToken:'managed-private-token',receiveEvents:false,autoReply:false}),
  bindAccount:async(id,accountId)=>{instances.find(row=>row.id===id).accountId=accountId;},start:async()=>{calls.push('start');},stop:async()=>{},remove:async()=>{calls.push('remove');},close:async()=>{}};
 let app;const launch=async()=>{app=await createBookServer({projectRoot:directory,dataDir:path.join(directory,'data'),port:0,managedNapcat:manager,runtime:{health:async()=>({status:'stopped'}),stop:async()=>{}}});};await launch();
 t.after(async()=>{await app.close();await fs.rm(directory,{recursive:true,force:true});});
 const pack=archive('suna-napcat');pack.manifest.configSchema={transport:{type:'select',label:'连接',options:[{value:'webui-action',label:'WebUI'}]},webuiUrl:{type:'string',label:'URL'},webuiToken:{type:'secret',label:'密钥'},receiveEvents:{type:'boolean',label:'接收'},autoReply:{type:'boolean',label:'回复'}};pack.files.set('manifest.json',Buffer.from(JSON.stringify(pack.manifest)));
 async function call(method,params={},native=false){const {csrfToken}=await (await fetch(app.url+'/api/bootstrap')).json();const response=await fetch(app.url+'/api/plugins/suna-napcat/ui/rpc',{method:'POST',headers:{'content-type':'application/json','x-sandbook-csrf':csrfToken,...(native?app.nativeHeaders:{})},body:JSON.stringify({method,params})});return {status:response.status,data:await response.json()};}
 let {csrfToken}=await (await fetch(app.url+'/api/bootstrap')).json();let response=await fetch(app.url+'/api/plugins/import',{method:'POST',headers:{'content-type':'application/json','x-sandbook-csrf':csrfToken},body:JSON.stringify({data:createZip(pack.files).toString('base64')})});assert.equal(response.status,200);
 const input={characterId:'aiko',requestId:'fixture-request'};assert.equal((await call('channels.managed.create',input)).status,403);assert.equal(instances.length,0);
 const first=await call('channels.managed.create',input,true);assert.equal(first.status,200);assert.equal(first.data.state,'awaiting-login');assert.equal(app.channelRouter.list().connections.length,1);
 assert.doesNotMatch(JSON.stringify([first,await call('context')]),/managed-private-token/);let account=app.channelRouter.list().connections[0];assert.equal(account.autoConnect,false);assert.equal(account.config.autoReply,false);assert.equal(account.config.receiveEvents,false);assert.equal(account.administratorUid,'');
 await app.close();await launch();const retry=await call('channels.managed.create',input,true);assert.equal(retry.data.accountId,first.data.accountId);assert.equal(calls.filter(value=>value==='spawn').length,1);assert.equal(app.channelRouter.list().connections.length,1);
 response=await fetch(app.url+'/api/channels/accounts/'+first.data.accountId,{method:'POST',headers:{'content-type':'application/json',...app.nativeHeaders},body:JSON.stringify({config:{webuiUrl:'http://127.0.0.1:6099'}})});assert.equal(response.status,400,'generic channel API cannot bypass managed endpoint protection');
 const startsBeforePoll=calls.filter(value=>value==='start').length;assert.equal((await call('channels.poll',{accountId:first.data.accountId})).status,200);assert.equal(calls.filter(value=>value==='start').length,startsBeforePoll,'poll never starts a managed process');assert.equal(app.channelRouter.list().connections[0].autoConnect,false,'poll never auto-connects the model');
});

test('read-only context RPC for a channel plugin without UI emits no mutation SSE; actual account RPC still refreshes both subscribers',async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'suna-context-sse-'));
 const app=await createBookServer({projectRoot:directory,dataDir:path.join(directory,'data'),port:0,runtime:{health:async()=>({status:'stopped'}),stop:async()=>{}}});
 t.after(async()=>{await app.close();await fs.rm(directory,{recursive:true,force:true});});
 const {csrfToken}=await (await fetch(app.url+'/api/bootstrap')).json();
 const call=async(route,body)=>{const response=await fetch(app.url+'/api'+route,{method:'POST',headers:{'content-type':'application/json','x-sandbook-csrf':csrfToken},body:JSON.stringify(body)});return {status:response.status,data:await response.json()};};
 const id='suna-no-ui-context',pkg=archive(id);delete pkg.manifest.ui;pkg.files.set('manifest.json',Buffer.from(JSON.stringify(pkg.manifest)));
 assert.equal((await call('/plugins/import',{name:'fixture-no-ui.zip',data:createZip(pkg.files).toString('base64')})).status,200);
 const rpc=(method,params={})=>call(`/plugins/${id}/ui/rpc`,{method,params});
 const created=await rpc('channels.create',{characterId:'aiko',config:{secret:'context-private-before'}});assert.equal(created.status,200);const accountId=created.data.accountId;
 const clients=[];
 async function nextEvent(client){
  for(;;){
   const boundary=client.buffer.indexOf('\n\n');
   if(boundary>=0){const frame=client.buffer.slice(0,boundary);client.buffer=client.buffer.slice(boundary+2);const data=frame.split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trim()).join('\n');if(data)return JSON.parse(data);continue;}
   const value=await client.reader.read();assert.equal(value.done,false);client.buffer+=client.decoder.decode(value.value,{stream:true});
  }
 }
 try{
  for(let i=0;i<2;i++){const abort=new AbortController(),response=await fetch(app.url+'/api/events',{signal:AbortSignal.any([abort.signal,AbortSignal.timeout(10000)])});const client={abort,reader:response.body.getReader(),decoder:new TextDecoder(),buffer:''};clients.push(client);assert.equal((await nextEvent(client)).type,'connected');}
  for(let i=0;i<3;i++){const result=await rpc('context');assert.equal(result.status,200);assert.equal(result.data.accounts.length,1);assert.equal(result.data.accounts[0].configuredSecrets.includes('secret'),true);assert.doesNotMatch(JSON.stringify(result),/context-private-before/);}
  // A direct Book mutation is an ordered SSE marker, with no HTTP generic
  // change appended. Any context-generated event would precede this marker.
  app.book.createCharacter({name:'Context read marker'});
  for(const client of clients)assert.equal((await nextEvent(client)).type,'characters.changed','context reads must not enqueue mutation refresh events');
  const saved=await rpc('channels.update',{accountId,config:{secret:'context-private-after'}});assert.equal(saved.status,200);
  for(const client of clients){let changed=false;for(let i=0;i<20;i++){const event=await nextEvent(client);assert.doesNotMatch(JSON.stringify(event),/context-private|secret|config/);if(event.type==='changed'){changed=true;break;}}assert.equal(changed,true,'real account mutation must refresh both subscribers');}
  assert.equal(JSON.parse(await fs.readFile(path.join(directory,'data/channels/accounts.json'),'utf8')).accounts[0].config.secret,'context-private-after');
  assert.doesNotMatch(JSON.stringify(await rpc('context')),/context-private-before|context-private-after/);
 }finally{for(const client of clients){await client.reader.cancel().catch(()=>{});client.abort.abort();}}
});
