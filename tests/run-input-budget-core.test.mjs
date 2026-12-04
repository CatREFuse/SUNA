import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
const digest=text=>createHash('sha256').update(text).digest('hex');
const limits={text:{maxInputTokens:1000000,historyMaxMessages:1,historyMaxTokens:4096},images:{supported:false}};
async function fixture(t,run,channels){const dataDir=await mkdtemp(path.join(tmpdir(),'suna-input-core-'));let book;book=createBookService({dataDir,channels,runtime:{run:args=>run(args,book,dataDir)}});book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false}});book.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'qq',accountId:'fixture',userId:'bot'}]});book.publishPrompt({characterId:'aiko',scope:'runtime',name:'user_input',content:'{{recent_messages}}\n{{user_input}}'});const conversation=book.createConversation({title:'fixture',kind:'group',channel:'onebot',participantIds:['aiko'],scheduler:{enabled:false},channelTarget:{platform:'qq',accountId:'fixture',kind:'group',targetId:'fixture'}});t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});return {book,conversation,dataDir,incoming:(id,extra={})=>book.ingestChannelEvent({conversationId:conversation.id,messageId:id,text:id,sender:{id:'visitor',name:'visitor'},...extra})};}
const rows=(dir,sql)=>{const db=new DatabaseSync(path.join(dir,'book.sqlite'),{readOnly:true});try{return db.prepare(sql).all();}finally{db.close();}};

test('Core prepares projected prompts before logging and only admits the final digest, without deleting history',async t=>{
 let prepared,oldInput,currentId;
 const f=await fixture(t,async(args,book,dir)=>{
  oldInput=args.inputPrompt;prepared=await args.prepareInput({limits,measure:({messages})=>messages.length>2?limits.text.maxInputTokens+1:1,signal:args.signal});currentId=prepared.messages.at(-1).id;
  assert.equal(prepared.messages.length,2);assert.ok(oldInput.includes('discarded-history'));assert.ok(!prepared.inputPrompt.includes('discarded-history'));
  args.onEvent({type:'input-admitted',contextId:args.contextId,inputDigest:digest(oldInput),messageId:'wrong',sessionId:'s'});
  assert.equal(book.snapshot().runs.find(x=>x.contextId===args.contextId)?.admissionId,undefined);
  args.onEvent({type:'input-admitted',contextId:args.contextId,inputDigest:digest(prepared.inputPrompt),messageId:'right',sessionId:'s'});
  await args.tools.no_reply({});return {sessionId:'s'};
 });
 await f.incoming('discarded-history',{dispatch:false});await f.incoming('retained-history',{dispatch:false});await f.incoming('current-trigger',{mentionIds:['aiko']});
 const run=f.book.snapshot().runs.find(x=>x.conversationId===f.conversation.id);assert.equal(run.status,'silent');assert.equal(run.admissionId,'right');assert.deepEqual(run.admittedSourceIds,[currentId]);
 const messages=rows(f.dataDir,'SELECT payload FROM messages').map(x=>JSON.parse(x.payload));assert.ok(messages.some(x=>x.text==='discarded-history'));
 const events=rows(f.dataDir,"SELECT payload FROM logs WHERE event='request.started'").map(x=>JSON.parse(x.payload));assert.equal(events.length,1);assert.equal(events[0].inputPrompt,prepared.inputPrompt);assert.ok(!events[0].inputPrompt.includes('discarded-history')); 
});

test('failed preparation cannot consume claimed sources even if a stale admission callback follows',async t=>{
 const f=await fixture(t,async args=>{try{await args.prepareInput({limits:{...limits,text:{...limits.text,maxInputTokens:0}},measure:()=>{throw Object.assign(new Error('fixture source unavailable'),{code:'RUN_INPUT_SOURCE_MISSING'});},signal:args.signal});assert.fail('must fail');}catch(error){assert.equal(error.code,'RUN_INPUT_SOURCE_MISSING');args.onEvent({type:'input-admitted',contextId:args.contextId,inputDigest:digest(args.inputPrompt),messageId:'stale',sessionId:'s'});throw error;}});
 await f.incoming('current-trigger',{mentionIds:['aiko']});const run=f.book.snapshot().runs.find(x=>x.conversationId===f.conversation.id);assert.equal(run.code,'RUN_INPUT_SOURCE_MISSING');assert.equal(run.admissionId,undefined);
 assert.ok(rows(f.dataDir,'SELECT admission_id FROM group_dispatch').every(x=>x.admission_id===null));
});

