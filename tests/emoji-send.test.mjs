import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,unlink} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
import {createCharacterLibrary} from '../src/core/character-library.mjs';
import {createChannelRouter} from '../src/server/channel-router.mjs';
import {createBookServer} from '../src/server.mjs';
import {toolSchemas} from '../plugins/suna-dsh/index.mjs';
const oneFrame=Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64');
const gif=Buffer.concat([oneFrame.subarray(0,-1),oneFrame.subarray(19)]).toString('base64');
async function setup(t,options={}){
 const dir=await mkdtemp(path.join(os.tmpdir(),'suna-emoji-send-')),services={};
 const book=createBookService({dataDir:path.join(dir,'book'),toolServices:services,...options});
 const library=await createCharacterLibrary({dataDir:dir,validateCharacter:book.validateCharacter});services.characterLibrary=library;
 t.after(async()=>{await book.close();await rm(dir,{recursive:true,force:true});});
 const emoji=await library.addEmoji({characterId:'aiko',name:'挥手',description:'问候',mime:'image/gif',data:gif});
 const conv=book.snapshot().conversations.find(c=>c.channel==='desktop'&&c.participantIds.includes('aiko'));
 return {dir,book,library,emoji,conv};
}
test('manual desktop sticker preserves exact durable bytes, owner identity, and triggers runtime once',async t=>{
 let calls=0;
 const {book,library,emoji,conv}=await setup(t,{runtime:{run:async({tools})=>{calls++;await tools.no_reply({});return {};}}});
 const input={conversationId:conv.id,characterId:'aiko',emojiId:emoji.id,requestId:'one'};
 const [result,duplicate]=await Promise.all([book.sendEmoji(input),book.sendEmoji(input)]);
 assert.equal(result.status,'completed');assert.equal(duplicate.duplicate,true);assert.equal(duplicate.task_id,result.task_id);
 const sent=book.snapshot().messages.find(m=>m.id===result.published_message_ids[0]);
 assert.equal(sent.role,'user');assert.equal(sent.sender.id,'local-owner');assert.equal(sent.source.type,'manual');assert.equal(sent.blocks[0].mime,'image/gif');assert.equal(sent.blocks[0].emojiId,emoji.id);
 assert.match(sent.blocks[0].url,/^\/media-local\/[a-f0-9]{64}\.gif$/);
 await unlink((await library.resolveEmoji({characterId:'aiko',id:emoji.id})).filename);
 assert.equal((await readFile(await book.resolveMedia(sent.blocks[0].relativePath))).toString('base64'),gif);
 for(let attempt=0;!calls&&attempt<100;attempt++)await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(calls,1);await book.close();
});
test('sticker reference rejects other role, unknown ID, URL/path, and mismatched idempotency payload',async t=>{
 const {book,emoji,conv}=await setup(t);
 const other=book.createCharacter({name:'Other'}),otherConv=book.createConversation({participantIds:[other.id],kind:'direct'});
 const input={conversationId:conv.id,characterId:'aiko',emojiId:emoji.id,requestId:'safe'};
 await assert.rejects(book.sendEmoji({...input,characterId:other.id}),{code:'TARGET_DENIED'});
 await assert.rejects(book.sendEmoji({...input,conversationId:otherConv.id,characterId:other.id}),{code:'LIBRARY_NOT_FOUND'});
 for(const emojiId of ['../../private.png','https://example.test/x.png'])await assert.rejects(book.sendEmoji({...input,emojiId}));
 await book.sendEmoji(input);
 await assert.rejects(book.sendEmoji({...input,emojiId:'different'}),{code:'IDEMPOTENCY_CONFLICT'});
});
test('failed channel receipt remains failed and retry with same request never resends',async t=>{
 let calls=0;
 const {book,emoji}=await setup(t,{channels:{send:async()=>{calls++;throw new Error('未连接');}}});
 const conv=book.createConversation({kind:'direct',participantIds:['aiko'],channel:'onebot',channelTarget:{accountId:'test',platform:'qq',kind:'private',targetId:'qq:private:test:1',externalTargetId:'1'}});
 const input={conversationId:conv.id,characterId:'aiko',emojiId:emoji.id,requestId:'fail'};
 const result=await book.sendEmoji(input);assert.equal(result.status,'failed');assert.match(result.error,/未连接/);
 assert.equal(book.snapshot().messages.find(m=>m.id===result.published_message_ids[0]).status,'failed');
 assert.equal((await book.sendEmoji(input)).duplicate,true);assert.equal(calls,1);
});
test('DSH exposes list_emojis and send_message emoji schema; model role scope cannot be overridden',async t=>{
 let reference,receipt;
 const {book,emoji,conv}=await setup(t,{runtime:{run:async({tools,toolDefinitions})=>{
   assert.deepEqual(toolDefinitions.find(tool=>tool.name==='list_emojis').parameters,toolSchemas.list_emojis.parameters);
   const {required_outputs,channel,...properties}=toolDefinitions.find(tool=>tool.name==='send_message').parameters.properties;
   assert.deepEqual(Object.keys(properties),Object.keys(toolSchemas.send_message.parameters.properties));
   assert.equal(properties.emojiId.type,'string');
   assert.equal(required_outputs.type,'object');
   assert.equal(channel.type,'array');
   const list=await tools.list_emojis({query:'问候',characterId:'other'});reference=list.items[0].id;
   receipt=await tools.send_message({emojiId:reference,idempotencyKey:'model'});
   assert.equal((await tools.send_message({emojiId:reference,idempotencyKey:'model'})).duplicate,true);
   return {};
 }}});
 await book.sendMessage({conversationId:conv.id,text:'发送问候'});
 for(let i=0;i<100&&book.getSendTask(receipt.task_id).status!=='completed';i++)await new Promise(resolve=>setTimeout(resolve,5));
 const task=book.getSendTask(receipt.task_id);assert.equal(task.status,'completed');
 const message=book.snapshot().messages.find(m=>m.id===task.published_message_ids[0]);assert.equal(message.sender.id,'aiko');assert.equal(message.role,'assistant');assert.equal(message.blocks[0].mime,'image/gif');assert.equal(message.blocks[0].emojiId,emoji.id);
 await book.close();
 assert.equal(reference,emoji.id);assert.equal(receipt.status,'accepted');
 assert.ok(toolSchemas.send_message.parameters.anyOf.some(item=>item.required.includes('emojiId')));
 assert.equal(toolSchemas.list_emojis.parameters.additionalProperties,false);
});
test('channel router transforms library GIF to exact OneBot base64 image, without external sends',async t=>{
 let router;const sent=[],connected=new Set();
 const {book,dir,emoji}=await setup(t,{channels:{send:request=>router.send(request)}});
 const host=new EventEmitter();Object.assign(host,{listPlugins:()=>[{id:'suna-napcat',platform:'qq',configSchema:{}}],listConnections:()=>[...connected].map(accountId=>({accountId,status:'connected'})),createConnection:async()=>{},connect:async id=>{connected.add(id);return {accountId:id,status:'connected'};},close:async()=>{},execute:async(account,action,params)=>{if(action!=='send_msg')return {status:'ok',retcode:0,data:[]};sent.push({account,action,params});return {status:'ok',retcode:0,data:{message_id:777}};}});
 router=await createChannelRouter({dataDir:dir,host,book,log:()=>{},changed:()=>{}});t.after(()=>router.close());
 await router.create({accountId:'plana-test',pluginId:'suna-napcat',characterId:'aiko',config:{}});await router.connect('plana-test');
 const conv=book.createConversation({kind:'direct',participantIds:['aiko'],channel:'onebot',channelTarget:{accountId:'plana-test',platform:'qq',kind:'private',targetId:'qq:private:plana-test:1',externalTargetId:'1'}});
 const result=await book.sendEmoji({conversationId:conv.id,characterId:'aiko',emojiId:emoji.id,requestId:'wire'});
 assert.equal(result.status,'completed');assert.deepEqual(sent,[{account:'plana-test',action:'send_msg',params:{message_type:'private',user_id:'1',message:[{type:'image',data:{file:`base64://${gif}`}}]}}]);
 const channelMessage=book.snapshot().messages.find(m=>m.id===result.published_message_ids[0]);
 assert.equal(channelMessage.externalId,'777');assert.equal(channelMessage.blocks[0].emojiId,emoji.id);
});
test('emoji HTTP send enforces CSRF and returns persistent task receipts',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'suna-emoji-http-'));
 const app=await createBookServer({projectRoot:dir,dataDir:dir,port:0,runtime:{health:async()=>({status:'stopped'}),stop:async()=>{}}});
 t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
 const {csrfToken}=await(await fetch(app.url+'/api/bootstrap')).json();
 const post=async(route,value,csrf=true)=>fetch(app.url+'/api'+route,{method:'POST',headers:{'content-type':'application/json',...(csrf?{'x-sandbook-csrf':csrfToken}:{})},body:JSON.stringify(value)});
 const emoji=await(await post('/characters/aiko/emojis',{name:'测试',mime:'image/gif',data:gif})).json();
 const state=await(await fetch(app.url+'/api/snapshot')).json(),conv=state.conversations.find(c=>c.channel==='desktop');
 const body={characterId:'aiko',emojiId:emoji.id,requestId:'http'};
 assert.equal((await post(`/conversations/${conv.id}/emojis`,body,false)).status,403);
 const response=await post(`/conversations/${conv.id}/emojis`,body);assert.equal(response.status,200);
 const result=await response.json();assert.equal(result.status,'completed');
 const task=await(await fetch(app.url+`/api/message-tasks/${result.task_id}`)).json();assert.equal(task.status,'completed');
});

