import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
import {channelMention} from '../src/core/channel-mentions.mjs';

// Real temporary SQLite; all resolution is an injected in-process callback.
// No HTTP server, external account, model request, or platform delivery is used.
const savedImage='/media-local/'+'a'.repeat(64)+'.png';
const otherImage='/media-local/'+'c'.repeat(64)+'.png';
const savedVideo='/media-local/'+'b'.repeat(64)+'.mp4';
const mention=()=>channelMention('12345','小明');
const text=value=>({type:'text',text:value});
const gate=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const input=(conv,...messages)=>({conversationId:conv.id,messageIds:messages.map(message=>message.id)});
const source=(message,conversation)=>({conversationId:conversation.id,channel:conversation.channel,platform:conversation.channelTarget.platform,accountId:conversation.channelTarget.accountId,kind:conversation.channelTarget.kind,targetId:conversation.channelTarget.targetId,externalTargetId:conversation.channelTarget.externalTargetId,messageId:message.externalId,senderId:message.sender.id});
const candidate=(message,conversation,blocks=[text('前'),mention(),text('后')])=>({verified:true,source:source(message,conversation),blocks,text:'resolver text must never override the block projection'});

function withDb(dataDir,operation){const db=new DatabaseSync(path.join(dataDir,'book.sqlite'));try{return operation(db);}finally{db.close();}}
function stored(dataDir,id){return withDb(dataDir,db=>JSON.parse(db.prepare('SELECT payload FROM messages WHERE id=?').get(id).payload));}
function replaceMessage(dataDir,message){withDb(dataDir,db=>db.prepare('UPDATE messages SET payload=? WHERE id=?').run(JSON.stringify(message),message.id));}
function storedConversation(dataDir,id){return withDb(dataDir,db=>JSON.parse(db.prepare("SELECT payload FROM entities WHERE kind='conversation' AND id=?").get(id).payload));}
function replaceConversation(dataDir,conversation){withDb(dataDir,db=>db.prepare("UPDATE entities SET payload=? WHERE kind='conversation' AND id=?").run(JSON.stringify(conversation),conversation.id));}
function effects(book,dataDir){
  const snapshot=book.snapshot();
  return {unread:snapshot.conversations.map(({id,unreadCount,lastSequence})=>({id,unreadCount,lastSequence})),activity:snapshot.activity,pending:snapshot.pending,messageTasks:snapshot.messageTasks,rows:withDb(dataDir,db=>({incoming:db.prepare('SELECT * FROM incoming ORDER BY dedupe_key').all(),runs:db.prepare('SELECT * FROM runs ORDER BY id').all(),entities:db.prepare("SELECT * FROM entities WHERE kind IN ('trigger','outbox-task','conversation-read','worker-task') ORDER BY kind,id").all()}))};
}
async function fixture(t,options={}){
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-mention-recovery-')),calls=[];
  const open=()=>createBookService({dataDir,runtime:{run:async request=>{calls.push('model');await request.tools.no_reply({});}},channels:{send:async()=>{calls.push('delivery');return {ok:true};}},...options});
  const f={book:open(),dataDir,calls};
  t.after(async()=>{await f.book.close();await rm(dataDir,{recursive:true,force:true});});
  f.book.setSettings({developerMode:true,toneEnabled:false,groupScheduler:{enabled:false}});
  f.conv=f.book.createConversation({channel:'onebot',kind:'group',participantIds:['aiko'],replyEnabled:false,scheduler:{enabled:false},channelTarget:{platform:'qq',accountId:'source-account',kind:'group',targetId:'qq:group:11111',externalTargetId:'11111'}});
  let sequence=0;
  f.incoming=async(extra={})=>(await f.book.ingestChannelEvent({conversationId:f.conv.id,messageId:`platform-${++sequence}`,sender:{id:'22222',name:'原发送者'},text:'前@12345后',mentionIds:['aiko'],dispatch:false,...extra})).message;
  f.reopen=async()=>{await f.book.close();f.book=open();return f.book;};
  return f;
}

