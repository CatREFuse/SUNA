import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createBookService} from '../src/core/book-service.mjs';
import {validMemoryAction} from '../plugins/suna-dsh/memory-action.mjs';
import {workMemorySourceChannel,normalizeWorkMemoryEntry} from '../src/core/work-memory-entry.mjs';

test('memory actions expose a single tool and reject ambient authorities',()=>{
  const request={inputSource:{kind:'suna-memory-action',deliveryId:'ttm_'+'f'.repeat(64)}},tools=['add_work_memory'];
  assert.ok(validMemoryAction(request,tools));
  for(const supplied of [[],['send_message'],[...tools,'send_message'],['add_work_memory','add_work_memory']])
    assert.equal(validMemoryAction(request,supplied),false);
  for(const extension of [{runtimeNative:{}},{nativeTools:[]},{runtimePermissionPreset:'admin'},
    {imageAccess:{}},{roleSkillIds:['skill']},{a2a:{}},{inputSource:{...request.inputSource,pluginId:'fake'}}])
    assert.equal(validMemoryAction({...request,...extension},tools),false);
});

test('trusted channel stamping preserves legacy input and counts the stored four fields',()=>{
  const channel=workMemorySourceChannel({id:'conversation',channel:'onebot',kind:'group',title:'春游群',
    channelTarget:{platform:'qq',accountId:'bot',externalTargetId:'123'}});
  assert.deepEqual(channel,{conversationId:'conversation',kind:'group',platform:'qq',label:'QQ群聊·春游群',accountId:'bot',targetId:'123'});
  const note=normalizeWorkMemoryEntry({text:'大家决定去公园。',sourceChannel:{label:'其他群'}},{channel});
  assert.equal(note.where,channel.label);
  assert.deepEqual(normalizeWorkMemoryEntry(note,{channel}),note);
  assert.throws(()=>normalizeWorkMemoryEntry({...note,what:'猫'.repeat(100)},{channel}),{code:'WORK_MEMORY_ENTRY_TOO_LONG'});
});

test('idle action retains a buried original trigger and reports a missing write only in diagnostics',{timeout:30000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'suna-memory-action-failure-'));
  let now=Date.now(),timer,db,action;
  const runtime={async run(request){
    if(request.inputSource?.kind==='suna-memory-action'){action=request;return {text:'完成'};}
    // Other participants can be active while this model is working. The default
    // hundred-row history window will no longer contain the original question.
    const source=JSON.parse(db.prepare("SELECT payload FROM messages WHERE conversation_id='welcome' ORDER BY sequence DESC LIMIT 1").get().payload);
    const insert=db.prepare('INSERT INTO messages VALUES(?,?,?,?)');
    for(let i=1;i<=105;i++){
      const row={...source,id:'other-'+i,sequence:source.sequence+i,text:'无关消息',blocks:[{type:'text',text:'无关消息'}]};
      insert.run(row.id,'welcome',row.sequence,JSON.stringify(row));
    }
    await request.tools.send_message({content:'记得约定。'});
    return {};
  }};
  const book=createBookService({dataDir:root,runtime,clock:()=>new Date(now).toISOString(),idleMemoryTimers:{
    setTimeout(fn){timer=fn;return fn;},clearTimeout(fn){if(fn===timer)timer=undefined;}}});
  t.after(async()=>{await book.close();db?.close();await rm(root,{recursive:true,force:true});});
  db=new DatabaseSync(path.join(root,'book.sqlite'));
  book.setSettings({toneEnabled:false});
  const initial=await book.sendMessage({conversationId:'welcome',text:'源消息：周末约定'});
  assert.equal(initial.runs[0].status,'completed');
  now+=120000;assert.equal(typeof timer,'function');timer();
  let run;
  const deadline=Date.now()+5000;
  do{
    await new Promise(resolve=>setTimeout(resolve,10));
    if(action){const row=db.prepare('select payload from runs where id=?').get(action.runId);run=row&&JSON.parse(row.payload);}
  }while(Date.now()<deadline&&run?.status!=='failed');
  assert.equal(run?.code,'WORK_MEMORY_NOT_WRITTEN');
  assert.match(action.developerPrompt,/源消息：周末约定/);assert.match(action.developerPrompt,/记得约定/);
  assert.doesNotMatch(action.developerPrompt,/无关消息/);
  const conversation=JSON.parse(db.prepare("select payload from entities where kind='conversation' and id='welcome'").get().payload);
  assert.equal(conversation.lastError??null,null);
  assert.equal(db.prepare("select count(*) n from messages where conversation_id='welcome' and json_extract(payload,'$.role')='assistant'").get().n,1);
});
