// Isolated real Book and HTTP contracts. Runtime/model/QQ delivery are test ports,
// so this is not an actual model or external-account acceptance claim.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
import {createBookServer} from '../src/server.mjs';

const directInputTimers={now:()=>Date.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))};
async function fixture(t,runner){
 const directory=await mkdtemp(path.join(tmpdir(),'suna-profile-integrated-')),requests=[],deliveries=[];
 const runtime={health:async()=>({status:'stopped'}),stop:async()=>{},run:async request=>{requests.push(request);return runner(request,requests.length)}};
 const book=createBookService({directInputTimers,dataDir:directory,runtime,channels:{send:async value=>{deliveries.push(value);return {ok:true,messageId:`test-${deliveries.length}`}}}});
 book.setSettings({toneEnabled:false,developerMode:true,background:{diaryEnabled:false}});
 t.after(async()=>{await book.close();await rm(directory,{recursive:true,force:true})});
 function conversation(kind='direct',participantIds=['aiko']){return book.createConversation({channel:'onebot',kind,participantIds,replyEnabled:true,channelTarget:{platform:'qq',kind:kind==='group'?'group':'private',accountId:'test-account',targetId:`test-${kind}-${requests.length}`}})}
 const incoming=(conv,id,text='老师明确表达偏好')=>book.ingestChannelEvent({conversationId:conv.id,messageId:id,sender:{id:'profile-user-123',name:'测试联系人'},text,mentionIds:['aiko']});
 return {book,requests,deliveries,conversation,incoming,directory};
}

test('Book exposes host-bound profile tool and injects its saved current-speaker aggregate in another conversation',async t=>{
 const f=await fixture(t,async(request,index)=>{
  const definition=request.toolDefinitions.find(tool=>tool.name==='add_user_profile');assert.ok(definition,'profile tool is actually admitted');assert.equal(definition.parameters.additionalProperties,false);assert.equal(definition.terminate===true,false);
  if(index===1){
   await assert.rejects(request.tools.add_user_profile({action:'record',profile:'不应写给他人',userId:'other'}));
   const receipt=await request.tools.add_user_profile({action:'record',profile:'长期使用 macOS，偏好简洁回答',addressNames:['小蓝','老师']});assert.equal(receipt.ok,true);
  }else{
   assert.ok((request.prompt+'\n'+request.inputPrompt).includes('长期使用 macOS，偏好简洁回答'),'profile reaches actual runtime input in a separate conversation');
   assert.ok((request.prompt+'\n'+request.inputPrompt).includes('小蓝'));
  }
  await request.tools.send_message({content:'<dialog>隔离验收回复</dialog>',terminate:true});return {};
 });
 const first=await f.incoming(f.conversation(),'first');assert.equal(first.runs[0].status,'completed',first.runs[0].error);
 const list=f.book.listPersonProfiles({characterId:'aiko'});assert.equal(list.total,1);assert.equal(list.items[0].subject.platform,'qq');assert.equal(list.items[0].subject.id,'profile-user-123');assert.equal(list.items[0].profile,'长期使用 macOS，偏好简洁回答');assert.deepEqual(list.items[0].addressNames,['小蓝','老师']);
 const second=await f.incoming(f.conversation('group'),'second','另一个会话的新问题');assert.equal(second.runs[0].status,'completed',second.runs[0].error);assert.equal(f.deliveries.length,2);
 const other=f.book.createCharacter({name:'另一个观察角色'});assert.equal(f.book.listPersonProfiles({characterId:other.id}).total,0);
 assert.throws(()=>f.book.getPersonProfile({characterId:other.id,id:list.items[0].id}),{code:'PROFILE_NOT_FOUND'});
});