test('explicit recovery uses the default service, persists its block projection, and preserves all message identity and dispatch state',async t=>{
  let resolutions=0;
  const f=await fixture(t,{toolServices:{recoverChannelMentions:async(message,{conversation,signal})=>{resolutions++;assert.equal(signal.aborted,false);return candidate(message,conversation);}}}),message=await f.incoming();
  const before=effects(f.book,f.dataDir),events=[];f.book.subscribe(event=>events.push(event));
  f.book.snapshot();f.book.snapshot();assert.equal(resolutions,0,'snapshot must never initiate recovery');
  const result=await f.book.materializeChannelMentions(input(f.conv,message));
  const expected={...message,text:'前@小明（QQ：12345）后',blocks:[text('前'),mention(),text('后')]};
  assert.deepEqual(result,{conversationId:f.conv.id,messages:[expected]});assert.deepEqual(stored(f.dataDir,message.id),expected);assert.equal(resolutions,1);
  assert.deepEqual(effects(f.book,f.dataDir),before);assert.deepEqual(f.calls,[]);assert.equal(events.filter(event=>event.type==='message').length,1);
  const count=events.length;assert.deepEqual((await f.book.materializeChannelMentions(input(f.conv,message))).messages,[expected]);assert.equal(events.length,count,'idempotent recovery must not emit a change');
  await f.reopen();assert.deepEqual(f.book.snapshot().messages.find(item=>item.id===message.id),expected);assert.deepEqual(effects(f.book,f.dataDir),before);
});

test('verified source requires every route, message and sender field to match exactly',async t=>{
  const f=await fixture(t),message=await f.incoming(),events=[];f.book.subscribe(event=>events.push(event));
  for(const key of ['conversationId','channel','platform','accountId','kind','targetId','externalTargetId','messageId','senderId']){
    for(const missing of [false,true]){
      await assert.rejects(f.book.materializeChannelMentions(input(f.conv,message),async(original,{conversation})=>{const value=candidate(original,conversation);if(missing)delete value.source[key];else value.source[key]='different';return value;}),{code:'CHANNEL_MENTION_SCOPE_MISMATCH'},`${key} ${missing?'missing':'mismatched'}`);
      assert.deepEqual(stored(f.dataDir,message.id),message);
    }
  }
  assert.equal(events.length,0);
});

test('ordinary at-number text, missing verification and candidates without real mention blocks never cause a write',async t=>{
  const f=await fixture(t),message=await f.incoming(),events=[];f.book.subscribe(event=>events.push(event));
  for(const resolve of [async()=>null,async()=>undefined,async(original,{conversation})=>({...candidate(original,conversation),verified:false}),async(original,{conversation})=>{const value=candidate(original,conversation);delete value.verified;return value;},async(original,{conversation})=>candidate(original,conversation,[text('前@12345后')])]){
    assert.deepEqual((await f.book.materializeChannelMentions(input(f.conv,message),resolve)).messages,[message]);assert.deepEqual(stored(f.dataDir,message.id),message);
  }
  assert.equal(events.length,0);assert.deepEqual(f.calls,[]);
});

test('a verified response cannot persist forged or malformed structured mention blocks',async t=>{
  const f=await fixture(t),message=await f.incoming();
  for(const block of [{...mention(),platform:'other'},{...mention(),userId:'not-a-qq-id'},{...mention(),userId:12345},{...mention(),name:'bad\nname'}]){
    await assert.rejects(f.book.materializeChannelMentions(input(f.conv,message),async(original,{conversation})=>candidate(original,conversation,[block])),{code:'INVALID_CHANNEL_BLOCKS'});assert.deepEqual(stored(f.dataDir,message.id),message);
  }
});