test('manual sticker idempotency and attachment survive close and reopen',async t=>{
 const {book,dir,emoji,conv}=await setup(t);
 const input={conversationId:conv.id,characterId:'aiko',emojiId:emoji.id,requestId:'restart'};
 const before=await book.sendEmoji(input);await book.close();
 const db=new DatabaseSync(path.join(dir,'book/book.sqlite'));
 try{
  const messageId=before.published_message_ids[0];
  const message=JSON.parse(db.prepare('SELECT payload FROM messages WHERE id=?').get(messageId).payload);
  delete message.blocks[0].emojiId;
  db.prepare('UPDATE messages SET payload=? WHERE id=?').run(JSON.stringify(message),messageId);
  const ordinary={...message,id:'ordinary-identical-gif',sequence:message.sequence+1};
  db.prepare('INSERT INTO messages(id,conversation_id,sequence,payload) VALUES(?,?,?,?)')
   .run(ordinary.id,ordinary.conversationId,ordinary.sequence,JSON.stringify(ordinary));
  db.prepare("DELETE FROM entities WHERE kind='migration' AND id='record-sticker-message-v1'").run();
 }finally{db.close();}

 const reopened=createBookService({dataDir:path.join(dir,'book')});t.after(()=>reopened.close());
 const after=await reopened.sendEmoji(input);assert.equal(after.duplicate,true);assert.equal(after.task_id,before.task_id);assert.equal(after.status,'completed');
 const message=reopened.snapshot().messages.find(m=>m.id===after.published_message_ids[0]);
 assert.equal(message.blocks[0].emojiId,emoji.id);
 assert.equal(reopened.snapshot().messages.find(m=>m.id==='ordinary-identical-gif').blocks[0].emojiId,undefined);
 assert.equal((await readFile(await reopened.resolveMedia(message.blocks[0].relativePath))).toString('base64'),gif);
});
test('cancelling a manual channel sticker after dispatch preserves an unknown delivery receipt',async t=>{
 let started;const entered=new Promise(resolve=>started=resolve);
 const {book,emoji}=await setup(t,{channels:{send:async({signal})=>{started();await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('取消')),{once:true}));}}});
 const conv=book.createConversation({kind:'direct',participantIds:['aiko'],channel:'onebot',channelTarget:{accountId:'test',platform:'qq',kind:'private',targetId:'qq:private:test:2',externalTargetId:'2'}});
 const pending=book.sendEmoji({conversationId:conv.id,characterId:'aiko',emojiId:emoji.id,requestId:'cancel'});await entered;book.cancelConversation(conv.id);
 const receipt=await pending;assert.equal(receipt.status,'unknown');assert.equal(book.snapshot().messages.find(m=>m.id===receipt.published_message_ids[0]).status,'unknown');
});

