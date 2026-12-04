import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
import {projectTaskReceipts} from '../src/core/task-receipts.mjs';

test('ordinary progress is a single durable Client row across progress sends, final success or failure and reopen',async t=>{
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-receipt-book-'));
  let book,fail=false,runCount=0,activeReceipt;
  const runtime={async run(req){
    runCount++;
    await req.tools.send_message({content:'稍后交付',terminate:false});
    await req.tools.send_message({content:'仍在工作',terminate:false});
    const snap=book.snapshot(),rows=snap.taskReceipts.filter(item=>item.phase==='running');
    assert.equal(rows.length,1);activeReceipt=rows[0];
    if(fail)throw Object.assign(new Error('private internals'),{code:'TEST_FAILURE'});
    await req.tools.send_message({content:'交付结果',terminate:true});
  }};
  function open(){book=createBookService({dataDir,runtime});book.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false}});}
  open();t.after(async()=>{await book.close();await rm(dataDir,{force:true,recursive:true});});
  const events=[];book.subscribe(event=>events.push(event));
  for(const expectFailure of [false,true]){
    fail=expectFailure;
    const source=await book.sendMessage({conversationId:'welcome',text:'执行任务'});
    const row=book.snapshot().taskReceipts.find(item=>item.triggerId===source.message.id);
    assert.equal(row.uid,activeReceipt.uid);
    assert.equal(row.phase,fail?'execution_failed':'delivered');
    assert.equal(row.callback,'delivered');
    assert.equal(row.execution,fail?'failed':'completed');
    assert.equal(book.snapshot().messages.filter(message=>message.id===row.uid).length,0);
    assert.doesNotMatch(JSON.stringify(row),/private internals|稍后交付/);
  }
  assert(events.some(e=>e.type==='task-receipts.changed'&&e.conversationId==='welcome'));
  const before=book.snapshot().taskReceipts;
  assert.equal(before.length,2);await book.close();open();
  assert.deepEqual(book.snapshot().taskReceipts,before);
  assert.equal(runCount,2);
});

test('a legacy delegated task replaces its run progress, stays in its source, and requires delivery evidence',()=>{
  const scope={conversationId:'source',characterId:'char',channel:'onebot',targetId:'qq-group',externalTargetId:'group',platform:'qq'};
  const task={id:'stable',revision:2,kind:'image_edit',scope,originalParentRunId:'run',originalTriggerId:'source-message',triggerId:'amendment',status:'delivered',result:{items:[]}};
  const progress={id:'progress',conversationId:'source',characterId:'char',runId:'run',completionKind:'progress'};
  const conv={id:'source',channel:'onebot',participantIds:['char'],channelTarget:scope};
  const args={tasks:[task],sends:[progress],conversationById:new Map([['source',conv]]),runFor:assert.fail,messageStatus:assert.fail};
  for(const [execution,callback,phase] of [['completed','unknown','delivery_unknown'],['failed','delivered','execution_failed'],['completed','delivered','delivered']]){
    const [row,...rest]=projectTaskReceipts({...args,receiptFor:()=>({execution,callback})});
    assert.equal(rest.length,0);assert.equal(row.uid,'stable');assert.equal(row.triggerId,'source-message');assert.equal(row.phase,phase);
  }
  const hidden={...task,title:'private title',latestMessage:'private progress'};
  for(const overrides of [{participantIds:['other']},{channelTarget:{...scope,accountId:'other'},kind:'group'}]){
    assert.deepEqual(projectTaskReceipts({...args,tasks:[hidden],sends:[],conversationById:new Map([['source',{...conv,...overrides}]]),receiptFor:assert.fail}),[]);
  }
  assert.deepEqual(projectTaskReceipts({...args,tasks:[hidden],sends:[],canView:()=>false,receiptFor:assert.fail}),[]);
  assert.deepEqual(projectTaskReceipts({...args,sends:[],conversationById:new Map([['source',{...conv,channelTarget:{...scope,targetId:'different'}}]]),receiptFor:assert.fail}),[]);
});

