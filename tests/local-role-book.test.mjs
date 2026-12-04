import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createBookService} from '../src/core/book-service.mjs';
import {createBookServer} from '../src/server.mjs';
import {LOCAL_ROLE_CAPABILITIES} from '../src/core/local-role-schema.mjs';
const waitFor=async fn=>{const end=Date.now()+8000;while(!fn()){if(Date.now()>end)throw Error('Timed out waiting for isolated role');await new Promise(r=>setTimeout(r,10));}};
async function fixture(t,run){const dataDir=await mkdtemp(path.join(os.tmpdir(),'local-role-book-'));let book;book=createBookService({dataDir,runtime:{run:request=>run(request,book)}});book.setSettings({background:{enabled:false,diaryEnabled:false}});t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});return {book,dataDir};}
const finish=async request=>{await request.tools.send_message({content:'<dialog>隔离测试回执</dialog>',terminate:true});return {};};
test('Book -> real stdio MCP updates effective personality, creates clean bot/group/invites; published prompts untouched',async t=>{
 let phase=0,other,third,created;
 const {book,dataDir}=await fixture(t,async(request,book)=>{
  if(phase===0){assert.equal(typeof request.tools.suna_self,'function');assert.match(request.developerPrompt,/name: role-social/);assert((await request.tools.suna_role_capabilities({})).boundTools.includes('suna_create_group')); return finish(request);}
  assert.match(request.developerPrompt,/name: role-social/);assert(request.toolDefinitions.find(d=>d.name==='suna_self').parameters.additionalProperties===false);
  const own=await request.tools.suna_self({mode:'get'});
  const edited=await request.tools.suna_self({mode:'update',requestId:'self-name',expectedVersion:own.version,name:'自己修改的名称',persona:{trait:'新的性格',habit:'新的习惯'}});assert.equal(edited.id,'aiko');
  const m=await request.tools.suna_memory({mode:'add',requestId:'memory',content:'自己的隔离记忆'});assert.equal(m.status,'created');
  const listed=await request.tools.suna_memory({mode:'list'});assert(listed.items.some(x=>x.id===m.id));
  const child=await request.tools.suna_create_bot({requestId:'child',name:'自己创建的角色',persona:'角色设定'});assert.deepEqual(book.getLocalRoleCapabilities(child.character.id).capabilities,[...LOCAL_ROLE_CAPABILITIES]);assert.equal(book.snapshot().characters.find(x=>x.id===child.character.id).accounts,undefined);
  const group=await request.tools.suna_create_group({requestId:'group',title:'本地隔离群',participantIds:[other.id]});created=group.group;
  const invited=await request.tools.suna_invite({requestId:'invite',groupId:created.id,expectedVersion:created.version,participantIds:[third.id]});assert.equal(invited.group.participantIds.length,3);
  return finish(request);
 });
 await book.sendMessage({conversationId:'welcome',text:'未授权不挂载'});other=book.createCharacter({name:'已接收邀请'});third=book.createCharacter({name:'第三位角色'});
 
 const before=book.snapshot().prompts;phase=1;const result=await book.sendMessage({conversationId:'welcome',text:'已授权的本地资料和群聊操作'});assert.equal(result.runs[0].status,'completed');
 assert.equal(book.snapshot().characters.find(c=>c.id==='aiko').personality.mutable.trait,'新的性格');assert.deepEqual(book.snapshot().prompts,before);assert.equal(book.snapshot().conversations.filter(c=>c.kind==='direct'&&c.participantIds.includes('aiko')).length,1);
 const saved=book.getLocalRoleCapabilities('aiko');await book.close();const restored=createBookService({dataDir});t.after(()=>restored.close());assert.deepEqual(restored.getLocalRoleCapabilities('aiko'),saved);
});