test('Channel overflow repeatedly trims history and removes the quoted body from every prompt layer',async t=>{
 const attempts=[];
 const budget=2500;
 const f=await fixture(t,async args=>{
  const prepared=await args.prepareInput({limits:{...limits,text:{maxInputTokens:budget}},signal:args.signal,measure:({messages,prompt,developerPrompt,inputPrompt})=>{
   const layers=[prompt,developerPrompt,inputPrompt];
   attempts.push({texts:messages.map(message=>message.text),layers});
   return Buffer.byteLength(inputPrompt);
  }});
  assert.ok(Buffer.byteLength(prepared.inputPrompt)<=budget);
  const group=JSON.parse(prepared.inputPrompt.match(/<suna_channel_group>\n(.*?)\n<\/suna_channel_group>/s)[1]);
  assert.deepEqual(group.messages.map(message=>message.id),prepared.retainedMessageIds);
  return args.tools.no_reply({});
 });
 f.book.publishPrompt({characterId:'aiko',scope:'runtime',name:'user_input',content:'{{recent_messages}}\n{{user_input}}\n{{message_context}}'});
 const oldest='oldest-body '+ 'a'.repeat(600),quoted='quoted-body '+ 'b'.repeat(700);
 await f.incoming('oldest',{text:oldest,dispatch:false});
 const {message:parent}=await f.incoming('parent',{text:quoted,dispatch:false});
 await f.incoming('newest-history',{dispatch:false});
 await f.incoming('complete-current-trigger',{mentionIds:['aiko'],replyToMessageId:parent.id});
 assert.equal(f.book.snapshot().runs.find(run=>run.conversationId===f.conversation.id).status,'silent');
 assert.deepEqual(attempts.map(attempt=>attempt.texts),[
  [oldest,quoted,'newest-history','complete-current-trigger'],
  [quoted,'newest-history','complete-current-trigger'],
  ['newest-history','complete-current-trigger'],
 ],'measured input bytes per attempt: '+attempts.map(attempt=>Buffer.byteLength(attempt.layers[2])).join(', '));
 assert.match(attempts[0].layers[2],/quoted-body/);
 assert.doesNotMatch(attempts.at(-1).layers.join('\n'),/oldest-body|quoted-body/);
 assert.match(attempts.at(-1).layers[2],/complete-current-trigger/);
});

test('Channel overflow sends the complete protected trigger even when its estimate still exceeds budget',async t=>{
 const attempts=[];
 const current='current-body '+ 'c'.repeat(1500);
 const f=await fixture(t,async args=>{const prepared=await args.prepareInput({limits:{...limits,text:{maxInputTokens:1000}},signal:args.signal,measure:({messages,inputPrompt})=>{
  attempts.push(messages.map(message=>message.text));
  assert.ok(inputPrompt.includes(current));
  return Buffer.byteLength(inputPrompt);
 }});assert.ok(prepared.inputPrompt.includes(current));await args.tools.no_reply({});return {};});
 await f.incoming('older-history',{dispatch:false});
 await f.incoming('newer-history',{dispatch:false});
 await f.incoming('trigger',{text:current,mentionIds:['aiko']});
 const run=f.book.snapshot().runs.find(item=>item.conversationId===f.conversation.id);
 assert.equal(run.status,'silent');
 assert.equal(run.admissionId,undefined);
 assert.deepEqual(attempts,[
  ['older-history','newer-history',current],
  ['newer-history',current],
  [current],
 ]);
});

