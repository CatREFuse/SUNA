// Actual Book Core and SQLite, with an injected broker to inspect authority
// boundaries. Broker HTTP/file isolation is tested by workspace-preview tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
import {createWorkspacePreviewService} from '../src/core/workspace-preview.mjs';

async function fixture(t,{runner,onStart,broker=true,testMode=false,cache=true,enabled=true,refreshCache=false,channels}={}){
 const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-book-preview-'));
 const starts=[],revoked=[],requests=[],results=[],listeners=new Set();let cached=cache,actual=enabled,checks=0;
 const service={async start(input){starts.push(input);input.authority.assertCurrent();await onStart?.(input);input.authority.assertCurrent();return {previewId:'synthetic-'+starts.length,url:'http://127.0.0.1:12345/synthetic/index.html',expiresAt:input.authority.expiresAt};},async revoke(key){revoked.push(key);},async close(){}};
 const runtime={nativeToolPermissions:()=>[{id:'native:bash',name:'bash',available:cached,effectiveEnabled:cached}],isNativeToolEnabled:async id=>{checks++;assert.equal(id,'native:bash');if(refreshCache&&actual)cached=true;return actual;},subscribeNativeTools:listener=>{listeners.add(listener);return()=>listeners.delete(listener);},deliverTTM:async()=>({accepted:false,reason:'idle'}),run:async request=>{requests.push(request);if(runner)return runner(request);if(request.tools.preview_workspace)results.push(await request.tools.preview_workspace({directory:'site'}));if(Object.keys(request.tools).includes('no_reply'))await request.tools.no_reply({reason:'Core preview boundary test'});else await request.tools.send_message({text:'Isolated channel preview-denial check completed'});return {sessionId:'preview-test-session'};}};
 const book=createBookService({dataDir,runtime,toolServices:broker?{workspacePreview:service}:{},testMode,channels:channels?{send:async()=>({ok:true,messageId:'isolated-preview-reply'}),...channels}:undefined});
 book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false}});
 t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
 const send=(conversationId='welcome')=>book.sendMessage({conversationId,text:'Test local static workspace preview'});
 const permission=(tool='preview_workspace',value='deny',characterId='aiko',conversationId='welcome')=>book.setPermission({expectedVersion:book.getPermissions().version,characterId,tool,scope:'conversation',conversationId,field:'local',value});
 const mutate=(kind,key,fn)=>{const db=new DatabaseSync(path.join(dataDir,'book.sqlite'));try{const row=db.prepare('SELECT payload FROM entities WHERE kind=? AND id=?').get(kind,key);const value=fn(JSON.parse(row.payload));db.prepare('UPDATE entities SET payload=? WHERE kind=? AND id=?').run(JSON.stringify(value),kind,key);}finally{db.close();}};
 return {book,runtime,dataDir,starts,revoked,requests,results,send,permission,mutate,checks:()=>checks,setNative({cache=cached,enabled=actual,notify=true}){cached=cache;actual=enabled;if(notify)for(const listener of listeners)listener();}};
}

test('desktop owner gets an independent static-preview grant and unconditional schema without characterLibrary',async t=>{
 const f=await fixture(t);assert(f.book.snapshot().capabilities.tools.includes('preview_workspace'));assert.equal(f.checks(),0);assert.equal(f.starts.length,0);
 const before=Date.now(),result=await f.send();assert.equal(result.runs[0].status,'silent');assert.equal(f.starts.length,1);assert.equal(f.checks(),0);
 const request=f.requests[0],definition=request.toolDefinitions.find(item=>item.name==='preview_workspace');assert.equal(definition.terminate,false);assert.equal(definition.parameters.properties.directory.default,'.');assert.equal(definition.parameters.additionalProperties,false);assert.match(definition.description,/静态 HTML\/CSS\/JS 网页快照/);assert.match(definition.description,/不执行服务端脚本/);
 const input=f.starts[0];assert.equal(input.workspaceRoot,path.join(f.dataDir,'workspaces/aiko'));assert.equal(input.directory,'site');assert.notEqual(input.authority.signal,request.signal);assert(input.authority.expiresAt>=before+600000&&input.authority.expiresAt<=Date.now()+600000);
 assert.doesNotThrow(()=>input.authority.assertCurrent());assert.equal(input.authority.signal.aborted,false);assert.equal(f.revoked.length,0);assert.equal(f.book.snapshot().activity.length,0);
});

