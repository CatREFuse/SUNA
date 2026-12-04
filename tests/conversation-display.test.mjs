import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';

async function fixture(t,options={}){
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-conversation-display-'));
  let book=createBookService({dataDir,...options});
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  return {get book(){return book;},dataDir,async reopen(edit){await book.close();if(edit){const db=new DatabaseSync(path.join(dataDir,'book.sqlite'));try{edit(db);}finally{db.close();}}book=createBookService({dataDir,...options});}};
}
const current=(f,id)=>f.book.snapshot().conversations.find(c=>c.id===id);
const channel=(f,accountId='account-a')=>f.book.createConversation({title:'同名频道',channel:'onebot',kind:'direct',participantIds:['aiko'],channelTarget:{platform:'qq',accountId,kind:'private',targetId:`qq:${accountId}:peer`,externalTargetId:'peer'}});
const setDisplay=(f,id,value,version=current(f,id).version)=>f.book.updateConversation(id,{showInMainList:value,expectedVersion:version});

test('default display DTO is false; explicit real channel choices persist without changing account ownership',async t=>{
  const f=await fixture(t),a=channel(f),b=channel(f,'account-b');
  assert.equal(f.book.snapshot().capabilities.channelConversationMainListV1,true);
  assert.equal(current(f,'welcome').showInMainList,false);
  assert.equal(a.showInMainList,false);assert.equal(b.showInMainList,false);
  setDisplay(f,a.id,true);
  await f.reopen();
  assert.equal(current(f,a.id).showInMainList,true);assert.equal(current(f,b.id).showInMainList,false);
  for(const [id,accountId]of [[a.id,'account-a'],[b.id,'account-b']]){
    assert.equal(current(f,id).channelTarget.accountId,accountId);
    assert.equal(current(f,id).display.channel.accountId,accountId);
  }
  setDisplay(f,a.id,false);await f.reopen();assert.equal(current(f,a.id).showInMainList,false);
  await f.reopen(db=>{const row=db.prepare("SELECT payload FROM entities WHERE kind='conversation' AND id=?").get(b.id);const value=JSON.parse(row.payload);value.showInMainList=true;db.prepare("UPDATE entities SET payload=? WHERE kind='conversation' AND id=?").run(JSON.stringify(value),b.id);});
  assert.equal(current(f,b.id).showInMainList,true,'an existing explicit stored choice is not reset by startup');
});

test('display mutations reject desktop, non-boolean, unversioned and mixed policy changes without side effects',async t=>{
  const f=await fixture(t),a=channel(f),before=f.book.snapshot();
  assert.throws(()=>setDisplay(f,'welcome',true),{code:'INVALID_CONVERSATION_DISPLAY'});
  for(const value of ['true',0,1,null,undefined,{},[]])assert.throws(()=>setDisplay(f,a.id,value),{code:'INVALID_CONVERSATION_DISPLAY'});
  for(const expectedVersion of [undefined,null,0,-1,1.5,Number.MAX_SAFE_INTEGER+1,'1'])assert.throws(()=>f.book.updateConversation(a.id,{showInMainList:true,expectedVersion}),{code:'EXPECTED_VERSION_REQUIRED'});
  for(const additional of [{scheduler:{enabled:false}},{replyEnabled:false},{pinned:true},{title:'should not change'},{conversationId:'welcome'}])assert.throws(()=>f.book.updateConversation(a.id,{showInMainList:true,expectedVersion:a.version,...additional}),{code:'INVALID_CONVERSATION_DISPLAY'});
  assert.deepEqual(f.book.snapshot(),before);
});

test('display CAS conflict preserves the last acknowledged choice and emits only the affected conversation event',async t=>{
  const f=await fixture(t),a=channel(f),b=channel(f,'account-b'),events=[];
  const stop=f.book.subscribe(event=>events.push(event));
  const first=setDisplay(f,a.id,true,a.version);assert.equal(first.version,a.version+1);
  assert.deepEqual(events,[{type:'conversations.changed',conversationId:a.id}]);
  const before=current(f,a.id),other=current(f,b.id);
  assert.throws(()=>setDisplay(f,a.id,false,a.version),{code:'VERSION_CONFLICT'});
  assert.deepEqual(current(f,a.id),before);assert.deepEqual(current(f,b.id),other);assert.equal(events.length,1);
  stop();
});

test('hiding a channel conversation during its active reply preserves context, history, role state and delivery',async t=>{
  let release,started,signal;const blocked=new Promise(resolve=>release=resolve),running=new Promise(resolve=>started=resolve);
  const f=await fixture(t,{runtime:{run:async request=>{signal=request.signal;started();await blocked;await request.tools.send_message({text:'仍然正常交付'});return {sessionId:'display-isolated-session'};}},channels:{send:async()=>({ok:true,messageId:'isolated-platform-receipt'})}});
  const a=channel(f);setDisplay(f,a.id,true);
  const sending=f.book.ingestChannelEvent({conversationId:a.id,messageId:'isolated-input',text:'隔离输入',sender:{id:'fixture-human',name:'Fixture'}});
  let result;
  try{
    await running;
    const before=f.book.snapshot(),old=current(f,a.id),db=new DatabaseSync(path.join(f.dataDir,'book.sqlite'),{readOnly:true});
    try{
      const readContext=()=>db.prepare("SELECT payload FROM entities WHERE kind='context' AND json_extract(payload,'$.conversationId')=?").get(a.id)?.payload;
      const context=readContext();assert.ok(context);const hidden=setDisplay(f,a.id,false);
      assert.equal(signal.aborted,false);assert.equal(hidden.showInMainList,false);
      assert.deepEqual(hidden.channelTarget,old.channelTarget);assert.deepEqual(hidden.scheduler,old.scheduler);
      assert.equal(hidden.lastMessageAt,old.lastMessageAt);assert.equal(hidden.lastMessage,old.lastMessage);
      assert.equal(readContext(),context);
    }finally{db.close();}
    const after=f.book.snapshot();assert.deepEqual(after.messages,before.messages);assert.deepEqual(after.characters,before.characters);assert.deepEqual(after.activity,before.activity);assert.deepEqual(after.pending,before.pending);
  }finally{release();result=await sending;}
  assert.equal(result.runs[0].status,'completed');
  const delivered=f.book.snapshot().messages.find(message=>message.text==='仍然正常交付');assert.equal(delivered.status,'delivered');assert.equal(delivered.conversationId,a.id);assert.equal(current(f,a.id).showInMainList,false);
});
