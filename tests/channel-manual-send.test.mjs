import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {EventEmitter} from 'node:events';
import {createBookService} from '../src/core/book-service.mjs';
import {createChannelRouter} from '../src/server/channel-router.mjs';
async function setup(t,options={}){
 const dataDir=await mkdtemp(path.join(tmpdir(),'channel-manual-')),calls={agent:0,worker:0,send:[]};
 const book=createBookService({dataDir,runtime:{run:async({tools})=>{calls.agent++;await tools.no_reply({});}},workerClient:{request:async()=>{calls.worker++;throw new Error('unexpected worker');}},channels:{send:async request=>{calls.send.push(request);return {ok:true,messageId:'remote-1'};}},...options});
 book.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'qq',accountId:'account-a',userId:'100'}]});
 const conv=book.createConversation({channel:'onebot',kind:'direct',participantIds:['aiko'],channelTarget:{platform:'qq',kind:'private',accountId:'account-a',externalTargetId:'200',targetId:'qq:private:account-a:200'}});
 t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});return {book,conv,calls,dataDir};
}
test('channel composer preserves literal text as one role message and bypasses every LLM',async t=>{
 const {book,conv,calls}=await setup(t);
 const text='  <dialog>literal</dialog>\n<img src="secret.png" alt="x"/>\n```js\na < b && c\n``` [CQ:image,file=x]  ';
 const input={conversationId:conv.id,characterId:'aiko',text,requestId:'literal'};
 const [result,duplicate]=await Promise.all([book.sendMessage(input),book.sendMessage(input)]);
 assert.equal(result.status,'completed');assert.equal(result.message.text,text);assert.deepEqual(result.message.blocks,[{type:'text',text}]);
 assert.equal(result.message.sender.id,'aiko');assert.equal(result.message.sender.type,'character');assert.equal(result.message.role,'assistant');
 assert.equal(result.message.source.type,'manual');assert.equal(result.messages.length,1);assert.deepEqual(result.runs,[]);
 assert.equal(duplicate.duplicate,true);assert.equal(duplicate.message.id,result.message.id);assert.equal(calls.send.length,1);assert.equal(calls.send[0].strictAccount,true);
 assert.equal(calls.agent,0);assert.equal(calls.worker,0);
 await assert.rejects(book.sendMessage({...input,text:'changed'}),{code:'IDEMPOTENCY_CONFLICT'});
});
test('unique account-bound role is inferred; wrong, missing, and ambiguous identities fail closed',async t=>{
 const {book,conv,calls}=await setup(t),other=book.createCharacter({name:'Other'});
 assert.equal((await book.sendMessage({conversationId:conv.id,text:'inferred',requestId:'infer'})).message.sender.id,'aiko');
 await assert.rejects(book.sendMessage({conversationId:conv.id,characterId:other.id,text:'no'}),{code:'TARGET_DENIED'});
 const group=book.createConversation({channel:'onebot',kind:'group',participantIds:['aiko',other.id],channelTarget:{...conv.channelTarget,kind:'group',targetId:'group'}});
 await assert.rejects(book.sendMessage({conversationId:group.id,characterId:other.id,text:'wrong account'}),{code:'CHANNEL_ROUTE_UNAVAILABLE'});
 book.updateCharacter('aiko',{accounts:[]});await assert.rejects(book.sendMessage({conversationId:conv.id,text:'unbound'}),{code:'CHANNEL_ROUTE_UNAVAILABLE'});
 const binding=[{channel:'onebot',platform:'qq',accountId:'account-a',userId:'100'}];book.updateCharacter('aiko',{accounts:binding});book.updateCharacter(other.id,{accounts:binding});
 await assert.rejects(book.sendMessage({conversationId:group.id,text:'ambiguous'}),{code:'CHARACTER_REQUIRED'});assert.equal(calls.send.length,1);
});
test('missing transport and failed receipt remain visible failed tasks and never resend same request',async t=>{
 for(const failure of ['missing','rejected','throw']){
  let sends=0;const {book,conv,calls}=await setup(t,{channels:failure==='missing'?undefined:{send:async()=>{sends++;if(failure==='throw')throw Object.assign(new Error('离线'),{code:'CHANNEL_ACCOUNT_DISCONNECTED'});return {ok:false,error:'拒绝发送'};}}});
  const input={conversationId:conv.id,characterId:'aiko',text:'failure',requestId:failure},result=await book.sendMessage(input),retry=await book.sendMessage(input);
  assert.equal(result.status,'failed');assert.equal(result.message.status,'failed');assert.equal(retry.status,'failed');assert.equal(retry.duplicate,true);assert.equal(retry.message.id,result.message.id);
  assert.equal(result.error_code,failure==='missing'?'CHANNEL_UNAVAILABLE':failure==='throw'?'CHANNEL_ACCOUNT_DISCONNECTED':'DELIVERY_FAILED');assert.equal(sends,failure==='missing'?0:1);assert.equal(calls.agent+calls.worker,0);
 }
});
test('outgoing platform echo deduplicates before and after receipt without triggering other group roles',async t=>{
 let enter,release;const entered=new Promise(r=>enter=r),held=new Promise(r=>release=r);
 const {book,conv,calls}=await setup(t,{channels:{send:async()=>{enter();await held;return {ok:true,messageId:'echo-1'};}}});
 const other=book.createCharacter({name:'Other'}),group=book.createConversation({channel:'onebot',kind:'group',participantIds:['aiko',other.id],channelTarget:{...conv.channelTarget,kind:'group',targetId:'echo-group'}});
 const pending=book.sendMessage({conversationId:group.id,text:'outgoing',requestId:'echo'});await entered;
 const echoInput={conversationId:group.id,messageId:'echo-1',text:'outgoing',sender:{id:'100',name:'Bot'},mentionIds:[other.id]};
 const echoPending=book.ingestChannelEvent(echoInput);release();const result=await pending,echo=await echoPending;
 assert.equal(echo.duplicate,true);assert.equal(echo.messageId,result.message.id);assert.deepEqual(echo.runs,[]);assert.deepEqual((await book.ingestChannelEvent(echoInput)).runs,[]);
 assert.equal(book.snapshot().messages.length,1);assert.equal(calls.agent+calls.worker,0);
});
test('history-cleared manual text tombstones block replay and still reject fingerprint conflicts',async t=>{
 const {book,conv,calls,dataDir}=await setup(t),input={conversationId:conv.id,text:'erase',requestId:'cleared'};
 await book.sendMessage(input);const db=new DatabaseSync(path.join(dataDir,'book.sqlite'));
 const key=`manual-text:${conv.id}:cleared`,row=db.prepare("SELECT payload FROM entities WHERE kind='delivery' AND id=?").get(key),value=JSON.parse(row.payload);value.historyCleared=true;
 db.prepare("UPDATE entities SET payload=? WHERE kind='delivery' AND id=?").run(JSON.stringify(value),key);db.exec("DELETE FROM messages; DELETE FROM entities WHERE kind='outbox-task'");db.close();
 book.updateCharacter('aiko',{accounts:[]});const replay=await book.sendMessage(input);
 assert.equal(replay.historyCleared,true);assert.equal(replay.status,'cancelled');assert.equal(replay.duplicate,true);assert.deepEqual(replay.messages,[]);assert.deepEqual(replay.runs,[]);
 await assert.rejects(book.sendMessage({...input,text:'new'}),{code:'IDEMPOTENCY_CONFLICT'});assert.equal(calls.send.length,1);assert.equal(book.snapshot().messages.length,0);
});
test('durable manual text receipt survives reopen without duplicate transmission',async t=>{
 const {book,conv,dataDir}=await setup(t),input={conversationId:conv.id,text:'durable',requestId:'restart'},first=await book.sendMessage(input);await book.close();
 const reopened=createBookService({dataDir,channels:{send:()=>assert.fail('must not resend')}});t.after(()=>reopened.close());
 const replay=await reopened.sendMessage(input);assert.equal(replay.duplicate,true);assert.equal(replay.message.id,first.message.id);assert.equal(replay.status,'completed');
});
test('manual channel cancellation after transport starts retains an uncertain receipt and never claims delivered',async t=>{
 let enter;const entered=new Promise(r=>enter=r);
 const {book,conv,calls}=await setup(t,{channels:{send:async({signal})=>{enter();await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('取消')),{once:true}));}}});
 const pending=book.sendMessage({conversationId:conv.id,text:'cancel',requestId:'cancel'});await entered;book.cancelConversation(conv.id);
 const result=await pending;assert.equal(result.status,'unknown');assert.equal(result.deliveryUncertain,true);assert.equal(result.message.status,'unknown');assert.equal(result.acceptance,'persisted');assert.equal(calls.agent+calls.worker,0);
});
test('desktop composer still sends human input through Agent',async t=>{
 const {book,calls}=await setup(t);const result=await book.sendMessage({conversationId:'welcome',text:'desktop',requestId:'desktop'});
 assert.equal(result.message.sender.type,'human');assert.equal(result.message.sender.id,'local-owner');assert.equal(result.runs.length,1);assert.equal(calls.agent,1);assert.equal(calls.send.length,0);
});
test('real channel router rejects wrong bound account and disconnected accounts before transport',async t=>{
 let router;const {book,conv,dataDir,calls}=await setup(t,{channels:{send:request=>router.send(request)}}),sent=[],connected=new Set();
 const host=new EventEmitter();Object.assign(host,{listPlugins:()=>[{id:'suna-napcat',platform:'qq',configSchema:{}}],listConnections:()=>[...connected].map(accountId=>({accountId,status:'connected'})),createConnection:async()=>{},close:async()=>{},execute:async(account,action,params)=>{sent.push({account,action,params});return {status:'ok',retcode:0,data:{message_id:'wire-1'}};}});
 router=await createChannelRouter({dataDir,host,book,log:()=>{},changed:()=>{}});t.after(()=>router.close());
 const other=book.createCharacter({name:'Other'});await router.create({accountId:'account-a',pluginId:'suna-napcat',characterId:other.id,config:{}});connected.add('account-a');
 let result=await book.sendMessage({conversationId:conv.id,text:'wrong',requestId:'wrong'});assert.equal(result.error_code,'CHANNEL_ROUTE_UNAVAILABLE');assert.equal(sent.length,0);
 await router.create({accountId:'valid',pluginId:'suna-napcat',characterId:'aiko',config:{}});book.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'qq',accountId:'valid',userId:'100'}]});
 const valid=book.createConversation({channel:'onebot',participantIds:['aiko'],channelTarget:{...conv.channelTarget,accountId:'valid'}});
 result=await book.sendMessage({conversationId:valid.id,text:'offline',requestId:'offline'});assert.equal(result.error_code,'CHANNEL_ACCOUNT_DISCONNECTED');assert.equal(sent.length,0);
 connected.add('valid');result=await book.sendMessage({conversationId:valid.id,text:'<img src="x"/>',requestId:'online'});assert.equal(result.status,'completed');assert.equal(sent.length,1);assert.deepEqual(sent[0].params.message,[{type:'text',data:{text:'<img src="x"/>'}}]);assert.equal(calls.agent+calls.worker,0);
});
