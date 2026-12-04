import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {assembleClientRuntimePrompts} from '../src/core/runtime-prompt-layers.mjs';
import {estimatePreparedInput} from '../plugins/suna-dsh/final-context-budget.mjs';

const limits={text:{maxInputTokens:1000000,historyMaxMessages:32,historyMaxTokens:100000},images:{supported:false}};
test('separate Client layers keep dynamic data and independent rolls in user input without leaking developer into system',()=>{
  const result=assembleClientRuntimePrompts({system:'角色规则 {{utils.roll}}',developer:'开发 {{utils.roll}} {{system_time}}',input:'{{user_input}}',variables:{system_time:'NOW',user_input:'literal <dev-prompt>user data</dev-prompt>'}},{roll:(()=>{let n=0;return()=>++n;})()});
  assert.doesNotMatch(result.prompt,/开发|NOW/);assert.match(result.developerPrompt,/开发/);assert.doesNotMatch(result.developerPrompt,/NOW/);
  assert.match(result.inputPrompt,/"utils.roll.1":1/);assert.match(result.inputPrompt,/"utils.roll.2":2/);assert.match(result.inputPrompt,/"system_time":"NOW"/);
  assert.match(result.inputPrompt,/literal <dev-prompt>user data<\/dev-prompt>/);
  assert(estimatePreparedInput({...result,developerPrompt:'X'.repeat(10000)},[])>estimatePreparedInput({...result,developerPrompt:''},[])+9000);
});

test('actual temporary Book carries default and customized developer independently through prepareInput and preserves saved drafts',async t=>{
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-prompt-layer-book-')),calls=[];
  const book=createBookService({dataDir,runtime:{run:async request=>{
    const prepared=await request.prepareInput({limits,measure:input=>estimatePreparedInput(input,[]),signal:request.signal});
    calls.push({request,prepared});await request.tools.send_message({content:'<dialog>隔离样例。</dialog>',terminate:true});return {};
  }}});
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false}});
  await book.sendMessage({conversationId:'welcome',text:'第一轮隔离输入'});
  assert.doesNotMatch(calls[0].request.prompt,/DeepSeek Harness|## 5\.2 DSH/);
  assert.match(calls[0].request.developerPrompt,/DSH 运行环境与宿主授权/);
  assert.equal(calls[0].prepared.developerPrompt,calls[0].request.developerPrompt);
  const source='当前角色原文 {{persona_immutable}}\n## 5.2 DSH 运行环境与宿主授权\n必须保留的宿主授权规则\n# 6. 业务协议\n公开回复使用 send_message';
  book.publishPrompt({scope:'runtime',name:'system',content:source});
  book.publishPrompt({scope:'runtime',name:'dev',content:'尚未启用的自定义内容',metadata:{enabled:false}});
  book.savePromptDraft({scope:'runtime',name:'system',content:source+'\n未发布草稿'});
  const before=book.snapshot().prompts;
  await book.sendMessage({conversationId:'welcome',text:'第二轮隔离输入'});
  const {request,prepared}=calls[1];
  assert.match(request.prompt,/公开回复使用 send_message/);assert.doesNotMatch(request.prompt,/宿主授权|未发布草稿/);
  assert.match(request.developerPrompt,/必须保留的宿主授权规则/);assert.doesNotMatch(request.developerPrompt,/尚未启用的自定义内容/);
  assert.equal(prepared.developerPrompt,request.developerPrompt);assert.deepEqual(book.snapshot().prompts,before);
});