test('missing Client preview service and test mode never expose the capability',async t=>{
 for(const options of [{broker:false},{testMode:true}]){const f=await fixture(t,options);await f.send();assert.equal(f.requests[0].tools.preview_workspace,undefined);assert.equal(f.starts.length,0);assert(!f.book.snapshot().capabilities.tools.includes('preview_workspace'));}
});
test('Client preview does not borrow Runtime native-tool enablement or native cache state',async t=>{
 for(const options of [{cache:false},{enabled:false},{cache:false,enabled:false}]){const f=await fixture(t,options);assert(f.book.snapshot().capabilities.tools.includes('preview_workspace'));await f.send();assert.equal(f.starts.length,1);assert.equal(f.checks(),0);}
});
test('channel owner and system TTM cannot acquire a desktop preview grant',async t=>{
 const f=await fixture(t,{channels:{permissionStatus:()=>({ready:true}),isAdministrator:()=>true}});
 f.book.setSettings({ownerBindings:[{channel:'onebot',platform:'qq',userId:'20001'}]});
 const conv=f.book.createConversation({title:'Synthetic channel',kind:'direct',channel:'onebot',participantIds:['aiko'],channelTarget:{platform:'qq',accountId:'synthetic',kind:'private',targetId:'20001'}});
 const result=await f.book.ingestChannelEvent({conversationId:conv.id,messageId:'synthetic-one',sender:{id:'20001',name:'Synthetic owner'},text:'preview'});assert.equal(result.runs[0].status,'completed',result.runs[0].error);assert.equal(f.requests.at(-1).tools.preview_workspace,undefined);
 await f.book.sendPluginTTM({pluginId:'suna-fixture',characterId:'aiko',conversationId:'welcome',content:'preview',deliveryId:'preview-ttm',mode:'queue'});
 const deadline=Date.now()+3000;
 while(!f.requests.some(request=>request.inputSource?.kind==='suna-ttuf')&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,5));
 const queued=f.requests.find(request=>request.inputSource?.kind==='suna-ttuf');
 assert.ok(queued,'queued TTM should reach the runtime');assert.equal(queued.tools.preview_workspace,undefined);assert.equal(f.starts.length,0);
});

test('Client preview denial is configurable and isolated by role; legacy native setters are rejected',async t=>{
 const f=await fixture(t);for(const tool of ['native:bash','bash'])assert.throws(()=>f.permission(tool),{code:'PERMISSION_INVALID'});f.permission();assert(f.book.getPermissions().roleTools[0].tools.find(x=>x.id==='preview_workspace').available);await f.send();assert.equal(f.starts.length,0);
 const allowed=await fixture(t);await allowed.send();const grant=allowed.starts[0].authority;const other=allowed.book.createCharacter({name:'Other'}),conv=allowed.book.createConversation({participantIds:[other.id]});allowed.permission('preview_workspace','deny',other.id,conv.id);assert.doesNotThrow(()=>grant.assertCurrent());allowed.permission();assert(grant.signal.aborted);assert.throws(()=>grant.assertCurrent(),{code:'PREVIEW_AUTHORITY_INVALID'});
});
test('normal completion preserves the grant, same-pair replacement revokes old, and cancel closes the new grant',async t=>{
 const f=await fixture(t);await f.send();const first=f.starts[0].authority;assert.doesNotThrow(()=>first.assertCurrent());
 await f.send();const second=f.starts[1].authority;assert.notEqual(second.id,first.id);assert(first.signal.aborted);assert.doesNotThrow(()=>second.assertCurrent());
 f.book.cancelConversation('welcome');assert(second.signal.aborted);assert.throws(()=>second.assertCurrent(),{code:'PREVIEW_AUTHORITY_INVALID'});
});