test('all requested IDs and channel boundaries are validated before invoking the resolver',async t=>{
  const f=await fixture(t),message=await f.incoming(),resolver=()=>assert.fail('invalid batch must not resolve any message');
  const other=f.book.createConversation({channel:'onebot',kind:'group',channelTarget:{...f.conv.channelTarget,targetId:'qq:group:99999',externalTargetId:'99999'}});
  await assert.rejects(f.book.materializeChannelMentions(input(other,message),resolver),{code:'MESSAGE_NOT_FOUND'});
  await assert.rejects(f.book.materializeChannelMentions({conversationId:'welcome',messageIds:[]},resolver),{code:'INVALID_CHANNEL'});
  for(const ids of [null,'message',[message.id,'missing'],Array(21).fill(message.id),[message.id,'']])await assert.rejects(f.book.materializeChannelMentions({conversationId:f.conv.id,messageIds:ids},resolver),{code:Array.isArray(ids)&&ids.includes('missing')?'MESSAGE_NOT_FOUND':'INVALID_MESSAGE_IDS'});
  const complete=f.conv.channelTarget;
  for(const patch of [{platform:'other'},{kind:'other'},{accountId:''},{targetId:''},{externalTargetId:''}]){
    const conv=f.book.createConversation({channel:'onebot',kind:'group',channelTarget:{...complete,...patch}});
    await assert.rejects(f.book.materializeChannelMentions({conversationId:conv.id,messageIds:[]},resolver),{code:patch.platform||patch.kind?'INVALID_CHANNEL':'CHANNEL_ROUTE_UNAVAILABLE'});
  }
});

test('manual, task and run-owned records are excluded without calling recovery',async t=>{
  const f=await fixture(t);
  for(const patch of [{source:{type:'manual',actorId:'local-owner'}},{taskId:'existing-task'},{runId:'existing-run'}]){
    const original=await f.incoming(),message={...original,...patch};replaceMessage(f.dataDir,message);
    assert.deepEqual((await f.book.materializeChannelMentions(input(f.conv,message),()=>assert.fail('owned record must stay untouched'))).messages,[message]);assert.deepEqual(stored(f.dataDir,message.id),message);
  }
});

test('mention restoration preserves every prior media ordinal including unavailable content',async t=>{
  const f=await fixture(t),oldImage={type:'image',url:savedImage,alt:'原图'},missingVideo={type:'unavailable',text:'视频无法加载',mediaType:'video'};
  const message=await f.incoming({text:'前@12345[图片]视频无法加载后',blocks:[text('前@12345'),oldImage,missingVideo,text('后')]});
  const result=await f.book.materializeChannelMentions(input(f.conv,message),async(original,{conversation})=>candidate(original,conversation,[text('前'),mention(),{type:'image',url:otherImage,alt:'替换图'},{type:'video',url:savedVideo},text('后')]));
  const expected={...message,text:'前@小明（QQ：12345）[图片]视频无法加载后',blocks:[text('前'),mention(),oldImage,missingVideo,text('后')]};
  assert.deepEqual(result.messages,[expected]);assert.deepEqual(stored(f.dataDir,message.id),expected);
});

test('media count or kind misalignment rejects the entire candidate instead of moving old media',async t=>{
  const f=await fixture(t),message=await f.incoming({blocks:[text('@12345'),{type:'image',url:savedImage},{type:'unavailable',text:'视频无法加载',mediaType:'video'}]}),events=[];f.book.subscribe(event=>events.push(event));
  const candidates=[[mention(),{type:'image',url:otherImage}],[mention(),{type:'video',url:savedVideo},{type:'image',url:otherImage}],[mention(),{type:'image',url:otherImage},{type:'video',url:savedVideo},{type:'image',url:otherImage}]];
  for(const blocks of candidates)assert.deepEqual((await f.book.materializeChannelMentions(input(f.conv,message),async(original,{conversation})=>candidate(original,conversation,blocks))).messages,[message]);
  assert.deepEqual(stored(f.dataDir,message.id),message);assert.equal(events.length,0);
});

