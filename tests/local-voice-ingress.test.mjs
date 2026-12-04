import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {createComposerAttachments} from '../src/core/composer-attachments.mjs';

const clip = Buffer.from('524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000000','hex');

async function fixture(t, transcribeSpeech) {
  const root = await mkdtemp(path.join(tmpdir(), 'suna-local-voice-test-'));
  const composerAttachments = {}, calls = [], requests = [];
  let now = 0, alarm, timeoutId = 0, afterRun;
  const directInputTimers = {
    now: () => now,
    setTimeout(fn, delay) { alarm = {fn, due: now + delay, id: ++timeoutId}; return timeoutId; },
    clearTimeout(id) { if (alarm?.id === id) alarm = undefined; }
  };
  const runtime = { async run(request) {
    requests.push(await request.prepareInput({limits:{text:{maxInputTokens:100000}},measure:()=>1}));
    await request.tools.no_reply({});
    afterRun?.();
  } };
  const book = createBookService({dataDir:root,composerAttachments,directInputTimers,runtime,toolServices:{async transcribeSpeech(file,scope){
    assert.equal(path.extname(file),'.wav');
    assert.deepEqual(await readFile(file),clip);
    calls.push({file,lang:scope.language});
    return transcribeSpeech(scope);
  }}});
  const storage = path.join(root, 'composer');
  const store = await createComposerAttachments({root:storage,mediaDir:path.join(root,'attachments'),getConversation:id=>book.getAttachmentConversation(id)});
  Object.assign(composerAttachments,store);
  book.setSettings({background:{enabled:false,diaryEnabled:false}});
  t.after(async()=>{await book.close();await store.close();await rm(root,{force:true,recursive:true});});
  const stage = (id='fixture-audio-upload')=>store.stage({conversationId:'welcome',requestId:id,name:'录音.wav',mime:'audio/wav',data:clip.toString('base64')});
  async function advance(ms) {
    await new Promise(resolve=>setImmediate(resolve));
    now += ms;
    if (alarm?.due <= now) { const {fn} = alarm; alarm=undefined; fn(); }
  }
  return {book,calls,requests,stage,storage,store,advance,whenRun:()=>new Promise(resolve=>{afterRun=resolve;})};
}

test('local voice send acknowledges once before ASR and admits one transcript after the private debounce', async t=>{
  const f=await fixture(t,({language})=>({status:'completed',text:'A unique spoken sentence.',language}));
  assert.equal(f.book.getSettings().localAsrLanguage,'zh');
  assert.throws(()=>f.book.setSettings({localAsrLanguage:'fr'}),{code:'INVALID_SETTINGS'});
  assert.equal(f.book.setSettings({localAsrLanguage:'en'}).localAsrLanguage,'en');
  const {attachment}=await f.stage();
  const input={conversationId:'welcome',requestId:'local-voice',attachmentIds:[attachment.id],text:''};
  const receipt=await f.book.sendMessage(input);
  assert.equal(receipt.acceptance,'persisted');
  assert.equal(receipt.message.blocks[0].transcriptionStatus,'pending');
  assert.equal((await f.book.sendMessage(input)).duplicate,true);
  await f.advance(4999);
  assert.equal(f.calls.length,0);
  const run=f.whenRun();
  await f.advance(1);
  await run;
  const final=f.book.getSendReceipt(input).message;
  assert.equal(final.id,receipt.message.id);
  assert.equal(final.blocks[0].transcript,'A unique spoken sentence.');
  assert.equal(final.blocks[0].transcriptionStatus,'completed');
  assert.equal(final.blocks[0].url,attachment.url);
  assert.equal(final.blocks[0].language,'en');
  assert.equal(final.text,'[语音转写] A unique spoken sentence.');
  assert.equal(f.calls.length,1);
  assert.deepEqual(f.calls.map(call=>call.lang),['en']);
  assert.deepEqual((await f.store.download({conversationId:'welcome',attachmentId:attachment.id})).bytes,clip);
  assert.ok((await readdir(f.storage)).every(entry=>!entry.startsWith('speech-')));
  const prepared=JSON.stringify(f.requests[0].messages);
  assert.match(prepared,/A unique spoken sentence\./);
  assert.doesNotMatch(prepared,/attachmentId|transcript|\/tmp\//);
});

test('a failed Japanese transcript still keeps its original and ordinary text uses the same debounce', async t=>{
  const f=await fixture(t,()=>({status:'failed',code:'DECODE_FAILED'}));
  f.book.setSettings({localAsrLanguage:'ja'});
  const control = f.store.controlled;
  const request={conversationId:'welcome',requestId:'controlled-voice-upload',name:'録音.wav',mime:'audio/wav',size:clip.length};
  const {uploadId}=await control.begin(request);
  await control.chunk({conversationId:'welcome',uploadId,offset:0,data:clip.toString('base64')});
  const {attachment}=await control.commit({conversationId:'welcome',uploadId});
  const input={conversationId:'welcome',requestId:'failed-voice',attachmentIds:[attachment.id],text:''};
  const receipt=await f.book.sendMessage(input);
  let run=f.whenRun();
  await f.advance(5000);
  await run;
  const final=f.book.getSendReceipt(input).message;
  assert.equal(final.id,receipt.message.id);
  assert.deepEqual(f.calls.map(call=>call.lang),['ja']);
  assert.equal(final.blocks[0].transcriptionStatus,'failed');
  assert.equal(final.blocks[0].transcript,undefined);
  assert.equal(final.blocks[0].url,attachment.url);
  const text={conversationId:'welcome',requestId:'ordinary-text',text:'普通文字'};
  const textReceipt=f.book.sendMessage(text);
  await f.advance(4999);
  assert.equal(f.requests.length,1);
  run=f.whenRun();
  await f.advance(1);
  await run;
  assert.equal((await textReceipt).message.text,text.text);
  assert.equal(f.calls.length,1);
});