test('Runtime native disable/cache changes do not revoke an independent Client preview',async t=>{
 for(const notify of [true,false]){const f=await fixture(t);await f.send();const grant=f.starts[0].authority;f.setNative({cache:false,enabled:false,notify});assert.doesNotThrow(()=>grant.assertCurrent());assert.equal(grant.signal.aborted,false);assert.equal(f.revoked.length,0);}
});
test('idle TTUF arrival revokes prior owner preview rather than inheriting it',async t=>{
 const f=await fixture(t);await f.send();const grant=f.starts[0].authority;
 const receipt=await f.book.sendPluginTTM({pluginId:'suna-fixture',characterId:'aiko',conversationId:'welcome',content:'system input',deliveryId:'revoke-preview',mode:'steer'});assert.equal(receipt.appliedMode,'queue');assert(grant.signal.aborted);assert(f.revoked.includes(grant.id));
});

test('active TTUF authority restriction revokes existing preview and prevents later calls',async t=>{
 let f;f=await fixture(t,{runner:async request=>{await request.tools.preview_workspace({});const grant=f.starts[0].authority;request.onAuthorityRestricted();assert(grant.signal.aborted);await assert.rejects(request.tools.preview_workspace({}),{code:'permission.denied'});await request.tools.no_reply({});return {};}});
 await f.send();assert.equal(f.starts.length,1);assert(f.revoked.includes(f.starts[0].authority.id));
});

test('failed initiating run and failed broker startup revoke rather than retaining authority',async t=>{
 const failed=await fixture(t,{runner:async request=>{await request.tools.preview_workspace({});throw Error('Synthetic run failure');}});const result=await failed.send();assert.equal(result.runs[0].status,'failed');assert(failed.starts[0].authority.signal.aborted);
 const broker=await fixture(t,{onStart:async()=>{throw Object.assign(Error('Synthetic snapshot failure'),{code:'PREVIEW_SNAPSHOT_FAILED'});}});const failure=await broker.send();assert.equal(failure.runs[0].code,'PREVIEW_SNAPSHOT_FAILED');assert(broker.starts[0].authority.signal.aborted);assert(broker.revoked.includes(broker.starts[0].authority.id));
});

test('scope membership, context identity and expiry are rechecked after the initiating run ends',async t=>{
 for(const change of ['context','member','sender','expiry']){
  const f=await fixture(t);await f.send();const grant=f.starts[0].authority;
  if(change==='context')f.mutate('context','aiko:welcome',value=>({...value,contextId:'different-context'}));
  if(change==='member')f.mutate('conversation','welcome',value=>({...value,participantIds:[]}));
  if(change==='sender'){
   const db=new DatabaseSync(path.join(f.dataDir,'book.sqlite'));try{const row=db.prepare("SELECT id,payload FROM messages WHERE conversation_id='welcome' ORDER BY sequence LIMIT 1").get(),value=JSON.parse(row.payload);value.sender.id='not-owner';db.prepare('UPDATE messages SET payload=? WHERE id=?').run(JSON.stringify(value),row.id);}finally{db.close();}
  }
  const original=Date.now;try{if(change==='expiry')Date.now=()=>grant.expiresAt+1;assert.throws(()=>grant.assertCurrent(),{code:'PREVIEW_AUTHORITY_INVALID'});}finally{Date.now=original;}
  assert(grant.signal.aborted);assert(f.revoked.includes(grant.id));
 }
});

test('cancel and permission changes during broker startup invalidate the independent grant before return',async t=>{
 for(const kind of ['cancel','permission']){
  let entered,release;const ready=new Promise(resolve=>entered=resolve),hold=new Promise(resolve=>release=resolve);
  const f=await fixture(t,{onStart:async()=>{entered();await hold;}});const pending=f.send();await ready;const grant=f.starts[0].authority;
  if(kind==='cancel')f.book.cancelConversation('welcome');else if(kind==='permission')f.permission();else f.setNative({cache:false,enabled:false});
  assert(grant.signal.aborted);release();const result=await pending;assert.notEqual(result.runs[0].status,'completed');assert.equal(f.results.length,0);assert(f.revoked.includes(grant.id));
 }
});