test('history with no media can adopt validated recovered local media with its mention',async t=>{
  const f=await fixture(t),message=await f.incoming(),blocks=[mention(),{type:'image',url:savedImage},{type:'video',url:savedVideo},{type:'unavailable',text:'图片无法加载',mediaType:'image'}];
  const result=await f.book.materializeChannelMentions(input(f.conv,message),async(original,{conversation})=>candidate(original,conversation,blocks));
  assert.deepEqual(result.messages,[{...message,text:'@小明（QQ：12345）[图片][视频]图片无法加载',blocks}]);
});

test('concurrent requests for the same frozen record resolve once and commit once',async t=>{
  const f=await fixture(t),message=await f.incoming(),entered=gate(),held=gate(),events=[];let calls=0;f.book.subscribe(event=>events.push(event));
  const resolver=async(original,{conversation})=>{calls++;entered.resolve();await held.promise;return candidate(original,conversation);};
  const one=f.book.materializeChannelMentions(input(f.conv,message,message),resolver);await entered.promise;const two=f.book.materializeChannelMentions(input(f.conv,message),resolver);held.resolve();
  const [a,b]=await Promise.all([one,two]);assert.deepEqual(a,b);assert.equal(calls,1);assert.equal(a.messages.length,1);assert.equal(events.filter(event=>event.type==='message').length,1);
});

test('a concurrently changed message payload wins over the delayed verified result',async t=>{
  const f=await fixture(t),message=await f.incoming(),entered=gate(),held=gate(),events=[];f.book.subscribe(event=>events.push(event));
  const pending=f.book.materializeChannelMentions(input(f.conv,message),async(original,{conversation})=>{entered.resolve();await held.promise;return candidate(original,conversation);});await entered.promise;
  const latest={...message,text:'较新的消息内容',blocks:[text('较新的消息内容')]};replaceMessage(f.dataDir,latest);held.resolve();
  assert.deepEqual((await pending).messages,[latest]);assert.deepEqual(stored(f.dataDir,message.id),latest);assert.equal(events.length,0);
});

test('conversation version changes prevent a delayed result from committing',async t=>{
  const f=await fixture(t),message=await f.incoming(),entered=gate(),held=gate(),events=[];f.book.subscribe(event=>events.push(event));
  const pending=f.book.materializeChannelMentions(input(f.conv,message),async(original,{conversation})=>{entered.resolve();await held.promise;return candidate(original,conversation);});await entered.promise;
  f.book.updateConversation(f.conv.id,{title:'更新后的会话标题'});held.resolve();assert.deepEqual((await pending).messages,[message]);assert.deepEqual(stored(f.dataDir,message.id),message);assert.equal(events.filter(event=>event.type==='message').length,0);
});

test('each complete route field is checked even if the conversation version is unchanged',async t=>{
  for(const field of ['channel','kind','platform','accountId','targetKind','targetId','externalTargetId']){
    const f=await fixture(t),message=await f.incoming(),entered=gate(),held=gate();
    const pending=f.book.materializeChannelMentions(input(f.conv,message),async(original,{conversation})=>{entered.resolve();await held.promise;return candidate(original,conversation);});await entered.promise;
    const changed=storedConversation(f.dataDir,f.conv.id);if(field==='channel')changed.channel='different';else if(field==='kind')changed.kind='direct';else changed.channelTarget[field==='targetKind'?'kind':field]='different';replaceConversation(f.dataDir,changed);held.resolve();
    assert.deepEqual((await pending).messages,[message],field);assert.deepEqual(stored(f.dataDir,message.id),message,field);
  }
});