test('legacy records migrate through Book startup without rewriting raw imports or duplicating after reopen',async t=>{
 const directory=await mkdtemp(path.join(tmpdir(),'suna-profile-reopen-'));let book;
 t.after(async()=>{await book?.close();await rm(directory,{recursive:true,force:true})});
 book=createBookService({dataDir:directory});await book.close();book=undefined;
 const records=[{id:'old-a',characterId:'aiko',data:{userId:'123',fact:'使用 macOS',addressName:'老师'}},{id:'old-b',characterId:'aiko',data:{userId:'123',fact:'喜欢摄影',addressNames:['前辈']}}];
 const db=new DatabaseSync(path.join(directory,'book.sqlite'));for(const record of records)db.prepare('INSERT INTO entities(kind,id,version,payload) VALUES(?,?,?,?)').run('sunabot-user-profile',record.id,1,JSON.stringify(record));db.close();
 book=createBookService({dataDir:directory});const before=book.listPersonProfiles({characterId:'aiko'});assert.equal(before.total,1);assert.match(before.items[0].profile,/使用 macOS/);assert.match(before.items[0].profile,/喜欢摄影/);assert.deepEqual(before.items[0].addressNames,['老师','前辈']);await book.close();
 book=createBookService({dataDir:directory});assert.deepEqual(book.listPersonProfiles({characterId:'aiko'}),before);await book.close();book=undefined;
 const check=new DatabaseSync(path.join(directory,'book.sqlite'),{readOnly:true});try{for(const record of records)assert.equal(check.prepare("SELECT payload FROM entities WHERE kind='sunabot-user-profile' AND id=?").get(record.id).payload,JSON.stringify(record))}finally{check.close()}
});

test('actual Book cancellation fences a captured profile handler before it can write',async t=>{
 let entered,release,checked;const started=new Promise(resolve=>{entered=resolve}),held=new Promise(resolve=>{release=resolve}),verified=new Promise(resolve=>{checked=resolve});
 const f=await fixture(t,async request=>{assert.equal(typeof request.tools.add_user_profile,'function');entered();await held;await assert.rejects(request.tools.add_user_profile({action:'record',profile:'失效轮不应保存'}),{code:'RUN_CANCELLED'});checked();return {}});
 const conv=f.conversation(),pending=f.incoming(conv,'cancel-profile');await started;f.book.cancelConversation(conv.id);release();await verified;assert.equal((await pending).runs[0].status,'cancelled');assert.equal(f.book.listPersonProfiles({characterId:'aiko'}).total,0);
});

test('plugin input has no current-speaker profile write capability in the actual Book dispatch', {timeout:5000},async t=>{
 let complete;const finished=new Promise(resolve=>{complete=resolve});
 const f=await fixture(t,async request=>{
  if(request.inputSource){assert.equal(request.tools.add_user_profile,undefined);assert.equal(request.toolDefinitions.some(tool=>tool.name==='add_user_profile'),false);complete()}
  else {assert.equal(typeof request.tools.add_user_profile,'function');await request.tools.add_user_profile({action:'skip'})}
  await request.tools.no_reply({reason:'isolated profile admission test'});return {};
 });
 await f.book.sendMessage({conversationId:'welcome',text:'普通本地主人消息'});
 await f.book.sendPluginTTM({pluginId:'suna-test-profile',characterId:'aiko',conversationId:'welcome',content:'插件不可写人物画像',deliveryId:'profile-plugin-input',mode:'queue'});await finished;assert.equal(f.book.listPersonProfiles({characterId:'aiko'}).total,0);
});

test('central HTTP serves scoped profile list/detail and rejects writes and cross-observer reads',async t=>{
 const directory=await mkdtemp(path.join(tmpdir(),'suna-profile-http-'));await mkdir(path.join(directory,'dist'));await writeFile(path.join(directory,'dist/index.html'),'profile test');
 const app=await createBookServer({projectRoot:directory,dataDir:path.join(directory,'data'),port:0,runtime:{health:async()=>({status:'stopped'}),stop:async()=>{}}});
 t.after(async()=>{await app.close();await rm(directory,{recursive:true,force:true})});
 const get=async route=>{const response=await fetch(app.url+'/api'+route);return {status:response.status,body:await response.json()}};
 const list=await get('/characters/aiko/profiles?offset=0&limit=10');assert.equal(list.status,200);assert.equal(list.body.total,0);assert.deepEqual(list.body.items,[]);
 assert.equal((await get('/characters/missing/profiles')).status,404);assert.equal((await get('/characters/aiko/profiles/missing')).status,404);assert.equal((await get('/characters/aiko/profiles?limit=0')).status,400);
 const response=await fetch(app.url+'/api/characters/aiko/profiles',{method:'POST',headers:{'content-type':'application/json','x-sandbook-csrf':app.nativeHeaders['x-sandbook-csrf']},body:JSON.stringify({profile:'不开放的编辑'})});assert.equal(response.status,405);
});