test('delivery write failure atomically rolls back manual and model outbox tasks',async t=>{
 let sends=0,failModel=true;
 const {book,dir,emoji,conv}=await setup(t,{channels:{send:async()=>{sends++;return {ok:true,messageId:String(sends)};}},runtime:{run:async({tools})=>{
   if(failModel){await assert.rejects(tools.send_message({emojiId:emoji.id,idempotencyKey:'model-atomic'}),/injected storage failure/);await tools.no_reply({});}
   return {};
 }}});
 const external=book.createConversation({kind:'direct',participantIds:['aiko'],channel:'onebot',channelTarget:{accountId:'fixture',platform:'qq',kind:'private',targetId:'atomic',externalTargetId:'1'}});
 const db=new DatabaseSync(path.join(dir,'book/book.sqlite'));t.after(()=>db.close());
 db.exec("CREATE TRIGGER reject_delivery BEFORE INSERT ON entities WHEN NEW.kind='delivery' AND (NEW.id LIKE 'manual-emoji:%' OR NEW.id LIKE '%:model-atomic') BEGIN SELECT RAISE(ABORT, 'injected storage failure'); END");
 const input={characterId:'aiko',conversationId:external.id,emojiId:emoji.id,requestId:'atomic'};
 await assert.rejects(book.sendEmoji(input),/injected storage failure/);
 await book.sendMessage({conversationId:conv.id,text:'fixture atomic model'});
 assert.equal(db.prepare("SELECT COUNT(*) AS n FROM entities WHERE kind='outbox-task'").get().n,0);
 assert.equal(sends,0);db.exec('DROP TRIGGER reject_delivery');failModel=false;
 await book.start();const result=await book.sendEmoji(input);assert.equal(result.status,'completed');assert.equal(sends,1);
});
test('channel autoReply false persists and deduplicates incoming messages without scheduling runtime',async t=>{
 let runs=0;const {book,dir}=await setup(t,{runtime:{run:async({tools})=>{runs++;await tools.no_reply({});return {};}}});
 const host=new EventEmitter();Object.assign(host,{listPlugins:()=>[{id:'suna-napcat',platform:'qq',configSchema:{autoReply:{type:'boolean',default:true}}}],listConnections:()=>[],createConnection:async()=>{},close:async()=>{}});
 const router=await createChannelRouter({dataDir:dir,host,book,log:()=>{},changed:()=>{}});t.after(()=>router.close());
 await router.create({accountId:'quiet',pluginId:'suna-napcat',characterId:'aiko',config:{autoReply:false}});
 const event={post_type:'message',message_type:'private',self_id:'1001',user_id:'2002',message_id:'900',message:[{type:'text',data:{text:'fixture inbound'}}]};
 await router.incoming({accountId:'quiet',pluginId:'suna-napcat',event});await router.incoming({accountId:'quiet',pluginId:'suna-napcat',event});
 assert.equal(runs,0);assert.equal(book.snapshot().messages.filter(m=>m.externalId==='900').length,1);
 const conv=book.snapshot().conversations.find(c=>c.channel==='onebot');assert.equal(conv.unreadCount,1);
});