test('Client preview rechecks its own policy after schema exposure and disabled metadata hides capability',async t=>{
 let f;f=await fixture(t,{runner:async request=>{assert.equal(typeof request.tools.preview_workspace,'function');f.permission();await assert.rejects(request.tools.preview_workspace({}),{code:'permission.denied'});await request.tools.no_reply({});return {};}});await f.send();assert.equal(f.starts.length,0);
 const disabled=await fixture(t);disabled.book.publishPrompt({scope:'tool',name:'preview_workspace',content:'静态预览',metadata:{enabled:false}});await disabled.send();assert.equal(disabled.starts.length,0);assert(!disabled.book.snapshot().capabilities.tools.includes('preview_workspace'));
});

test('default directory is local, malformed args never reach broker, and close revokes retained authority',async t=>{
 const f=await fixture(t,{runner:async request=>{
  for(const args of [{directory:null},{directory:''},{directory:1},{port:3000}])await assert.rejects(request.tools.preview_workspace(args),{code:'PREVIEW_INPUT_INVALID'});
  await request.tools.preview_workspace({});await request.tools.no_reply({});return {};
 }});await f.send();assert.equal(f.starts.length,1);assert.equal(f.starts[0].directory,'.');const grant=f.starts[0].authority;await f.book.close();assert(grant.signal.aborted);assert.throws(()=>grant.assertCurrent(),{code:'PREVIEW_AUTHORITY_INVALID'});assert(f.revoked.includes(grant.id));
});

test('real static broker serves the Book-owned snapshot after normal completion and rejects it after Client preview permission withdrawal',async t=>{
 const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-book-preview-http-')),service=createWorkspacePreviewService();let book,preview;
 t.after(async()=>{await book?.close();await service.close();await rm(dataDir,{recursive:true,force:true});});
 const directory=path.join(dataDir,'workspaces/aiko/site');await mkdir(directory,{recursive:true});await writeFile(path.join(directory,'index.html'),'<!doctype html><title>Core preview fixture</title><p>ORIGINAL_STATIC_SNAPSHOT</p>');
 const runtime={nativeToolPermissions:()=>[{id:'native:bash',available:true,effectiveEnabled:true}],isNativeToolEnabled:async()=>true,run:async request=>{preview=await request.tools.preview_workspace({directory:'site'});await request.tools.send_message({content:'静态快照已创建。',terminate:true});return {sessionId:'core-http-fixture'};}};
 book=createBookService({dataDir,runtime,toolServices:{workspacePreview:service}});book.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false}});
 const result=await book.sendMessage({conversationId:'welcome',text:'Create the isolated static preview'});assert.equal(result.runs[0].status,'completed',result.runs[0].error);assert.equal(book.snapshot().activity.length,0);
 assert.equal(new URL(preview.url).hostname,'127.0.0.1');let response=await fetch(preview.url);assert.equal(response.status,200);assert.match(await response.text(),/ORIGINAL_STATIC_SNAPSHOT/);
 await writeFile(path.join(directory,'index.html'),'CHANGED_SOURCE_MUST_NOT_CHANGE_THE_PUBLISHED_SNAPSHOT');response=await fetch(preview.url);assert.equal(response.status,200);assert.match(await response.text(),/ORIGINAL_STATIC_SNAPSHOT/);
 book.setPermission({expectedVersion:book.getPermissions().version,characterId:'aiko',tool:'preview_workspace',scope:'conversation',conversationId:'welcome',field:'local',value:'deny'});
 const withdrawn=await fetch(preview.url).then(value=>value.status).catch(()=>0);assert.notEqual(withdrawn,200);
});

test('real-runtime callback uses its process launcher and never falls back after runtime denial',async t=>{
 const runtimeLaunch=async()=>assert.fail('fixture broker received the launch function, it owns invoking it');
 const f=await fixture(t,{runner:async request=>{
   const tool=request.tools.preview_workspace;
   const receipt=await tool({directory:'site'},{bridgeCallId:'synthetic-official-call',runtimeProcess:{launch:runtimeLaunch}});
   assert.equal(receipt.previewId,'synthetic-1');
   await assert.rejects(tool({directory:'site'},{bridgeCallId:'synthetic-denied-call'}),{code:'RUNTIME_PERMISSION_UNAVAILABLE'});
   await request.tools.no_reply({});
 }});
 f.permission();
 await f.send();
 assert.equal(f.starts.length,1);
 assert.equal(f.starts[0].launch,runtimeLaunch);
});