test('oversized working memory is recoverable through the same role tool after measured admission',async t=>{
 const summary='卷积记录🌧️。'.repeat(5000);
 const large='新记忆😀'.repeat(5000);
 let inspected=false,roleError;
 const f=await fixture(t,async args=>{
  try{
  const prepared=await args.prepareInput({limits,signal:args.signal,measure:({inputPrompt})=>Buffer.byteLength(inputPrompt)});
  const projected=JSON.parse(prepared.inputPrompt.match(/<memory>(.*?)<\/memory>/s)[1]);
  assert.ok(Buffer.byteLength(JSON.stringify(projected))<=limits.text.historyMaxTokens);
  assert.equal(projected.in_time.length,5);
  assert.equal(projected.in_time.at(-1).id,'fixture-5');
  assert.equal(projected.in_time.at(-2).desc,'small4');
  const ref=projected.source.workRef;
  for(const [section,expected] of [['summary',summary],['fixture-5',large]]){
    let text='',offset=0;
    for(;;){
      const page=await args.tools.recall_memory({workRef:ref,section,offset});text+=page.text;
      if(page.eof)break;
      assert.ok(page.nextOffset>offset);offset=page.nextOffset;
    }
    assert.equal(text,expected);
  }
  await assert.rejects(args.tools.recall_memory({workRef:'foreign',section:'summary'}),{code:'WORK_MEMORY_REFERENCE_INVALID'});
  inspected=true;
  await args.tools.no_reply({});
  }catch(error){roleError=error;throw error;}
 },{permissionStatus:()=>({ready:true})});
 const db=new DatabaseSync(path.join(f.dataDir,'book.sqlite'));
 try{
  db.prepare("UPDATE entities SET payload=json_set(payload,'$.workSummary',?) WHERE kind='character' AND id='aiko'").run(summary);
  for(let i=0;i<6;i++){
    const id='fixture-'+i;
    db.prepare("INSERT INTO entities(kind,id,version,payload) VALUES('memory',?,1,?)").run(id,JSON.stringify({id,characterId:'aiko',time:'2026-11-25T00:00:00.000Z',desc:i===5?large:'small'+i}));
  }
 }finally{db.close();}
 f.book.setPermission({characterId:'aiko',tool:'recall_memory',scope:'role',field:'group',value:'everyone',expectedVersion:f.book.getPermissions().version});
 f.book.publishPrompt({characterId:'aiko',scope:'runtime',name:'user_input',content:'<memory>{{work_memory}}</memory>\n{{user_input}}'});
 await f.incoming('budgeted-trigger',{mentionIds:['aiko']});
 if(roleError)throw roleError;
 assert.ok(inspected);
});

test('work memory references are scoped by role, stay stable for unchanged snapshots and do not cut emoji in half',async()=>{
 const {createRunWorkMemory}=await import('../src/core/run-work-memory.mjs');
 const original={convolution:'🌙'.repeat(10000),in_time:[{id:'single',time:'now',desc:'🌧'.repeat(20000)}]};
 const first=createRunWorkMemory('one'),other=createRunWorkMemory('two');
 const view=first.project(original,1024);
 const ref=view.source.workRef;
 assert.equal(view.in_time.length,1);
 assert.equal(first.read({workRef:ref,section:'single',limit:1}).text,'🌧');
 assert.throws(()=>first.read({workRef:ref,section:'single',offset:1}),{code:'WORK_MEMORY_REFERENCE_INVALID'});
 assert.notEqual(other.project(original,1024).source.workRef,ref);
 assert.throws(()=>other.read({workRef:ref}),{code:'WORK_MEMORY_REFERENCE_INVALID'});
 assert.equal(createRunWorkMemory('one').project(structuredClone(original),1024).source.workRef,ref);
 assert.equal(first.project(original,1024,{canRead:false}).source.workRef,undefined);
 assert.throws(()=>first.read({workRef:ref}),{code:'WORK_MEMORY_REFERENCE_INVALID'});
 assert.equal(first.project({...original,convolution:'changed'},1024).convolution,'changed');
 assert.throws(()=>first.read({workRef:ref}),{code:'WORK_MEMORY_REFERENCE_INVALID'});
});

test('compacted structured work memory is recoverable by entry ID with all four fields',async()=>{
 const {createRunWorkMemory}=await import('../src/core/run-work-memory.mjs');
 const reader=createRunWorkMemory('one');
 const note={who:'我',where:'书房',what:'读了一本书📚',feel:'高兴'};
 const view=reader.project({convolution:'',in_time:[{id:'structured',time:'now',...note}]},1024,{compact:true});
 const {workRef}=view.source;
 let offset=0,text='';
 while(true){
   const page=reader.read({workRef,section:'structured',offset,limit:5});
   text+=page.text;
   if(page.eof)break;
   offset=page.nextOffset;
 }
 assert.deepEqual(JSON.parse(text),note);
});