test('emoji capabilities and schemas follow library availability and character-specific tool publication',async t=>{
 let latest;const {book}=await setup(t,{runtime:{run:async request=>{latest=request;await request.tools.no_reply({});return {};}}});
 assert.ok(book.snapshot().capabilities.tools.includes('list_emojis'));
 assert.ok(book.snapshot().characters.find(c=>c.id==='aiko').capabilities.tools.includes('list_emojis'));
 book.publishPrompt({characterId:'aiko',scope:'tool',name:'list_emojis',content:'角色关闭表情搜索',metadata:{enabled:false}});
 assert.ok(book.snapshot().capabilities.tools.includes('list_emojis'));
 assert.equal(book.snapshot().characters.find(c=>c.id==='aiko').capabilities.tools.includes('list_emojis'),false);
 await book.sendMessage({conversationId:'welcome',text:'fixture'});assert.equal(latest.tools.list_emojis,undefined);
 assert.equal(latest.toolDefinitions.find(item=>item.name==='send_message').description.includes('list_emojis'),false);
 const bareDir=await mkdtemp(path.join(os.tmpdir(),'suna-no-emoji-library-'));
 const bare=createBookService({dataDir:bareDir,runtime:{run:async request=>{latest=request;await request.tools.no_reply({});return {};}}});t.after(async()=>{await bare.close();await rm(bareDir,{recursive:true,force:true});});
 bare.publishPrompt({scope:'tool',name:'send_message',content:'自定义说明'});
 await bare.sendMessage({conversationId:'welcome',text:'fixture'});
 assert.equal(bare.snapshot().capabilities.tools.includes('list_emojis'),false);
 assert.equal(latest.tools.list_emojis,undefined);
 const definition=latest.toolDefinitions.find(item=>item.name==='send_message');assert.ok(definition.description.startsWith('自定义说明\n\n'));assert.match(definition.description,/terminate:false/);assert.equal(definition.parameters.properties.content.type,'string');assert.equal(definition.parameters.properties.terminate.type,'boolean');assert.equal(definition.parameters.properties.required_outputs.type,'object');
});

