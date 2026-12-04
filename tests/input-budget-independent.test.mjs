import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createBookService} from '../src/core/book-service.mjs';
import {prepareRunInput} from '../src/core/run-input-budget.mjs';

const digest=value=>createHash('sha256').update(value).digest('hex');
const limits={text:{maxInputTokens:1000000,historyMaxMessages:0,historyMaxTokens:0},images:{supported:false}};
async function fixture(t,runtime){
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'input-budget-independent-'));
  const book=createBookService({dataDir,runtime});
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false}});
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  return book;
}

test('independent input budget: all direct-claimed pending sources survive zero history allowance and only final digest is admitted/logged',async t=>{
  let prepared;
  const book=await fixture(t,{run:async request=>{
    prepared=await request.prepareInput({limits,measure:()=>1,signal:request.signal});
    request.onEvent({type:'input-admitted',contextId:request.contextId,inputDigest:'invalid-old-digest',messageId:'invalid',sessionId:'fixture-session'});
    request.onEvent({type:'input-admitted',contextId:request.contextId,inputDigest:digest(prepared.inputPrompt),messageId:'valid',sessionId:'fixture-session'});
    await request.tools.no_reply({});return {sessionId:'fixture-session'};
  }});
  book.setSettings({groupScheduler:{enabled:true,idleMs:1000,maxWaitMs:2000}});
  const conv=book.createConversation({kind:'group',participantIds:['aiko']});
  const ids=[];
  for(let i=0;i<3;i++)ids.push((await book.sendMessage({conversationId:conv.id,text:'pending-'+i})).message.id);
  const result=await book.sendMessage({conversationId:conv.id,text:'direct-now',mentionIds:['aiko']});ids.push(result.message.id);
  assert.equal(result.runs.length,1);assert.equal(result.runs[0].status,'silent');
  assert.deepEqual(new Set(prepared.protectedMessageIds),new Set(ids));
  assert.deepEqual(new Set(prepared.retainedMessageIds),new Set(ids));
  assert.deepEqual(new Set(result.runs[0].admittedSourceIds),new Set(ids));
  assert.equal(result.runs[0].admissionId,'valid');
  const log=book.getLogs().filter(row=>row.event==='request.started');assert.equal(log.length,1);assert.equal(log[0].payload.inputPrompt,prepared.inputPrompt);
  assert.equal(book.snapshot().messages.filter(message=>message.conversationId===conv.id).length,4);
});

test('independent input budget: protected oversize reaches the runtime and releases Core execution for a subsequent visible send',async t=>{
  let calls=0;
  const book=await fixture(t,{run:async request=>{
    calls++;
    const prepared=await request.prepareInput({limits:calls===1?{...limits,text:{...limits.text,maxInputTokens:0}}:limits,measure:()=>1,signal:request.signal});
    assert.equal(prepared.messages.length,1);
    await request.tools.send_message({content:'<dialog>subsequent successful reply</dialog>'});
    return {};
  }});
  const first=await book.sendMessage({conversationId:'welcome',text:'protected first input'});
  assert.equal(first.runs[0].status,'completed');assert.equal(first.runs[0].admissionId,undefined);
  assert.equal(book.snapshot().activity.length,0);
  const second=await book.sendMessage({conversationId:'welcome',text:'second input'});
  assert.equal(calls,2);assert.equal(second.runs[0].status,'completed');assert.equal(book.snapshot().activity.length,0);
  assert.ok(book.snapshot().messages.some(message=>message.id===first.message.id&&message.text==='protected first input'));
  assert.ok(book.snapshot().messages.some(message=>message.text==='subsequent successful reply'&&message.status==='delivered'));
});

test('independent input budget: abort after verified image preload during measurement erases every buffer and leaves original source intact',async()=>{
  const controller=new AbortController(),buffers=[];
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNwCU0DAAHgAQCQ29g+AAAAAElFTkSuQmCC','base64');
  const messages=[1,2].map(sequence=>({id:'m'+sequence,sequence,conversationId:'c',sender:{type:'human',id:'u'},text:'image source',blocks:[{type:'image',url:'/media-local/'+'a'.repeat(64)+'.png'}]}));
  const original=structuredClone(messages);
  await assert.rejects(prepareRunInput({messages,protectedMessageIds:['m2'],limits:{text:{maxInputTokens:1000000},images:{supported:true,historyCount:2}},signal:controller.signal,
    render:retained=>({prompt:'required',inputPrompt:JSON.stringify(retained)}),measure:async()=>{assert.equal(buffers.length,2);controller.abort();return 1;},
    images:{characterId:'aiko',conversationId:'c',readStored:async()=>{const data=Buffer.from(png);buffers.push(data);return {data,descriptor:{mime:'image/png',width:1,height:1}};}}
  }));
  assert.equal(buffers.length,2);assert.ok(buffers.every(buffer=>buffer.every(byte=>byte===0)));assert.deepEqual(messages,original);
});