test('ordinary final receipt remains pending after transport acceptance and updates in place upon independent delivery confirmation',()=>{
  const progress={id:'stable-progress',runId:'origin-run',conversationId:'original',characterId:'char',completionKind:'progress',status:'completed',triggerId:'source'};
  const final={...progress,id:'real-final',completionKind:'final',published_message_ids:['first','second']};
  const foreign={...final,id:'foreign',conversationId:'other'};
  let second='accepted';
  const args={tasks:[],sends:[progress,final,foreign],conversationById:new Map([['original',{channel:'desktop'}]]),receiptFor:assert.fail,
    runFor:()=>({triggerId:'source',status:'failed',code:'DELIVERY_UNCERTAIN'}),messageStatus:(row,id)=>{
      assert.equal(row.id,'real-final');return id==='second'?second:'delivered';
    }};
  const [pending]=projectTaskReceipts(args);assert.equal(pending.phase,'delivery_unknown');assert.equal(pending.uid,progress.id);
  second='delivered';
  const [confirmed]=projectTaskReceipts(args);assert.equal(confirmed.phase,'delivered');assert.equal(confirmed.uid,pending.uid);
  const [failed]=projectTaskReceipts({...args,runFor:()=>({triggerId:'source',status:'failed',code:'MODEL_FAILURE'})});
  assert.equal(failed.phase,'execution_failed');
});


test('snapshot reuses visible source messages, batches older titles and excludes locally deleted anchors',async t=>{
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-receipt-anchors-'));
  const book=createBookService({dataDir});
  const db=new DatabaseSync(path.join(dataDir,'book.sqlite'));
  t.after(async()=>{db.close();await book.close();await rm(dataDir,{force:true,recursive:true});});
  const conv=book.getStoredConversation('welcome'),characterId=conv.participantIds[0];
  const scope={conversationId:conv.id,characterId,channel:conv.channel,requesterId:'local-owner'};
  const next=db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS n FROM messages WHERE conversation_id=?').get(conv.id).n;
  const insert=db.prepare('INSERT INTO messages(id,conversation_id,sequence,payload) VALUES(?,?,?,?)');
  for(let i=0;i<105;i++){
    const message={id:'anchor-'+i,sequence:next+i,conversationId:conv.id,status:'delivered',
      sender:{id:scope.requesterId,type:'human'},text:'公开标题 '+i};
    insert.run(message.id,conv.id,message.sequence,JSON.stringify(message));
  }
  for(const index of [0,1,2,104]){
    const task={id:'receipt-'+index,scope,kind:'delegated',revision:1,status:'cancelled',triggerId:'anchor-'+index};
    db.prepare("INSERT INTO entities(kind,id,version,payload) VALUES('async-role-task',?,1,?)").run(task.id,JSON.stringify(task));
  }
  db.prepare('INSERT INTO local_message_deletions(message_id) VALUES(?)').run('anchor-2');
  const original=DatabaseSync.prototype.prepare;
  let batches=0,singles=0;
  DatabaseSync.prototype.prepare=function(sql){
    if(sql.includes('FROM messages WHERE id IN (SELECT value FROM json_each'))batches++;
    if(sql.includes('AS localDeletion FROM messages'))singles++;
    return original.call(this,sql);
  };
  try{
    const snap=book.snapshot(),titles=Object.fromEntries(snap.taskReceipts.map(row=>[row.uid,row.title]));
    assert.equal(snap.messages.some(message=>message.id==='anchor-0'),false);
    assert.deepEqual(titles,{'receipt-0':'公开标题 0','receipt-1':'公开标题 1','receipt-2':undefined,'receipt-104':'公开标题 104'});
    assert.deepEqual([batches,singles],[1,0]);
    db.prepare("DELETE FROM entities WHERE kind='async-role-task' AND id!='receipt-104'").run();
    assert.equal(book.snapshot().taskReceipts[0].title,'公开标题 104');
    assert.deepEqual([batches,singles],[1,0]);
  }finally{DatabaseSync.prototype.prepare=original;}
});