test('only loopback WebUI receives verified local file URLs; HTTP and remote WebUI keep base64',async t=>{
 const {book,dir,emoji,conv}=await setup(t),calls=[],connected=new Set();
 const sent=await book.sendEmoji({conversationId:conv.id,characterId:'aiko',emojiId:emoji.id,requestId:'local-path'});
 const message=book.snapshot().messages.find(m=>m.id===sent.published_message_ids[0]);
 const host=new EventEmitter();Object.assign(host,{listPlugins:()=>[{id:'suna-napcat',platform:'qq',configSchema:{transport:{type:'string'},webuiUrl:{type:'string'}}}],listConnections:()=>[...connected].map(accountId=>({accountId,status:'connected'})),createConnection:async()=>{},connect:async id=>{connected.add(id);return {accountId:id,status:'connected'};},close:async()=>{},execute:async(account,action,params)=>{if(action!=='send_msg')return {status:'ok',retcode:0,data:[]};calls.push({account,action,params});return {status:'ok',retcode:0,data:{message_id:calls.length}};}});
 const router=await createChannelRouter({dataDir:dir,host,book,log:()=>{},changed:()=>{}});t.after(()=>router.close());
 const person=book.snapshot().characters.find(c=>c.id==='aiko');
 const cases=[
  ['local','webui-action','http://127.0.0.1:6099',true],
  ['local-name','webui-action','https://localhost:6099',true],
  ['local-v6','webui-action','http://[::1]:6099',true],
  ['remote','webui-action','https://napcat.example.test',false],
  ['spoof','webui-action','https://localhost.example.test',false],
  ['http','http','http://127.0.0.1:6099',false],
 ];
 for(const [accountId,transport,webuiUrl,local] of cases){
  await router.create({accountId,pluginId:'suna-napcat',characterId:'aiko',config:{transport,webuiUrl}});await router.connect(accountId);
  const target={id:accountId,channel:'onebot',kind:'direct',participantIds:[person.id],channelTarget:{platform:'qq',accountId,kind:'private',externalTargetId:'1'}};
  await router.send({conversation:target,character:person,message:{...message,blocks:[{...message.blocks[0],url:'file:///etc/passwd'}]}});
  const file=calls.at(-1).params.message[0].data.file;
  if(local){assert.match(file,/^file:\/\/\//);assert.equal(new URL(file).pathname,await book.resolveMedia(message.blocks[0].relativePath));assert.equal(Buffer.byteLength(JSON.stringify(calls.at(-1).params))<102400,true);}
  else assert.equal(file,`base64://${gif}`);
 }
 const before=calls.length,target={id:'bad',channel:'onebot',kind:'direct',participantIds:[person.id],channelTarget:{platform:'qq',accountId:'local',kind:'private',externalTargetId:'1'}};
 await assert.rejects(router.send({conversation:{...target,participantIds:[]},character:person,message}),{code:'CHANNEL_ROUTE_UNAVAILABLE'});
 for(const relativePath of ['../../etc/passwd','/etc/passwd','file:///etc/passwd','a'.repeat(64)+'.png'])await assert.rejects(router.send({conversation:target,character:person,message:{...message,blocks:[{type:'image',relativePath}]}}));
 assert.equal(calls.length,before,'invalid paths never reach NapCat');
});

test('role adds an original animated chat image, edits, sends and removes its own sticker',async t=>{
 let source,done=false;
 const {book,emoji,library,conv}=await setup(t,{runtime:{run:async({tools,prompt})=>{
   if(!source){await tools.no_reply({});return {};}
   assert.match(prompt,/主动搜索自己的表情包/);
   const row=await tools.add_emoji({ref:source+'#0',name:'动画',description:'测试'});
   assert.equal((await library.resolveEmoji({characterId:'aiko',id:row.id})).bytes.toString('base64'),gif);
   await tools.update_emoji({id:row.id,name:'挥手动画',description:'问候'});
   assert.equal((await tools.list_emojis({query:'挥手动画'})).items[0].id,row.id);
   await tools.send_message({emojiId:row.id,terminate:false});
   await tools.remove_emoji({id:row.id});
   assert.equal((await tools.list_emojis({query:'挥手动画'})).total,0);
   done=true;return {};
 }}});
 const receipt=await book.sendEmoji({conversationId:conv.id,characterId:'aiko',emojiId:emoji.id,requestId:'role-save-source'});
 source=receipt.published_message_ids[0];
 await book.sendMessage({conversationId:conv.id,text:'管理刚才的表情包'});
 assert.equal(done,true);
});
