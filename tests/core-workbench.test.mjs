import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createBookService } from '../src/core/book-service.mjs';
import { renderPrompt } from '../src/core/prompts.mjs';
async function fixture(t,runtime,workerClient){const dataDir=await mkdtemp(path.join(tmpdir(),'book-workbench-'));const service=createBookService({dataDir,runtime,workerClient});t.after(async()=>{await service.close();await rm(dataDir,{recursive:true,force:true});});return service;}

test('prompt import previews changes, validates atomically and detects intervening publications',async t=>{
  const s=await fixture(t);const source=s.exportPromptConfig();const envelope={...source,source:{revision:601},prompts:[{scope:'runtime',name:'system',content:'来自配置 {{character_name}}'}]};
  const preview=s.importPromptConfig(envelope,{preview:true});assert.equal(preview.changes[0].change,'replace');assert.notEqual(s.previewPrompt({}).text,'来自配置 助手');
  s.publishPrompt({content:'被修改'});assert.throws(()=>s.importPromptConfig(envelope,{expectedVersion:preview.revision}),{code:'VERSION_CONFLICT'});
  s.importPromptConfig(envelope);assert.equal(s.previewPrompt({}).text,'来自配置 助手');assert.equal(s.exportPromptConfig().source.revision,601);
  const before=s.exportPromptConfig();assert.throws(()=>s.importPromptConfig({...envelope,prompts:[{scope:'runtime',name:'system',content:'valid'},{scope:'runtime',name:'other',content:'{{unknown}}'}]}),{code:'PROMPT_INVALID'});assert.equal(s.exportPromptConfig().revision,before.revision);assert.equal(s.previewPrompt({}).text,'来自配置 助手');
});

test('published input template and tool descriptions actually reach runtime; user input remains opaque',async t=>{
  let request;const s=await fixture(t,{run:async(args)=>{request=args;await args.tools.no_reply({});}});
  s.publishPrompt({scope:'runtime',name:'user_input',content:'输入：{{user_input}}'});s.publishPrompt({scope:'tool',name:'send_message',content:'新消息说明'});
  await s.sendMessage({conversationId:'welcome',text:'{{character_name}} <x s-if="true">raw</x>'});
  const userData=request.inputPrompt.match(/^(.*?)\n\n<suna_person_profile>\n(.*?)\n<\/suna_person_profile>$/s);
  assert.ok(userData,'the profile is a separate data block after the rendered input');
  assert.equal(userData[1],'输入：{{character_name}} <x s-if="true">raw</x>');
  const profile=JSON.parse(userData[2]);
  assert.equal(profile.subject.id,'local-owner');
  assert.equal(profile.profile,null);
  assert.doesNotMatch(request.prompt,/<suna_person_profile>/);
  assert.doesNotMatch(request.developerPrompt,/<suna_person_profile>/);
  assert.ok(request.toolDefinitions.find(t=>t.name==='send_message').description.startsWith('新消息说明\n\n'));assert.match(request.toolDefinitions.find(t=>t.name==='send_message').description,/terminate:false/);assert.equal(request.toolDefinitions.some(t=>t.name==='webfetch'),false);
  assert.equal(renderPrompt('<x s-if="a > 1">visible</x>',{a:2}).text,'<x>visible</x>');
});

test('test fork is developer-only, isolates all memories/state and has a distinct runtime workspace',async t=>{
  const calls=[];const s=await fixture(t,{run:async(args)=>{calls.push(args);await args.tools.add_work_memory({text:'test memory'});await args.tools.send_message({text:'test answer'});}});
  assert.throws(()=>s.createTestSession({}),{code:'DEVELOPER_MODE_REQUIRED'});s.setSettings({developerMode:true});const before=s.snapshot();const session=s.createTestSession({characterId:'aiko',conversationId:'welcome'});const run=await s.runTest({sessionId:session.id,input:'隔离运行'});assert.equal(run.status,'completed');assert.ok(run.writes.some(w=>w.event==='write.memory'));assert.equal(calls[0].testMode,true);assert.equal(calls[0].authority.isOwner,false);assert.match(calls[0].workspace,new RegExp(session.id));assert.equal(s.snapshot().messages.length,before.messages.length);assert.equal(s.snapshot().characters[0].memoryVersion,before.characters[0].memoryVersion);assert.equal(s.getTestSession(session.id).snapshot.characters[0].memoryVersion,before.characters[0].memoryVersion+1);
  s.setSettings({developerMode:false});assert.throws(()=>s.getTestSession(session.id),{code:'DEVELOPER_MODE_REQUIRED'});await assert.rejects(s.runTest({sessionId:session.id,input:'deny'}),{code:'DEVELOPER_MODE_REQUIRED'});
});

test('Worker test invokes Client boundary and writes only its fork',async t=>{
  let request;const s=await fixture(t,{runWorker:async()=>assert.fail('Worker must not use DSH')},{request:async(args)=>{request=args;args.onEvent({type:'model.requested'});return {result:{description:'愉快',pad:{p:.5,a:.2,d:0}},usage:{inputTokens:12}};}});s.setSettings({developerMode:true});const session=s.createTestSession({});const run=await s.runTest({sessionId:session.id,worker:'emotion_update',input:'见到了老朋友'});assert.equal(run.status,'completed');assert.equal(request.testMode,true);assert.ok(request.messages.some(m=>m.content.includes('见到了老朋友')));assert.equal(run.writes[0].type,'emotion');assert.equal(s.getTestSession(session.id).snapshot.characters[0].state.emotion,'愉快');assert.equal(s.snapshot().characters[0].state.emotion,'平静');assert.equal(run.steps[0].type,'model.requested');
});