test('scope failure in one candidate prevents all batch writes and events',async t=>{
  const f=await fixture(t),one=await f.incoming(),two=await f.incoming(),events=[];f.book.subscribe(event=>events.push(event));
  await assert.rejects(f.book.materializeChannelMentions(input(f.conv,one,two),async(original,{conversation})=>{const result=candidate(original,conversation);if(original.id===two.id)result.source.senderId='wrong';return result;}),{code:'CHANNEL_MENTION_SCOPE_MISMATCH'});
  assert.deepEqual(stored(f.dataDir,one.id),one);assert.deepEqual(stored(f.dataDir,two.id),two);assert.equal(events.length,0);
});

test('SQLite failure on the second row rolls back the complete batch and emits no partial update',async t=>{
  const f=await fixture(t),one=await f.incoming(),two=await f.incoming(),events=[];let calls=0;f.book.subscribe(event=>events.push(event));
  const quoted="'"+two.id.replaceAll("'","''")+"'";
  withDb(f.dataDir,db=>db.exec(`CREATE TRIGGER reject_second_mention BEFORE UPDATE ON messages WHEN NEW.id=${quoted} BEGIN SELECT RAISE(ABORT,'fixture write blocked'); END;`));
  await assert.rejects(f.book.materializeChannelMentions(input(f.conv,one,two),async(original,{conversation})=>{calls++;return candidate(original,conversation);}),/fixture write blocked/);
  assert.equal(calls,2);assert.deepEqual(stored(f.dataDir,one.id),one);assert.deepEqual(stored(f.dataDir,two.id),two);assert.equal(events.length,0);
});

test('resolver failures and cancellation return the original record without persisting',async t=>{
  const f=await fixture(t),message=await f.incoming(),events=[];f.book.subscribe(event=>events.push(event));
  for(const name of ['Error','AbortError'])assert.deepEqual((await f.book.materializeChannelMentions(input(f.conv,message),async()=>{throw Object.assign(new Error('fixture failure'),{name});})).messages,[message]);
  assert.deepEqual(stored(f.dataDir,message.id),message);assert.equal(events.length,0);
});

test('closing aborts resolver work, rejects CLOSED, waits for cleanup, and cannot persist late results',{timeout:3000},async t=>{
  const f=await fixture(t),message=await f.incoming(),entered=gate();let observedSignal,aborted=false;
  const pending=f.book.materializeChannelMentions(input(f.conv,message),async(original,{conversation,signal})=>{observedSignal=signal;entered.resolve();await new Promise(resolve=>signal.addEventListener('abort',()=>{aborted=true;resolve();},{once:true}));return candidate(original,conversation);});await entered.promise;
  const rejection=assert.rejects(pending,{code:'CLOSED'}),closing=f.book.close();await Promise.all([rejection,closing]);
  assert.equal(observedSignal.aborted,true);assert.equal(aborted,true);assert.deepEqual(stored(f.dataDir,message.id),message);
});

test('media retry preserves nickname and QQ in mention context while repairing unavailable media',async t=>{
  const f=await fixture(t),oldImage={type:'image',url:savedImage,alt:'原图'},missingVideo={type:'unavailable',text:'视频无法加载',mediaType:'video'};
  const message=await f.incoming({text:'@小明（QQ：12345）原图视频无法加载',blocks:[mention(),oldImage,missingVideo]});
  const before=effects(f.book,f.dataDir);
  const result=await f.book.materializeChannelMedia(input(f.conv,message),async()=>({text:'untrusted conversion summary',blocks:[mention(),{type:'image',url:otherImage},{type:'video',url:savedVideo}]}));
  const expected={...message,text:'@小明（QQ：12345）\n原图\n视频',blocks:[mention(),oldImage,{type:'video',url:savedVideo}]};
  assert.deepEqual(result.messages,[expected]);assert.deepEqual(stored(f.dataDir,message.id),expected);
  assert.deepEqual(effects(f.book,f.dataDir),before);assert.deepEqual(f.calls,[]);
  await f.reopen();assert.deepEqual(f.book.snapshot().messages.find(item=>item.id===message.id),expected);
});
