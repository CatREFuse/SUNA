import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
async function fixture(t,options={}){const dataDir=await mkdtemp(path.join(tmpdir(),'suna-conversation-lifecycle-'));let service=createBookService({dataDir,...options});t.after(async()=>{await service.close();await rm(dataDir,{recursive:true,force:true});});return {get book(){return service;},dataDir,async reopen(edit){await service.close();if(edit){const db=new DatabaseSync(path.join(dataDir,'book.sqlite'));try{edit(db);}finally{db.close();}}service=createBookService({dataDir,...options});}};}
const conv=(f,id)=>f.book.snapshot().conversations.find(c=>c.id===id);
const insertEntity=(db,value)=>db.prepare('INSERT INTO entities(kind,id,version,payload) VALUES(?,?,?,?)').run('conversation',value.id,value.version??1,JSON.stringify(value));

test('default pins migrate once and a cancelled pin stays cancelled across reopening',async t=>{
 const f=await fixture(t);const initial=conv(f,'welcome');assert.equal(initial.pinned,true);assert.equal(initial.active,true);assert.ok(initial.pinnedAt);assert.equal(f.book.snapshot().capabilities.conversationLifecycleV1,true);
 const unpinned=f.book.updateConversation(initial.id,{pinned:false,expectedVersion:initial.version});assert.equal(unpinned.pinned,false);assert.equal(unpinned.pinnedAt,null);
 await f.reopen();assert.equal(conv(f,initial.id).pinned,false);assert.equal(conv(f,initial.id).pinnedAt,null);
 const pinned=f.book.updateConversation(initial.id,{pinned:true,expectedVersion:conv(f,initial.id).version,pinnedAt:'forged-time'});assert.notEqual(pinned.pinnedAt,'forged-time');
 await f.reopen();assert.equal(conv(f,initial.id).pinned,true);assert.equal(conv(f,initial.id).pinnedAt,pinned.pinnedAt);
});

test('legacy duplicates bind one active private session, retain history and reject writes to the inactive session',async t=>{
 const f=await fixture(t);await f.reopen(db=>{
  const welcome=JSON.parse(db.prepare("SELECT payload FROM entities WHERE kind='conversation' AND id='welcome'").get().payload);welcome.createdAt='2020-01-01T00:00:00Z';delete welcome.pinned;delete welcome.pinnedAt;
  db.prepare("UPDATE entities SET payload=? WHERE kind='conversation' AND id='welcome'").run(JSON.stringify(welcome));
  insertEntity(db,{...welcome,id:'legacy-newer',createdAt:'2025-01-01T00:00:00Z',lastMessageAt:'2025-01-02T00:00:00Z'});
  db.prepare("DELETE FROM entities WHERE kind='desktop-direct-session' OR (kind='meta' AND id='conversation-lifecycle-v1')").run();
  for(const id of ['welcome','legacy-newer']){const message={id:'history-'+id,conversationId:id,sequence:1,text:id,createdAt:'2025-01-01T00:00:00Z',sender:{type:'human',id:'local-owner'},role:'user',status:'delivered'};db.prepare('INSERT INTO messages(id,conversation_id,sequence,payload) VALUES(?,?,?,?)').run(message.id,id,1,JSON.stringify(message));}
 });
 assert.equal(conv(f,'legacy-newer').active,true);assert.equal(conv(f,'welcome').active,false);assert.equal(conv(f,'welcome').activeConversationId,'legacy-newer');assert.equal(conv(f,'welcome').inactiveReason,'duplicate-direct');assert.equal(conv(f,'welcome').pinned,false);
 const before=structuredClone(f.book.snapshot().messages);assert.equal(before.length,2);
 await assert.rejects(f.book.sendMessage({conversationId:'welcome',text:'must not append'}),{code:'CONVERSATION_INACTIVE'});
 await assert.rejects(f.book.sendEmoji({conversationId:'welcome',characterId:'aiko',emojiId:'anything',requestId:'inactive-emoji'}),{code:'CONVERSATION_INACTIVE'});
 await assert.rejects(f.book.sendPluginTTM({conversationId:'welcome',characterId:'aiko',pluginId:'suna-fixture',deliveryId:'inactive-plugin',content:'must not steer',mode:'steer'}),{code:'CONVERSATION_INACTIVE'});
 for(const pinned of [true,false])assert.throws(()=>f.book.updateConversation('welcome',{pinned,expectedVersion:conv(f,'welcome').version}),{code:'CONVERSATION_INACTIVE'});assert.deepEqual(f.book.snapshot().messages,before);
 for(let i=0;i<10;i++)assert.equal(f.book.createConversation({kind:'direct',channel:'desktop',participantIds:['aiko']}).id,'legacy-newer');
 await f.reopen(db=>{const row=db.prepare("SELECT payload FROM entities WHERE kind='conversation' AND id='welcome'").get();const value=JSON.parse(row.payload);value.lastMessageAt='2099-01-01T00:00:00Z';db.prepare("UPDATE entities SET payload=? WHERE kind='conversation' AND id='welcome'").run(JSON.stringify(value));});
 assert.equal(conv(f,'legacy-newer').active,true,'the binding cannot drift to a historical session with newer metadata');assert.deepEqual(f.book.snapshot().messages,before);
});

