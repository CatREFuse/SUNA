import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createConversationQueryReader} from '../src/core/conversation-query-tools.mjs';
import {createBookService} from '../src/core/book-service.mjs';

test('existing rows, scoped aliases, each channel window, deletions and stable order',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE entities(kind TEXT,id TEXT,payload TEXT,PRIMARY KEY(kind,id));
    CREATE TABLE messages(id TEXT PRIMARY KEY,conversation_id TEXT,sequence INTEGER,payload TEXT,UNIQUE(conversation_id,sequence));
    CREATE TABLE local_message_deletions(message_id TEXT PRIMARY KEY);`);
  const insert=db.prepare("INSERT INTO entities VALUES('conversation',?,?)");
  const put=(id,extra={})=>insert.run(id,JSON.stringify({participantIds:['a'],kind:'direct',channel:'desktop',title:id,...extra}));
  put('home');put('obsolete');put('other',{participantIds:['b']});put('local-group',{kind:'group',title:'shared'});
  const qq={channel:'onebot',kind:'group',title:'shared',channelTarget:{platform:'qq',accountId:'b-account',kind:'group',targetId:'qq:group:55',externalTargetId:'55'},channelAccountIds:['a-account']};
  put('qq',qq);put('wrong-account',{...qq,channelAccountIds:[]});put('hidden',{...qq,hidden:true});
  put('qq-direct',{...qq,kind:'direct',channelTarget:{platform:'qq',accountId:'a-account',kind:'private',targetId:'qq:private:a-account:66',externalTargetId:'66'}});
  const msg=db.prepare('INSERT INTO messages VALUES(?,?,?,?)');
  for(const id of ['home','local-group','qq','qq-direct'])for(let seq=1;seq<=31;seq++) {
    const extra=seq===27?{status:'failed'}:seq===28?{internal:true}:seq===29?{hidden:true}:seq===30?{source:{internal:true}}:{};
    msg.run(id+seq,id,seq,JSON.stringify({role:'user',sender:{id:'u',name:'U',type:'human'},text:String(seq),createdAt:'2026-11-25',...extra}));
  }
  db.exec("INSERT INTO local_message_deletions SELECT id FROM messages WHERE sequence=31");
  const scope={characterId:'a',accounts:[{characterId:'a',accountId:'a-account',platform:'qq'}],activeDirectId:'home'};
  const read=createConversationQueryReader(db);
  const query=args=>read('query_channel',args,scope).channels;
  assert.deepEqual(read('query_listg',{},scope).channels.map(x=>x.id),['home','local-group','qq','qq-direct']);
  assert.deepEqual(query({}),query({channel:'all'}));
  for(const item of query({}))assert.deepEqual(item.messages.map(x=>x.sequence),Array.from({length:20},(_,i)=>i+7));
  for(const channel of ['qq','qq:group:55','55'])assert.deepEqual(query({channel,n:1})[0].messages[0],
    {id:'qq26',sequence:26,time:'2026-11-25',role:'user',senderType:'human',senderId:'u',senderName:'U',text:'26'});
  assert.equal(query({channel:'66',n:1})[0].kind,'direct');
  assert.equal(read('query_listg',{},{...scope,accounts:[]}).channels.length,2);
  for(const channel of ['other','obsolete','wrong-account','hidden'])assert.throws(()=>query({channel}),{code:'CHANNEL_NOT_ACCESSIBLE'});
  assert.throws(()=>query({channel:'shared'}),{code:'CHANNEL_AMBIGUOUS'});
  for(const args of [{n:0},{n:-1},{n:1.5},{n:'2'},{channel:4},{channel:' '},{characterId:'b'}])
    assert.throws(()=>query(args),{code:'INVALID_QUERY'});
  assert.deepEqual(query({channel:'qq',n:99})[0].messages.length,26);
});

test('ordinary QQ group member triggers a real Book run with role-wide query schemas and handlers',async t=>{
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-role-channel-query-'));
  let observed;
  const account={characterId:'aiko',platform:'qq',accountId:'test'};
  const book=createBookService({dataDir,channels:{albumAccounts:()=>[account]},runtime:{run:async request=>{
    const schemas=request.toolDefinitions.filter(x=>['query_listg','query_channel'].includes(x.name));
    observed={schemas,channels:await request.tools.query_listg({}),home:await request.tools.query_channel({channel:'welcome'})};
    await request.tools.no_reply({});
    return {status:'completed'};
  }}});
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  const group=book.createConversation({title:'group',kind:'group',channel:'onebot',channelTarget:{platform:'qq',accountId:'test',kind:'group',targetId:'qq:group:55'},participantIds:['aiko'],replyEnabled:true,scheduler:{enabled:false}});
  await book.ingestChannelEvent({conversationId:group.id,messageId:'one',text:'test',sender:{id:'member',name:'访客'},mentionIds:['aiko']});
  assert.equal(observed.schemas.length,2);
  assert(observed.schemas.every(x=>x.terminate===false&&x.parameters.additionalProperties===false));
  assert(observed.channels.channels.some(x=>x.id===group.id));
  assert.equal(observed.home.channels[0].id,'welcome');
});