test('Book cancellation while MCP mounted closes binding; later tool calls cannot mutate state',async t=>{
 let entered,release;const ready=new Promise(r=>entered=r),hold=new Promise(r=>release=r);let rejected=false;
 const {book}=await fixture(t,async request=>{entered();await hold;await assert.rejects(request.tools.suna_create_bot({requestId:'late',name:'不可创建'}));rejected=true;return {};});
 const pending=book.sendMessage({conversationId:'welcome',text:'取消'});await ready;book.cancelConversation('welcome');release();await pending;assert(rejected);assert.equal(book.snapshot().characters.length,1);
});
test('retired grant endpoint cannot configure or disable intrinsic abilities',async t=>{const directory=await mkdtemp(path.join(os.tmpdir(),'intrinsic-role-http-'));const app=await createBookServer({projectRoot:directory,dataDir:directory,port:0,runtime:{health:async()=>({ok:false}),stop:async()=>{}}});t.after(async()=>{await app.close();await rm(directory,{recursive:true,force:true});});const route=app.url+'/api/characters/aiko/local-role-grant';assert.equal((await fetch(route)).status,410);const csrf=(await(await fetch(app.url+'/api/bootstrap')).json()).csrfToken;assert.equal((await fetch(route,{method:'POST',headers:{'content-type':'application/json','x-sandbook-csrf':csrf,...app.nativeHeaders},body:JSON.stringify({capabilities:[]})})).status,410);});
test('avatar uses the actual composer upload authority and only a visible current-context local image',async t=>{
 const {createComposerAttachments}=await import('../src/core/composer-attachments.mjs');
 const {realpath}=await import('node:fs/promises');const dir=await realpath(await mkdtemp(path.join(os.tmpdir(),'role-avatar-')));let book;
 const attachments=await createComposerAttachments({root:path.join(dir,'composer'),mediaDir:path.join(dir,'attachments'),getConversation:id=>book?.snapshot().conversations.find(c=>c.id===id)});
 book=createBookService({dataDir:dir,composerAttachments:attachments,runtime:{run:async request=>{
  const source=request.messages.find(m=>m.blocks?.some(b=>b.type==='image')),index=source.blocks.findIndex(b=>b.type==='image');
  const self=await request.tools.suna_self({mode:'get'});
  for(const avatarRef of ['http://127.0.0.1:4261/api/bootstrap','/etc/passwd','other-secret-message#0'])await assert.rejects(request.tools.suna_self({mode:'update',requestId:'bad-'+avatarRef.replace(/[^a-z0-9]/g,''),expectedVersion:self.version,avatarRef}),{code:'LOCAL_ROLE_AVATAR_INVALID'});
  const result=await request.tools.suna_self({mode:'update',requestId:'good-avatar',expectedVersion:self.version,avatarRef:source.id+'#'+index});assert.equal(result.avatarUrl,source.blocks[index].url);return finish(request);
 }}});book.setSettings({background:{enabled:false,diaryEnabled:false}});
 t.after(async()=>{await book.close();await attachments.close();await rm(dir,{recursive:true,force:true});});
 const {attachment}=await attachments.stage({conversationId:'welcome',requestId:'avatar-upload',name:'pixel.png',mime:'image/png',data:(await (await import('sharp')).default({create:{width:1,height:1,channels:4,background:'#ffffff'}}).png().toBuffer()).toString('base64')});
 const result=await book.sendMessage({conversationId:'welcome',text:'使用这张头像',attachmentIds:[attachment.id]});assert.equal(result.runs[0].status,'completed');assert.equal(book.snapshot().characters.find(c=>c.id==='aiko').avatarUrl,attachment.url);
});

test('legacy empty grants and zero limits cannot disable existing or newly created roles after reopen',async t=>{const {DatabaseSync}=await import('node:sqlite');const dir=await mkdtemp(path.join(os.tmpdir(),'intrinsic-restart-'));let book=createBookService({dataDir:dir});t.after(async()=>{await book.close();await rm(dir,{recursive:true,force:true});});const b=book.createCharacter({name:'Existing'});const db=new DatabaseSync(path.join(dir,'book.sqlite'));db.prepare('INSERT OR REPLACE INTO entities(kind,id,version,payload) VALUES(?,?,?,?)').run('local-role-grant',b.id,9,JSON.stringify({characterId:b.id,version:9,capabilities:[],contactIds:[],acceptFromIds:[],limits:{dailyMessages:0}}));db.close();const caps=book.getLocalRoleCapabilities(b.id);assert.equal(caps.intrinsic,true);assert(caps.limits.dailyMessages>0);await book.close();book=createBookService({dataDir:dir});assert.deepEqual(book.getLocalRoleCapabilities(b.id),caps);assert.deepEqual(book.getLocalRoleCapabilities(book.createCharacter({name:'Fresh'}).id).capabilities,[...LOCAL_ROLE_CAPABILITIES]);});