test('pin CAS validates booleans and preserves state after stale or unversioned changes',async t=>{
 const f=await fixture(t),current=conv(f,'welcome');
 for(const pinned of ['true',0,null,{},[]])assert.throws(()=>f.book.updateConversation(current.id,{pinned,expectedVersion:current.version}),{code:'INVALID_CONVERSATION_PIN'});
 assert.throws(()=>f.book.updateConversation(current.id,{pinned:false}),{code:'EXPECTED_VERSION_REQUIRED'});
 const first=f.book.updateConversation(current.id,{pinned:false,expectedVersion:current.version});assert.throws(()=>f.book.updateConversation(current.id,{pinned:true,expectedVersion:current.version}),{code:'VERSION_CONFLICT'});assert.equal(conv(f,current.id).pinned,false);assert.equal(conv(f,current.id).version,first.version);
});

test('legacy shortcut migration pins at most the original first three roles and respects explicit unpin',async t=>{
 const f=await fixture(t),ids=['welcome'];
 for(let i=0;i<3;i++){const person=f.book.createCharacter({name:'Role '+i});ids.push(f.book.createConversation({participantIds:[person.id]}).id);}
 await f.reopen(db=>{
  db.prepare("DELETE FROM entities WHERE kind='meta' AND id='conversation-lifecycle-v1'").run();
  const row=db.prepare("SELECT payload FROM entities WHERE kind='conversation' AND id=?").get(ids[2]);const value=JSON.parse(row.payload);value.pinned=false;value.pinnedAt=null;db.prepare("UPDATE entities SET payload=? WHERE kind='conversation' AND id=?").run(JSON.stringify(value),ids[2]);
 });
 assert.deepEqual(ids.map(id=>conv(f,id).pinned),[true,true,false,false]);
});

test('startup cannot publish an old accepted outbox task into an inactive private history',async t=>{
 const f=await fixture(t);f.book.setSettings({background:{enabled:false,diaryEnabled:false}});
 await f.reopen(db=>{
  const original=JSON.parse(db.prepare("SELECT payload FROM entities WHERE kind='conversation' AND id='welcome'").get().payload);
  insertEntity(db,{...original,id:'active-new',createdAt:'2090-01-01T00:00:00Z'});
  db.prepare("UPDATE entities SET payload=? WHERE kind='desktop-direct-session' AND id='aiko'").run(JSON.stringify({id:'aiko',conversationId:'active-new'}));
  const task={id:'old-accepted',characterId:'aiko',conversationId:'welcome',runId:'legacy-run',content:'<dialog>must not publish</dialog>',skipTone:true,status:'accepted',published_message_ids:[],createdAt:'2020-01-01T00:00:00Z'};
  db.prepare('INSERT INTO entities(kind,id,version,payload) VALUES(?,?,?,?)').run('outbox-task',task.id,1,JSON.stringify(task));
 });
 await f.book.start();
 for(let i=0;i<50&&f.book.getSendTask('old-accepted').status!=='failed';i++)await new Promise(resolve=>setImmediate(resolve));
 assert.equal(f.book.getSendTask('old-accepted').status,'failed');assert.equal(f.book.getSendTask('old-accepted').error_code,'CONVERSATION_INACTIVE');assert.equal(f.book.snapshot().messages.length,0);
});