test('missing Worker Client fails honestly and cancelling a test stops its actual run',async t=>{
  let started=false;const s=await fixture(t,{run:async({signal,tools})=>{started=true;await new Promise(r=>signal.addEventListener('abort',r,{once:true}));await tools.send_message({text:'late'});}});s.setSettings({developerMode:true});const session=s.createTestSession({});const missing=await s.runTest({sessionId:session.id,worker:'emotion_update',input:'text'});assert.equal(missing.code,'WORKER_CLIENT_UNAVAILABLE');
  const task=s.runTest({sessionId:session.id,input:'hello'});while(!started)await new Promise(r=>setTimeout(r,5));s.cancelTest(session.id);const run=await task;assert.equal(run.status,'cancelled');assert.equal(s.getTestSession(session.id).snapshot.messages.filter(m=>m.role==='assistant').length,0);await s.deleteTestSession(session.id);assert.equal(s.listTestSessions().length,0);
});

test('external accepted receipt stays accepted and is never claimed delivered',async t=>{
  const dataDir=await mkdtemp(path.join(tmpdir(),'book-accepted-'));let agentCalls=0,sends=0;
  const s=createBookService({dataDir,runtime:{run:async({tools})=>{agentCalls++;assert.equal((await tools.send_message({text:'hi'})).status,'accepted');}},channels:{send:async()=>({ok:true,status:'accepted',messageId:`remote-${++sends}`})}});
  t.after(async()=>{await s.close();await rm(dataDir,{recursive:true,force:true});});
  const conv=s.createConversation({title:'external',channel:'onebot',channelTarget:{platform:'qq',accountId:'fixture',kind:'private',targetId:'fixture:visitor',externalTargetId:'visitor'}});
  // Incoming platform messages exercise Agent send_message; the composer now sends directly.
  await s.ingestChannelEvent({conversationId:conv.id,messageId:'incoming',text:'hello',sender:{id:'visitor',name:'Visitor'}});
  assert.equal(agentCalls,1);assert.equal(s.snapshot().messages.at(-1).status,'accepted');
  s.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'qq',accountId:'fixture',userId:'bot'}]});
  const manual=await s.sendMessage({conversationId:conv.id,characterId:'aiko',text:'manual',requestId:'manual-accepted'});
  assert.equal(agentCalls,1);assert.deepEqual(manual.runs,[]);assert.equal(manual.message.status,'accepted');
  assert.equal(s.snapshot().messages.filter(message=>message.sender.type==='character').every(message=>message.status==='accepted'),true);
});


test('Tone developer fork uses only the Client request and never invokes DSH Worker',async t=>{
  const calls=[];const s=await fixture(t,{runWorker:async()=>assert.fail('Tone must not invoke runtime')},{request:async args=>{calls.push(args);args.onEvent({type:'model.requested'});return {result:'<dialog>语气已调整</dialog>',usage:{inputTokens:7}};}});s.setSettings({developerMode:true});const before=s.snapshot();const session=s.createTestSession({});const run=await s.runTest({sessionId:session.id,worker:'tone',input:'<dialog>原文</dialog>'});assert.equal(run.status,'completed');assert.equal(calls.length,1);assert.equal(calls[0].testMode,true);assert.ok(calls[0].messages.some(m=>m.content.includes('原文')));assert.equal(run.output,'<dialog>语气已调整</dialog>');assert.equal(run.usage.inputTokens,'[已隐藏]');assert.equal(run.steps.length,1);assert.equal(run.steps[0].name,'tone');assert.equal(run.steps[0].status,'completed');assert.deepEqual(run.writes,[]);assert.equal(s.snapshot().messages.length,before.messages.length);assert.equal(s.snapshot().characters[0].stateVersion,before.characters[0].stateVersion);
});

test('Tone fork missing Client reports honest failure even when DSH Worker exists',async t=>{
  let dshCalls=0;const s=await fixture(t,{runWorker:async()=>{dshCalls++;return {result:'<dialog>DSH must not be called</dialog>'};}});s.setSettings({developerMode:true});const session=s.createTestSession({});const run=await s.runTest({sessionId:session.id,worker:'tone',input:'<dialog>原文</dialog>'});assert.equal(run.status,'completed');assert.equal(run.fallback,true);assert.equal(run.warning.code,'WORKER_CLIENT_UNAVAILABLE');assert.equal(run.output,'<dialog>原文</dialog>');assert.deepEqual(run.writes,[]);assert.equal(dshCalls,0);
});

test('developer Worker tests honor globally and per-character disabled published prompts before Client requests',async t=>{
  for(const characterId of [undefined,'aiko'])await t.test(characterId?'character prompt':'global prompt',async sub=>{
    let calls=0;const s=await fixture(sub,undefined,{request:async()=>{calls++;return {result:{description:'禁用后不应产生',pad:{p:0,a:0,d:0}}};}});s.setSettings({developerMode:true});
    s.savePromptDraft({scope:'worker',name:'emotion_update',characterId,metadata:{enabled:false}});s.publishPrompt({scope:'worker',name:'emotion_update',characterId});
    const session=s.createTestSession({characterId:'aiko'}),before=s.getTestSession(session.id).snapshot.characters[0];
    const run=await s.runTest({sessionId:session.id,worker:'emotion_update',input:'禁用测试'});
    assert.equal(run.status,'failed');assert.equal(run.code,'WORKER_DISABLED');assert.equal(calls,0);assert.deepEqual(run.writes,[]);assert.deepEqual(s.getTestSession(session.id).snapshot.characters[0],before);
  });
});