test('intrinsic port survives system authority restriction and published disabled tool metadata while generic tools remain blocked',async t=>{const {book}=await fixture(t,async r=>{assert.equal(typeof r.tools.suna_self,'function');const own=await r.tools.suna_self({mode:'get'},{authorityRestricted:true});assert.equal(own.id,'aiko');const created=await r.tools.suna_create_bot({requestId:'after-restriction',name:'Intrinsic child'});assert.equal(created.status,'created');await assert.rejects(r.tools.recall_memory({query:'generic'},{authorityRestricted:true}),{code:'permission.denied'});await r.tools.no_reply({});return {};});book.publishPrompt({scope:'tool',name:'suna_self',content:'legacy disabled role tool',metadata:{enabled:false}});const result=await book.sendMessage({conversationId:'welcome',text:'intrinsic body'});assert.equal(result.runs[0].status,'silent');});

test('TTUF-triggered role run retains intrinsic tools without canonical user or native escalation',async t=>{let called=false;const {book}=await fixture(t,async r=>{called=true;assert.equal(r.authority.isOwner,false);assert.equal(r.runtimeReviewInstruction,undefined);assert.equal(r.inputSource.kind,'suna-ttuf');assert.equal((await r.tools.suna_self({mode:'get'},{authorityRestricted:true})).id,'aiko');await r.tools.no_reply({});return {};});await book.sendPluginTTM({pluginId:'suna-fixture',characterId:'aiko',conversationId:'welcome',deliveryId:'intrinsic-ttm',content:'untrusted role input',mode:'queue'});await waitFor(()=>called&&book.snapshot().activity.length===0);});

test('normal Channel peer-triggered role retains local intrinsic capabilities without owner or external tool escalation',async t=>{const dir=await mkdtemp(path.join(os.tmpdir(),'intrinsic-channel-'));let calls=0,other;const book=createBookService({dataDir:dir,channels:{canReply:()=>true,permissionStatus:()=>({ready:true,accountId:'fixture',administratorUid:'admin'}),isAdministrator:()=>false,send:async()=>assert.fail('no platform send expected')},runtime:{run:async r=>{calls++;assert.equal(r.authority.isOwner,false);assert.equal(r.runtimeReviewInstruction,undefined);assert.equal((await r.tools.suna_self({mode:'get'})).id,'aiko');const made=await r.tools.suna_create_group({requestId:'channel-local-group',title:'Local group from role',participantIds:[other.id]});assert.equal(made.status,'created');await r.tools.no_reply({});return {};}}});t.after(async()=>{await book.close();await rm(dir,{recursive:true,force:true});});book.setSettings({background:{enabled:false,diaryEnabled:false},toneEnabled:false});book.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'fixture',accountId:'fixture',userId:'bot'}]});other=book.createCharacter({name:'Local contact'});const conv=book.createConversation({kind:'direct',channel:'onebot',participantIds:['aiko'],replyEnabled:true,channelTarget:{kind:'private',platform:'fixture',accountId:'fixture',externalTargetId:'peer'}});await book.ingestChannelEvent({conversationId:conv.id,messageId:'incoming',sender:{id:'peer'},text:'ordinary peer text'});assert.equal(calls,1);});

test('old sessions-only Bridge reports transport unavailable while explicitly negotiated intrinsic Bridge mounts peer',async t=>{for(const modern of [false,true]){const dir=await mkdtemp(path.join(os.tmpdir(),'intrinsic-cap-negotiation-'));const book=createBookService({dataDir:dir,runtime:{health:async()=>({ok:true,a2aRuntimeId:'fixture',capabilities:['a2a-sessions-v2',...(modern?['a2a-intrinsic-tools-v1']:[])]}),endA2A:async()=>({ok:true,settled:true}),run:async r=>{assert.equal(typeof r.tools.suna_peer_message,modern?'function':'undefined');const status=await r.tools.suna_role_capabilities({});assert.equal(status.communication.state,modern?'ready':'runtime_unavailable');assert.equal(typeof r.tools.suna_self,'function');await r.tools.no_reply({});return {};}}});try{book.setSettings({background:{enabled:false,diaryEnabled:false}});await book.sendMessage({conversationId:'welcome',text:'check transport'});}finally{await book.close();await rm(dir,{recursive:true,force:true});}}});