test('group and Channel private pins stay independent of each role single local private session',async t=>{
 const f=await fixture(t),person=f.book.createCharacter({name:'Second'}),local=f.book.createConversation({kind:'direct',participantIds:[person.id]}),group=f.book.createConversation({kind:'group',participantIds:['aiko',person.id]}),channelA=f.book.createConversation({kind:'direct',channel:'onebot',participantIds:[person.id],channelTarget:{platform:'qq',accountId:'account-a',kind:'private',targetId:'qq:private:1001',externalTargetId:'1001'}}),channelB=f.book.createConversation({kind:'direct',channel:'onebot',participantIds:[person.id],channelTarget:{platform:'qq',accountId:'account-a',kind:'private',targetId:'qq:private:1002',externalTargetId:'1002'}});
 for(const value of [local,group,channelA,channelB]){assert.equal(value.active,true);const pinned=f.book.updateConversation(value.id,{pinned:true,expectedVersion:value.version});assert.equal(pinned.pinned,true);}
 assert.equal(f.book.createConversation({kind:'direct',participantIds:[person.id]}).id,local.id);
 await f.reopen();for(const value of [local,group,channelA,channelB])assert.equal(conv(f,value.id).pinned,true);
 assert.equal(f.book.snapshot().conversations.filter(c=>c.channel==='desktop'&&c.kind==='direct'&&c.participantIds[0]===person.id&&c.active).length,1);
});

test('built-in diary scheduling uses the active private session instead of the first historical row',async t=>{
 const f=await fixture(t,{clock:()=> '2026-11-05T22:59:00.000Z'});f.book.setSettings({timeZone:'UTC',background:{enabled:true,diaryEnabled:true}});f.book.updateCharacter('aiko',{background:{dreamCron:''}});
 await f.reopen(db=>{
  const original=JSON.parse(db.prepare("SELECT payload FROM entities WHERE kind='conversation' AND id='welcome'").get().payload);
  insertEntity(db,{...original,id:'active-diary'});
  db.prepare("UPDATE entities SET payload=? WHERE kind='desktop-direct-session' AND id='aiko'").run(JSON.stringify({id:'aiko',conversationId:'active-diary'}));
  const message={id:'diary-input',conversationId:'active-diary',sequence:1,text:'Diary input',createdAt:'2026-11-05T22:00:00.000Z',sender:{type:'human',id:'local-owner'},role:'user',status:'delivered'};db.prepare('INSERT INTO messages(id,conversation_id,sequence,payload) VALUES(?,?,?,?)').run(message.id,message.conversationId,1,JSON.stringify(message));
 });
 await f.book.start();const tasks=f.book.listActivities().tasks.filter(task=>task.type==='diary_cycle');assert.equal(tasks.length,1);assert.equal(tasks[0].conversationId,'active-diary');
});

test('isolated seeded test sessions bind their explicit source rather than the welcome placeholder',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'suna-lifecycle-seed-'));const book=createBookService({dataDir:dir,testMode:true,seed:{character:{id:'aiko',name:'Test',createdAt:'2000-01-01T00:00:00Z'},conversation:{id:'test-source',createdAt:'2000-01-01T00:00:00Z'},messages:[]}});t.after(async()=>{await book.close();await rm(dir,{recursive:true,force:true});});
 assert.equal(book.snapshot().conversations.find(c=>c.id==='test-source').active,true);assert.equal(book.snapshot().conversations.length,1);
});
