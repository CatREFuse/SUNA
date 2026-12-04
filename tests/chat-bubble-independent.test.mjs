import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {SEMANTIC_BUBBLE_RULES} from '../src/core/chat-bubble-rules.mjs';
const toneInput=request=>{const text=request.messages.at(-1).content;const match=/\[start\]\n([\s\S]*)\n\[end\]/.exec(text);assert.ok(match,'packaged Tone input boundary');return match[1];};
const xml=text=>text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');

async function fixture(t,{run,tone}={}){
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-bubble-independent-')),calls=[];
  const book=createBookService({dataDir,runtime:{run:run??(async()=>({}))},workerClient:{request:async request=>{
    assert.equal(request.name,'tone');calls.push(request);
    return {text:tone?tone(request):toneInput(request)};
  }}});
  book.setSettings({developerMode:true,background:{enabled:false,diaryEnabled:false},toneEnabled:true});
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  return {book,calls};
}

test('independent bubbles: executable role overrides receive rules while published metadata and dirty drafts stay unchanged',async t=>{
  let execution;
  const {book}=await fixture(t,{run:async request=>{execution=request;await request.tools.send_message({content:'<dialog>已回复</dialog>'});}});
  book.publishPrompt({characterId:'aiko',scope:'runtime',name:'system',content:'角色专属已发布指令',label:'专属配置',metadata:{enabled:true}});
  book.savePromptDraft({characterId:'aiko',scope:'runtime',name:'system',content:'未发布的人格草稿',label:'草稿标签',metadata:{enabled:false}});
  book.publishPrompt({characterId:'aiko',scope:'tool',name:'send_message',content:'当前角色自定义发送说明',label:'发送配置',metadata:{enabled:true,terminate:true}});
  const before=book.snapshot().prompts;
  await book.sendMessage({conversationId:'welcome',text:'isolated input'});
  assert.ok(execution.prompt.includes('角色专属已发布指令'));
  assert.ok(!execution.prompt.includes('未发布的人格草稿'));
  assert.equal(execution.prompt.split(SEMANTIC_BUBBLE_RULES).length-1,1);
  const send=execution.toolDefinitions.find(tool=>tool.name==='send_message');
  assert.ok(send.description.includes('当前角色自定义发送说明'));
  assert.equal(send.description.split(SEMANTIC_BUBBLE_RULES).length-1,1);
  assert.deepEqual(book.snapshot().prompts,before);
});

for(const merge of [false,true])test(`independent bubbles: ${merge?'Tone merge falls back':'Tone preserves'} three ordered dialogs through durable outbox`,async t=>{
  const original='<dialog>先确认。</dialog><dialog>再补充。</dialog><dialog>最后说明。</dialog>';
  const {book,calls}=await fixture(t,{run:async request=>{await request.tools.send_message({content:original});},tone:request=>merge?'<dialog>被合并的内容。</dialog>':toneInput(request).replace('先确认。','第一项。').replace('再补充。','第二项。').replace('最后说明。','第三项。')});
  const result=await book.sendMessage({conversationId:'welcome',text:'isolated input'});
  assert.equal(result.runs[0].status,'completed');assert.equal(calls.length,1);
  assert.equal((calls[0].messages.at(-1).content.match(/<dialog>/g)||[]).length,3);
  const snapshot=book.snapshot(),task=snapshot.messageTasks[0];
  assert.equal(task.status,'completed');assert.equal(task.published_message_ids.length,3);
  const ordered=task.published_message_ids.map(id=>snapshot.messages.find(message=>message.id===id));
  assert.deepEqual(ordered.map(m=>m.text),merge?['先确认。','再补充。','最后说明。']:['第一项。','第二项。','第三项。']);
  assert.ok(ordered.every(m=>m.status==='delivered'&&m.taskId===task.task_id));
  if(merge)assert.ok(task.toneWarning);
});

test('independent bubbles: Client preserves a complete technical list with paragraphs and inline code as one authored dialog',async t=>{
  const technical='检查步骤：\n\n1. 运行 `node --version`。\n2. 检查本机配置。\n\n> 保留引用与说明。\n\n'+('参数说明保持完整。'.repeat(40));
  const {book,calls}=await fixture(t,{run:async request=>{await request.tools.send_message({content:`<dialog>${xml(technical)}</dialog>`});}});
  const result=await book.sendMessage({conversationId:'welcome',text:'isolated technical request'});
  assert.equal(result.runs[0].status,'completed');assert.equal(calls.length,1);
  const snapshot=book.snapshot(),task=snapshot.messageTasks[0];
  assert.equal(task.published_message_ids.length,1);
  assert.equal(snapshot.messages.find(message=>message.id===task.published_message_ids[0]).text,technical);
});
