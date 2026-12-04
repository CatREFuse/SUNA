// Real Book Core with an isolated Runtime fixture. These checks exercise actual
// tool handlers, prompt metadata and persistent outbox receipts, not a model.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';

async function fixture(t,run,{terminate=true}={}){
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-send-termination-'));
  let runtimeCalls=0;
  const book=createBookService({dataDir,runtime:{run:async request=>{runtimeCalls++;return run(request);}},toolServices:{characterLibrary:{listEmojis:async()=>({items:[]})}}});
  book.setSettings({toneEnabled:false,background:{diaryEnabled:false}});
  book.publishPrompt({scope:'tool',name:'send_message',metadata:{terminate}});
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  function outboxCount(){const db=new DatabaseSync(path.join(dataDir,'book.sqlite'),{readOnly:true});try{return db.prepare("SELECT count(*) n FROM entities WHERE kind='outbox-task'").get().n;}finally{db.close();}}
  async function send(expected='completed'){
    const value=await book.sendMessage({conversationId:'welcome',text:'isolated tool-contract request'});
    assert.equal(value.runs[0].status,expected,value.runs[0].error);return value;
  }
  return {book,send,outboxCount,runtimeCalls:()=>runtimeCalls};
}

test('default terminal configuration allows explicit false progress, a real Core tool, then true final result',async t=>{
  const order=[];let progress,final;
  const f=await fixture(t,async request=>{
    const definition=request.toolDefinitions.find(tool=>tool.name==='send_message');
    assert.equal(definition.terminate,true);assert.equal(definition.parameters.properties.terminate.type,'boolean');
    assert.match(definition.description,/terminate:false/);assert.match(definition.description,/terminate:true/);
    progress=await request.tools.send_message({content:'<dialog>isolated progress</dialog>',terminate:false});order.push('progress');assert.equal(progress.terminate,false);
    await request.tools.recall_memory({query:'isolated local query'});order.push('tool');
    final=await request.tools.send_message({content:'<dialog>isolated verified result</dialog>',terminate:true});order.push('final');assert.equal(final.terminate,true);
    return {sessionId:'isolated-session'};
  });
  await f.send();assert.deepEqual(order,['progress','tool','final']);assert.notEqual(progress.task_id,final.task_id);assert.equal(f.outboxCount(),2);
  assert.equal(f.book.snapshot().messages.filter(message=>message.role==='assistant').length,2);assert.equal(f.runtimeCalls(),1);
  assert.equal(f.book.snapshot().prompts.find(prompt=>prompt.id==='*:tool:send_message').metadata.terminate,true,'per-call decisions must not edit the saved default');
});

test('omitted terminate stays absent from receipts and preserves each configured default',async t=>{
  for(const terminate of [true,false]){
    let receipt;
    const f=await fixture(t,async request=>{
      assert.equal(request.toolDefinitions.find(tool=>tool.name==='send_message').terminate,terminate);
      receipt=await request.tools.send_message({content:'<dialog>isolated default</dialog>'});
      assert.equal(Object.hasOwn(receipt,'terminate'),false);return {};
    },{terminate});
    await f.send();assert.equal(Object.hasOwn(receipt,'terminate'),false);assert.equal(f.outboxCount(),1);
  }
});

test('explicit true can end a send whose saved configuration is nonterminal',async t=>{
  let receipt;
  const f=await fixture(t,async request=>{
    assert.equal(request.toolDefinitions.find(tool=>tool.name==='send_message').terminate,false);
    receipt=await request.tools.send_message({content:'<dialog>isolated final</dialog>',terminate:true});return {};
  },{terminate:false});
  await f.send();assert.equal(receipt.terminate,true);assert.equal(f.outboxCount(),1);
});

test('nonboolean choices are rejected before outbox creation, while strict booleans remain valid',async t=>{
  let rejected=0;
  const f=await fixture(t,async request=>{
    for(const terminate of [null,'false','true',0,1,[],{}]){
      await assert.rejects(request.tools.send_message({content:'<dialog>must not send</dialog>',terminate}),error=>/terminate|终止/iu.test(error.message));
      rejected++;assert.equal(f.outboxCount(),0);
    }
    await request.tools.no_reply({reason:'isolated invalid input checks complete'});return {};
  });
  await f.send('silent');assert.equal(rejected,7);assert.equal(f.outboxCount(),0);assert.equal(f.book.snapshot().messages.filter(message=>message.role==='assistant').length,0);
});

test('replayed progress keeps its original receipt until a distinct final message is accepted',async t=>{
  const receipts=[];
  const f=await fixture(t,async request=>{
    const common={content:'<dialog>isolated once</dialog>',idempotencyKey:'same-business-message'};
    receipts.push(await request.tools.send_message({...common,terminate:false}));
    receipts.push(await request.tools.send_message({...common,terminate:true}));
    receipts.push(await request.tools.send_message(common));
    receipts.push(await request.tools.send_message({...common,terminate:false}));
    await request.tools.send_message({content:'<dialog>isolated final</dialog>',idempotencyKey:'separate-final',terminate:true});
    return {};
  });
  await f.send();assert.equal(new Set(receipts.map(receipt=>receipt.task_id)).size,1);assert.deepEqual(receipts.map(receipt=>receipt.duplicate),[false,true,true,true]);
  assert.ok(receipts.every(receipt=>receipt.terminate===false));
  assert.equal(f.outboxCount(),2);assert.deepEqual(f.book.snapshot().messages.filter(message=>message.role==='assistant').map(message=>message.text),['isolated once','isolated final']);assert.equal(f.runtimeCalls(),1);
});
