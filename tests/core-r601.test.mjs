import {directBatchClock} from './fixtures/direct-batch-clock.mjs';
import test from 'node:test';
import {workMemorySourceChannel} from '../src/core/work-memory-entry.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync } from 'node:zlib';
import { crc32 } from '../src/channels/archive.mjs';
import {failedToolReceipt} from '../plugins/suna-dsh/model-recovery.mjs';
import { countTextTokens } from '../src/core/text-token-count.mjs';
import { createBookService } from '../src/core/book-service.mjs';

async function until(check) { for (let index = 0; index < 200; index++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 2)); } assert.fail('background did not settle'); }
function tinyPng(){const chunk=(type,data)=>{const name=Buffer.from(type),size=Buffer.alloc(4),crc=Buffer.alloc(4);size.writeUInt32BE(data.length);crc.writeUInt32BE(crc32(Buffer.concat([name,data])));return Buffer.concat([size,name,data,crc]);};const header=Buffer.alloc(13);header.writeUInt32BE(2);header.writeUInt32BE(2,4);header[8]=8;header[9]=6;return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.alloc(18))),chunk('IEND',Buffer.alloc(0))]);}
async function fixture(t, options = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'sandbook-formal-')); const requests = [], workerCalls = [], receipts = [];
  const runtime = {
    async run(request) { requests.push(request); if (request.route === 'event-message') { await request.tools.send_message({ content: '<dialog>定时任务的实际反馈</dialog>' }); return; }
      if (request.messages.at(-1)?.text?.startsWith('记下')) receipts.push(await request.tools.add_work_memory({ content: request.messages.at(-1).text, impression_score: 17 }));
      if (request.messages.at(-1)?.text === '改变心境') receipts.push(await request.tools.update_emotion({ content: '我因刚才的话安心了一点' }));
      if (request.messages.at(-1)?.text === '改变环境') receipts.push(await request.tools.interact_env({ des: '我把书放回书架' }));
      if (request.messages.at(-1)?.text === '定时') receipts.push(await request.tools.cron({ mode: 'add', content: '提醒阅读', cron: '* * * * *' }));
      receipts.push(await request.tools.send_message({ content: '<dialog>已处理</dialog><dialog>继续这一页</dialog>' })); return { sessionId: 'controlled-runtime' };
    },
  };
  const workerClient = { async request(request) { workerCalls.push(request);
    const sample = request.name === 'memory_dream' && request.messages.find(m => m.role === 'user')?.content.match(/<dream_sampled_messages>(.*?)<\/dream_sampled_messages>/s);
    const source = sample && JSON.parse(sample[1]).flat().find(m => m.role === 'user');
    const values = { tone: '<dialog>已处理</dialog><dialog>继续这一页</dialog>', env_update: { description: '助手把书放回书架，仍在书房。', terminate: false }, emotion_update: { description: '我心里安稳了一些', pad: { p: 0.3, a: 0.1, d: 0.2 } }, associate_memory: '海边约定', memory_dream: { memories: [{ id: 'temp', time: null, covered: null, desc: '[impression_score: 9] 我与主人有海边的约定', evidence: source ? [{ source_message: source.id, quote: source.text }] : [] }], relations: [] }, persona_dream: { trait: '安静专注', habit: '阅读', dialogue: '不得采用的新样例' }, dream: '# 纸沙\n我梦见书页成为沙。', work_memory_convolution: '- [impression_score: 9/10] 10月29日｜我记得海边约定', diary: { emotion: 'calm', reasoning: '只取已知片段', diary: '今天我继续读书。' } }; return { result: values[request.name] }; },
  };
  const service = createBookService({ dataDir, ...options, workerClient: { ...workerClient, ...options.workerClient }, runtime: { ...runtime, runWorker: async () => assert.fail('Worker must not use DSH'), ...options.runtime } }); service.setSettings({ toneEnabled: false, background: { diaryEnabled: false }, timeZone: 'UTC' });
  t.after(async () => { await service.close(); await rm(dataDir, { recursive: true, force: true }); });
  return { service, dataDir, requests, workerCalls, receipts };
}

test('r601 seed routes only published metadata, protects user edits and exposes unavailable tools honestly', async t => {
  const { service, dataDir, requests } = await fixture(t);
  const prompts=service.snapshot().prompts;
  assert(prompts.some(prompt=>prompt.scope==='tool'&&prompt.name==='websearch'));
  assert.equal(prompts.filter(prompt=>prompt.scope==='tool'&&prompt.name==='add_user_profile'&&!prompt.characterId).length,1);
  assert.equal(service.previewPrompt().variables.tone_recent_dialogs.length, 0);
  service.savePromptDraft({ scope: 'runtime', name: 'dev', content: '尚未启用的开发补充', metadata: { enabled: true } });
  await service.sendMessage({ conversationId: 'welcome', text: '第一次' }); assert.doesNotMatch(requests.at(-1).prompt, /尚未启用的开发补充/);
  service.publishPrompt({ scope: 'runtime', name: 'dev' }); await service.sendMessage({ conversationId: 'welcome', text: '第二次' }); assert.match(requests.at(-1).developerPrompt, /尚未启用的开发补充/); assert.doesNotMatch(requests.at(-1).prompt, /尚未启用的开发补充/);
  service.savePromptDraft({ scope: 'runtime', name: 'system', content: '用户未发布草稿' });
  const published = service.snapshot().prompts.find(prompt => prompt.name === 'system' && prompt.scope === 'runtime').content;
  await service.close(); const reopened = createBookService({ dataDir }); t.after(() => reopened.close());
  const system = reopened.snapshot().prompts.find(prompt => prompt.name === 'system' && prompt.scope === 'runtime'); assert.equal(system.content, published); assert.equal(system.draft, '用户未发布草稿');
  assert.ok(reopened.snapshot().capabilities.disabledTools.some(tool => tool.name === 'screenshot')); assert.ok(reopened.snapshot().capabilities.disabledTools.some(tool => tool.name === 'suna_webserach')); assert.equal(requests[0].tools.screenshot, undefined);
  assert.equal(requests[0].tools.suna_webserach, undefined); assert.equal(requests[0].tools.websearch, undefined);
  assert.equal(reopened.snapshot().prompts.find(prompt=>prompt.scope==='tool'&&prompt.name==='webfetch'&&!prompt.characterId),undefined);
});

test('published per-character enabled filters actual handlers while drafts and other characters remain independent',async t=>{
  const calls=[];const {service}=await fixture(t,{runtime:{async run(request){calls.push(request);await request.tools.no_reply({reason:'仅检查挂载'});}}});
  const other=service.createCharacter({name:'另一位'}),otherConv=service.createConversation({participantIds:[other.id]});
  service.savePromptDraft({characterId:'aiko',scope:'tool',name:'add_work_memory',metadata:{enabled:false}});
  await service.sendMessage({conversationId:'welcome',text:'草稿不提前禁用'});assert.equal(typeof calls.at(-1).tools.add_work_memory,'function');
  service.publishPrompt({characterId:'aiko',scope:'tool',name:'add_work_memory'});
  await service.sendMessage({conversationId:'welcome',text:'已发布禁用'});assert.equal(calls.at(-1).tools.add_work_memory,undefined);assert.equal(calls.at(-1).toolDefinitions.some(tool=>tool.name==='add_work_memory'),false);
  await service.sendMessage({conversationId:otherConv.id,text:'另一角色仍可用'});assert.equal(typeof calls.at(-1).tools.add_work_memory,'function');
});

test('adding a role to an app direct chat creates a new group without moving its original history',async t=>{
  const {service}=await fixture(t);assert.equal(service.snapshot().conversations[0].title,'与助手的对话');assert.equal(service.snapshot().characters[0].state.environment,'');
  await service.sendMessage({conversationId:'welcome',text:'原单聊历史'});
  const other=service.createCharacter({name:'小舟'}),third=service.createCharacter({name:'小雨'});
  assert.equal(service.createConversation({participantIds:[other.id]}).title,'与 小舟 的对话');
  const group=service.addParticipants('welcome',[other.id]);assert.notEqual(group.id,'welcome');assert.equal(group.kind,'group');assert.equal(group.title,'新建群聊');
  const original=service.snapshot().conversations.find(c=>c.id==='welcome');assert.equal(original.kind,'direct');assert.deepEqual(original.participantIds,['aiko']);
  assert.ok(service.snapshot().messages.filter(message=>message.conversationId==='welcome').length);assert.equal(service.snapshot().messages.filter(message=>message.conversationId===group.id).length,0);
  const expanded=service.addParticipants(group.id,[third.id]);assert.equal(expanded.id,group.id);assert.equal(expanded.participantIds.length,3);
  const channel=service.createConversation({channel:'onebot',channelTarget:{platform:'test',kind:'private',accountId:'original',targetId:'target',externalTargetId:'owner'}});
  assert.throws(()=>service.addParticipants(channel.id,[other.id]),{code:'CHANNEL_PRIVATE_PARTICIPANTS'});
});

test('boot migration protects first-version custom metadata, metadata-only drafts and labels',async t=>{
  const legacy='<system_time>{{system_time}}</system_time>\n<message_context>{{message_context}}</message_context>\n{{user_input}}';
  for(const variant of ['untouched','original-label','published-metadata','draft-metadata','label'])await t.test(variant,async sub=>{
    const {service,dataDir}=await fixture(sub);await service.close();
    const db=new DatabaseSync(path.join(dataDir,'book.sqlite')),key='*:runtime:user_input';
    const row=JSON.parse(db.prepare("SELECT payload FROM entities WHERE kind='prompt' AND id=?").get(key).payload);
    const value={...row,version:1,revision:1,content:legacy,draft:legacy,label:variant==='label'?'用户首版自定义名称':variant==='original-label'?'本轮输入':'User Input',metadata:variant==='published-metadata'?{provider:'registered-user-provider',model:'custom-route'}:{},draftMetadata:variant==='draft-metadata'?{enabled:false}:{}};
    value.draftLabel=value.label;if(variant==='published-metadata')value.draftMetadata=value.metadata;
    db.prepare("UPDATE entities SET version=1,payload=? WHERE kind='prompt' AND id=?").run(JSON.stringify(value),key);db.close();
    const reopened=createBookService({dataDir});sub.after(()=>reopened.close());const actual=reopened.snapshot().prompts.find(prompt=>prompt.id===key);
    if(['untouched','original-label'].includes(variant)){assert.equal(actual.revision,2);assert.notEqual(actual.content,legacy);}else{assert.equal(actual.revision,1);assert.equal(actual.content,legacy);assert.equal(actual.label,value.label);assert.deepEqual(actual.metadata,value.metadata);assert.deepEqual(actual.draftMetadata,value.draftMetadata);}
  });
});

test('formal tools persist soft scores, run real Worker boundary and publish ordered XML bubbles through an async receipt', async t => {
  const { service, receipts } = await fixture(t);
  await service.sendMessage({ conversationId: 'welcome', text: '记下海边的约定' });
  const memory = service.previewPrompt({ content: '{{work_memory}}' }).variables.work_memory.in_time[0]; assert.equal(memory.impression_score, 17); assert.equal(memory.what, '记下海边的约定');
  const accepted = receipts.find(receipt => receipt.status === 'accepted'); assert.ok(accepted.task_id);
  assert.equal(service.getSendTask(accepted.task_id).status, 'completed'); assert.deepEqual(service.snapshot().messages.filter(message => message.role === 'assistant').map(message => message.text), ['已处理', '继续这一页']);
  await service.sendMessage({ conversationId: 'welcome', text: '改变环境' }); assert.equal(service.snapshot().characters[0].state.environment, '助手把书放回书架，仍在书房。'); assert.equal('terminate' in service.snapshot().characters[0].state, false);
  await service.sendMessage({ conversationId: 'welcome', text: '改变心境' }); await until(() => service.listActivities().tasks.filter(task => task.type === 'emotion_update').every(task => task.status === 'completed'));
  assert.deepEqual(service.snapshot().characters[0].state.emotion.pad, { p: 0.3, a: 0.1, d: 0.2 }); assert.ok(service.snapshot().characters[0].state.emotion.timestamp);
});

test('memory writes measure four fields at 100 exact tokens and allow correction after rejection',async t=>{
  const note={who:'我',where:'未知',what:'a',feel:'未知'};
  let expectedNote,oversized;
  let observed=false;
  const {service}=await fixture(t,{runtime:{async run(request){
    const definition=request.toolDefinitions.find(tool=>tool.name==='add_work_memory');
    assert.ok(definition.parameters.properties.feel);assert.match(definition.description,/100 个 o200k_base/);
    for(const tool of ['add_work_memory','suna_memory']){
      const invoke=input=>request.tools[tool](tool==='suna_memory'?{...input,mode:'add',requestId:'try-note'}:input);
      await assert.rejects(invoke(oversized),error=>failedToolReceipt(error).error.code==='WORK_MEMORY_ENTRY_TOO_LONG');
      await assert.rejects(invoke({what:'不完整'}),error=>failedToolReceipt(error).error.code==='WORK_MEMORY_ENTRY_INVALID');
      const receipt=await invoke(note);
      assert.ok(['created','completed'].includes(receipt.status));
    }
    observed=true;await request.tools.no_reply({});
  }}});
  const conv=service.snapshot().conversations.find(row=>row.id==='welcome');
  const channelLabel=workMemorySourceChannel(conv).label;
  assert.match(channelLabel,/^本地私聊/);
  expectedNote={...note,where:channelLabel};
  while(countTextTokens(JSON.stringify(expectedNote))<100)expectedNote.what+=' x';
  assert.equal(countTextTokens(JSON.stringify(expectedNote)),100);
  note.what=expectedNote.what;
  oversized={...note,what:note.what+' x'};
  assert.equal(countTextTokens(JSON.stringify({...oversized,where:channelLabel})),101);
  const outcome=await service.sendMessage({conversationId:'welcome',text:'保存边界测试'});
  assert.ok(observed,outcome.runs[0]?.error);
  const entries=service.previewPrompt().variables.work_memory.in_time;
  assert.equal(entries.length,2);
  for(const entry of entries){const {id,time,...body}=entry;assert.deepEqual(body,expectedNote);}
});

test('an outbox that fails before the main runtime returns still makes the formal run fail',async t=>{
  let receipt;const {service}=await fixture(t,{runtime:{async run(request){receipt=await request.tools.send_message({content:'<dialog>实际会失败</dialog>'});await new Promise(resolve=>setTimeout(resolve,15));}},channels:{async send(){throw Object.assign(new Error('真实渠道失败'),{code:'DELIVERY_FAILED'});}}});
  const conv=service.createConversation({channel:'onebot',channelTarget:{platform:'test',accountId:'original',kind:'private',targetId:'original:owner',externalTargetId:'owner'}});
  const result=await service.ingestChannelEvent({conversationId:conv.id,messageId:'incoming',text:'触发失败',sender:{id:'owner',name:'用户'}});
  assert.equal(service.getSendTask(receipt.task_id).status,'failed');assert.equal(result.runs[0].status,'failed');assert.equal(result.runs[0].code,'DELIVERY_FAILED');
  const persisted=service.snapshot().conversations.find(item=>item.id===conv.id);assert.equal(persisted.lastError,'真实渠道失败');assert.equal(persisted.lastRunStatus,'failed');
});

test('concurrent UI conversation requests retain response, task and persisted error routes',async t=>{
  const receipts=new Map();let release;const blocked=new Promise(resolve=>release=resolve);
  const batch=directBatchClock();
  const {service}=await fixture(t,{directInputTimers:batch.timers,runtime:{async run(request){const receipt=await request.tools.send_message({content:`<dialog>${request.conversation.title}的回答</dialog>`});receipts.set(request.conversation.id,receipt);if(request.conversation.id==='welcome')await blocked;}},channels:{async send(){throw Object.assign(new Error('原Channel投递失败'),{code:'DELIVERY_FAILED'});}}});
  const channel=service.createConversation({title:'Channel会话',channel:'onebot',channelTarget:{platform:'test',accountId:'original',kind:'private',targetId:'original:owner',externalTargetId:'owner'}});
  service.updateCharacter('aiko',{accounts:[{channel:'onebot',platform:'test',accountId:'original',userId:'bot'}]});
  const pending=service.sendMessage({conversationId:'welcome',text:'先发A再切换',requestId:'request-a'});await batch.advanceNext();await until(()=>receipts.has('welcome'));
  const failed=await service.sendMessage({conversationId:channel.id,text:'独立发送B',requestId:'request-b'});release();const complete=await pending;
  assert.equal(complete.conversationId,'welcome');assert.equal(complete.requestId,'request-a');assert.equal(complete.runs[0].status,'completed');
  assert.equal(failed.conversationId,channel.id);assert.equal(failed.requestId,'request-b');assert.equal(failed.status,'failed');assert.deepEqual(failed.runs,[]);assert.equal(failed.message.status,'failed');
  for(const [conversationId,receipt]of receipts)assert.equal(service.getSendTask(receipt.task_id).conversation_id,conversationId);
  const snapshot=service.snapshot();assert.equal(snapshot.conversations.find(c=>c.id==='welcome').lastError,null);assert.equal(failed.error,'原Channel投递失败');assert.equal(service.getSendTask(failed.task_id).conversation_id,channel.id);
  const retry=await service.sendMessage({conversationId:channel.id,text:'独立发送B',requestId:'request-b'});assert.equal(retry.duplicate,true);assert.equal(retry.status,'failed');assert.deepEqual(retry.runs,[]);assert.equal(retry.conversationId,channel.id);await assert.rejects(service.sendMessage({conversationId:channel.id,text:'不同内容',requestId:'request-b'}),{code:'IDEMPOTENCY_CONFLICT'});
});

test('a successful group participant cannot clear another participant unresolved outbox error',async t=>{
  let retry=false;const {service}=await fixture(t,{runtime:{async run(request){if(request.character.id==='aiko'&&!retry){await request.tools.send_message({content:'<img src="missing.png" alt="实际不存在的图片"/>'});return;}await new Promise(resolve=>setTimeout(resolve,10));await request.tools.send_message({content:'<dialog>另一个角色成功</dialog>'});}}});
  const other=service.createCharacter({name:'小舟'}),group=service.createConversation({kind:'group',participantIds:['aiko',other.id]});
  const result=await service.sendMessage({conversationId:group.id,text:'两个角色分别执行',mentionIds:['aiko',other.id]});assert.equal(result.runs.find(run=>run.characterId==='aiko').status,'failed');assert.equal(result.runs.find(run=>run.characterId===other.id).status,'completed');
  let persisted=service.snapshot().conversations.find(item=>item.id===group.id);assert.ok(persisted.lastError);assert.equal(persisted.lastRunStatus,'failed');assert.equal(persisted.runOutcomes.aiko.status,'failed');assert.equal(persisted.runOutcomes[other.id].status,'completed');
  retry=true;await service.sendMessage({conversationId:group.id,text:'助手重试完成',mentionIds:['aiko']});persisted=service.snapshot().conversations.find(item=>item.id===group.id);assert.equal(persisted.lastError,null);assert.equal(persisted.lastRunStatus,'completed');
});

test('formal image outbox archives real workspace bytes and preserves text/image/text order',async t=>{
  const png=tinyPng();let receipt;const {service}=await fixture(t,{runtime:{async run(request){await mkdir(path.join(request.workspace,'output'),{recursive:true});await writeFile(path.join(request.workspace,'output','actual.png'),png);receipt=await request.tools.send_message({content:'<dialog>前文</dialog><img src="output/actual.png" alt="真实输出图片"/><dialog>后文</dialog>'});}}});
  const result=await service.sendMessage({conversationId:'welcome',text:'生成实际图片'});assert.equal(result.runs[0].status,'completed');assert.equal(service.getSendTask(receipt.task_id).status,'completed');
  const visible=service.snapshot().messages.filter(message=>message.role==='assistant');assert.deepEqual(visible.map(message=>message.blocks[0].type),['text','image','text']);
  const image=visible[1].blocks[0];assert.match(image.url,/^\/media-local\/[a-f0-9]{64}\.png$/);assert.equal(image.alt,'真实输出图片');
  assert.deepEqual(await readFile(await service.resolveMedia(image.relativePath)),png);assert.doesNotMatch(JSON.stringify(visible),/workspaces|actual\.png/);
});

test('one character shares work memory while four conversation kinds keep distinct contexts and histories',async t=>{
  const calls=[];const {service}=await fixture(t,{runtime:{async run(request){calls.push(request);if(request.conversation.id==='welcome')await request.tools.add_work_memory({content:'跨会话共享的实际记忆',impression_score:9});await request.tools.no_reply({reason:'完成隔离检查'});}}});
  const appGroup=service.createConversation({kind:'group',title:'应用群聊'}),channelDirect=service.createConversation({channel:'onebot',channelTarget:{platform:'test',accountId:'one',kind:'private',targetId:'private:one',externalTargetId:'owner'}}),channelGroup=service.createConversation({kind:'group',channel:'onebot',channelTarget:{platform:'test',accountId:'one',kind:'group',targetId:'group:one',externalTargetId:'group'}});
  await service.sendMessage({conversationId:'welcome',text:'应用单聊独立原话'});
  await service.sendMessage({conversationId:appGroup.id,text:'应用群聊独立原话',mentionIds:['aiko']});
  await service.ingestChannelEvent({conversationId:channelDirect.id,messageId:'private',text:'Channel单聊独立原话',sender:{id:'owner',name:'主人'}});
  await service.ingestChannelEvent({conversationId:channelGroup.id,messageId:'group',text:'Channel群聊独立原话',sender:{id:'owner',name:'主人'},mentionIds:['aiko']});
  assert.equal(calls.length,4);assert.equal(new Set(calls.map(request=>request.contextId)).size,4);
  for(const request of calls){assert.ok(request.messages.every(message=>message.conversationId===request.conversation.id));assert.equal(request.messages.length,1);if(request.conversation.id!=='welcome')assert.match(request.inputPrompt,/跨会话共享的实际记忆/);}
});

test('formal dream/diary pipelines commit persistent long memories, preserve dialogue and keep notifications in their original context', async t => {
  const { service } = await fixture(t); service.updateCharacter('aiko', { personality: { immutable: { backgrounds: '背景', temper: '气质' }, mutable: { trait: '原特质', habit: '阅读', dialogue: '原样例' } } });
  await service.sendMessage({ conversationId: 'welcome', text: '记下海边的约定' });
  await service.sendMessage({ conversationId: 'welcome', text: '开始下一轮' });
  const other = service.createConversation({ title: '独立上下文',kind:'group' });
  const accepted = await service.runBackground({ name: 'dream_cycle', characterId: 'aiko', conversationId: 'welcome', taskId: 'dream-proof' }); assert.equal(accepted.status, 'accepted');
  await until(() => service.listActivities().tasks.find(task => task.id === 'dream-proof')?.status === 'completed');
  const recalled = service.recallMemory({ characterId: 'aiko', query: '海边' }); assert.equal(recalled.memories.length, 1); assert.ok(recalled.memories[0].evidence.length);
  assert.equal(service.snapshot().characters[0].personality.mutable.dialogue, '原样例'); assert.equal(service.listActivities().dreams.length, 1);
  const dreamMemory = service.previewPrompt({ content: '{{work_memory}}' }).variables.work_memory.in_time.find(memory => memory.what?.includes('梦境（虚构）')); assert.ok(dreamMemory); assert.equal('impression_score' in dreamMemory, false);
  await service.runBackground({ name: 'diary_cycle', characterId: 'aiko', conversationId: other.id, date: '2026-10-29', taskId: 'diary-proof' });
  await until(() => service.listActivities().tasks.find(task => task.id === 'diary-proof')?.status === 'completed' && service.snapshot().activity.length === 0);
  const diaries = service.listActivities().diaries; assert.equal(diaries.length, 1); assert.equal(diaries[0].emotion, 'calm'); assert.equal(diaries[0].reasoning, '只取已知片段');
  assert.equal(service.snapshot().messages.filter(message => message.conversationId === other.id && message.role === 'user').length, 0);
  assert.ok(service.snapshot().messages.some(message => message.conversationId === other.id && message.role === 'assistant'));
});

test('Cron retains its creating conversation and dispatches an internal event message without a fake user message', async t => {
  let at = '2026-10-29T14:00:00.000Z'; const { service, receipts, requests } = await fixture(t, { clock: () => at });
  const channelLike = service.createConversation({ title: '应用群聊', kind: 'group', participantIds: ['aiko'] });
  await service.sendMessage({ conversationId: 'welcome', text: '定时' }); const created = receipts.find(receipt => receipt.code === 'CREATED'); assert.equal(created.data.task.conversationId, 'welcome');
  at = '2026-10-29T14:01:10.000Z'; await service.start(); await until(() => requests.some(request => request.route === 'event-message') && service.snapshot().activity.length === 0);
  const ttm = requests.find(request => request.route === 'event-message'); assert.equal(ttm.conversation.id, 'welcome'); assert.match(ttm.inputPrompt, /"event_type":"event-message"/);
  assert.equal(service.snapshot().messages.filter(message => message.role === 'user').length, 1); assert.equal(service.snapshot().messages.filter(message => message.conversationId === channelLike.id).length, 0);
});

test('background settings reject invalid schedules and timezones atomically and pause automatic Cron',async t=>{
  let at='2026-10-29T14:00:00.000Z';const {service,requests}=await fixture(t,{clock:()=>at});
  const valid=service.setSettings({background:{enabled:false,diaryEnabled:true,dreamCron:' 0 22 * * * '},timeZone:'Asia/Shanghai'});assert.equal(valid.background.dreamCron,'0 22 * * *');
  for(const patch of [{background:{dreamCron:'invalid'}},{background:{dreamCron:'61 * * * *'}},{background:{enabled:'false'}},{background:null},{timeZone:''},{timeZone:'Mars/Olympus_Mons'},{timeZone:5}]){assert.throws(()=>service.setSettings(patch));assert.deepEqual(service.snapshot().settings,valid);}
  assert.throws(()=>service.updateCharacter('aiko',{background:{dreamCron:'bad'}}),{code:'INVALID_CRON'});
  const cleared=service.setSettings({background:{dreamCron:''}});assert.equal(cleared.background.dreamCron,'');
  await service.sendMessage({conversationId:'welcome',text:'定时'});at='2026-10-29T14:01:10.000Z';await service.start();assert.equal(requests.some(request=>request.route==='event-message'),false);
  assert.equal(service.listActivities().cron.length,1);assert.equal(service.listActivities().cron[0].next_run_at,'2026-10-29T14:01:00.000Z');
});

test('formal convolution consumes only older frozen entries and preserves the latest five plus concurrent additions', async t => {
  let finish,started=false;
  const recent=Array.from({length:5},(_,index)=>'记下冻结条目'+(index+7));const blocked=new Promise(resolve=>finish=resolve);
  const {service}=await fixture(t,{workerClient:{async request(request){assert.equal(request.name,'work_memory_convolution');const content=request.messages.find(message=>message.role==='user').content;
    const entries=JSON.parse(content.match(/<work_entries>(.*?)<\/work_entries>/s)[1]);
    assert.deepEqual(entries.map(entry=>entry.what),Array.from({length:7},(_,index)=>'记下冻结条目'+index));
    started=true;await blocked;return {result:'真实冻结批次的卷积摘要'};}}});
  for(let index=0;index<12;index++)await service.sendMessage({conversationId:'welcome',text:`记下冻结条目${index}`});
  await service.runBackground({name:'work_memory_convolution',characterId:'aiko',conversationId:'welcome',taskId:'concurrent-convolution'});
  await until(()=>started);await service.sendMessage({conversationId:'welcome',text:'记下冻结之后的新条目'});finish();
  await until(()=>service.listActivities().tasks.find(task=>task.id==='concurrent-convolution')?.status==='completed');
  const work=service.previewPrompt().variables.work_memory;
  assert.equal(work.convolution,'真实冻结批次的卷积摘要');
  assert.deepEqual(work.in_time.map(entry=>entry.what),[...recent,'记下冻结之后的新条目']);
  await service.sendMessage({conversationId:'welcome',text:'记下完成之后的新条目'});
  await service.runBackground({name:'work_memory_convolution',characterId:'aiko',conversationId:'welcome',taskId:'concurrent-convolution'});
  assert.deepEqual(service.previewPrompt().variables.work_memory.in_time.map(entry=>entry.what),[
    ...recent,'记下冻结之后的新条目','记下完成之后的新条目',
  ]);
});


test('five recent originals remain unchanged and an empty batch makes no worker request',async t=>{
  let calls=0;
  const {service}=await fixture(t,{workerClient:{async request(request){if(request.name==='work_memory_convolution')calls++;throw new Error('Unexpected request');}}});
  for(let i=0;i<5;i++)await service.sendMessage({conversationId:'welcome',text:'记下原文'+i});
  const before=service.previewPrompt().variables.work_memory;
  await service.runBackground({name:'work_memory_convolution',characterId:'aiko',conversationId:'welcome',taskId:'small-convolution'});
  await until(()=>service.listActivities().tasks.find(task=>task.id==='small-convolution')?.status==='completed');
  assert.equal(calls,0);
  assert.deepEqual(service.previewPrompt().variables.work_memory,before);
});

test('recovering a legacy ready convolution preserves its newest five and later additions',async t=>{
  const {service,dataDir}=await fixture(t);
  for(let i=0;i<7;i++)await service.sendMessage({conversationId:'welcome',text:'记下旧格式'+i});
  const {in_time,convolution}=service.previewPrompt().variables.work_memory;
  const id='legacy-ready-five',name='work_memory_convolution',summary=' x'.repeat(1001);
  const task={id,engine:'suna-worker-v1',status:'interrupted',type:name,args:{characterId:'aiko',conversationId:'welcome'},
    steps:[{name,stage:name,status:'ready',result:summary,persistedResult:summary,base:{},
      source:{characterId:'aiko',conversationId:'welcome',frozenConvolution:convolution,frozenEntryIds:in_time.map(entry=>entry.id)}}]};
  const db=new DatabaseSync(path.join(dataDir,'book.sqlite'));
  try{db.prepare('INSERT INTO entities(kind,id,version,payload) VALUES(?,?,?,?)').run('worker-task',id,1,JSON.stringify(task));}finally{db.close();}
  await service.sendMessage({conversationId:'welcome',text:'记下冻结后保留'});
  assert.equal((await service.resumeBackground(id)).status,'completed');
  const work=service.previewPrompt().variables.work_memory;
  assert.ok(work.convolution.length>0);assert.ok(countTextTokens(work.convolution)<=1000);
  assert.deepEqual(work.in_time.map(entry=>entry.what),[...in_time.slice(-5).map(entry=>entry.what),'记下冻结后保留']);
});

test('an oversized historical summary with five originals repairs once and accepts exactly 1000 tokens',async t=>{
  const old=' x'.repeat(1001),boundary=' y'.repeat(1000),calls=[];
  assert.equal(countTextTokens(old),1001);assert.equal(countTextTokens(boundary),1000);
  const {service,dataDir}=await fixture(t,{workerClient:{async request(request){
    if(request.name!=='work_memory_convolution')throw new Error('unrelated worker');
    calls.push(request);return {result:calls.length===1?old:boundary};
  }}});
  for(let i=0;i<5;i++)await service.sendMessage({conversationId:'welcome',text:'记下本次保留'+i});
  const db=new DatabaseSync(path.join(dataDir,'book.sqlite'));
  try{db.prepare("UPDATE entities SET payload=json_set(payload,'$.workSummary',?) WHERE kind='character' AND id='aiko'").run(old);}finally{db.close();}
  const before=service.previewPrompt().variables.work_memory;
  assert.equal(before.convolution,old);
  await service.runBackground({name:'work_memory_convolution',characterId:'aiko',conversationId:'welcome',taskId:'bound-summary'});
  await until(()=>service.listActivities().tasks.find(task=>task.id==='bound-summary')?.status==='completed');
  assert.equal(calls.length,2);
  assert.match(calls[0].messages.find(message=>message.role==='user').content,/<work_entries>\[\]<\/work_entries>/);
  assert.ok(calls[0].messages.some(message=>message.role==='system'&&message.content.includes('1000 个 o200k_base')));
  assert.equal(calls[1].telemetryContext.stage,'work_memory_convolution:compress');
  assert.deepEqual(calls[1].messages.slice(0,-1),calls[0].messages);
  assert.match(calls[1].messages[0].content,/第一人称/);
  assert.match(calls[1].messages[0].content,/impression_score/);
  assert.ok(calls[1].messages.at(-1).content.includes(old));
  const work=service.previewPrompt().variables.work_memory;
  assert.deepEqual(work,{convolution:boundary,in_time:before.in_time});
});

test('a second oversized output fails atomically and preserves every eligible original',async t=>{
  let calls=0;
  const {service}=await fixture(t,{workerClient:{async request(request){
    if(request.name!=='work_memory_convolution')throw new Error('unrelated worker');
    calls++;return {result:' x'.repeat(1001)};
  }}});
  for(let i=0;i<6;i++)await service.sendMessage({conversationId:'welcome',text:'记下未压缩'+i});
  const before=service.previewPrompt().variables.work_memory;
  await service.runBackground({name:'work_memory_convolution',characterId:'aiko',conversationId:'welcome',taskId:'reject-summary'});
  await until(()=>service.listActivities().tasks.find(task=>task.id==='reject-summary')?.status==='failed');
  assert.equal(calls,2);assert.deepEqual(service.previewPrompt().variables.work_memory,before);
});

test('failed convolution preserves the summary and every original memory',async t=>{
  const {service}=await fixture(t,{workerClient:{async request(request){
    assert.equal(request.name,'work_memory_convolution');
    throw Object.assign(new Error('synthetic worker failure'),{code:'WORKER_CLIENT_TIMEOUT'});
  }}});
  for(let i=0;i<6;i++)await service.sendMessage({conversationId:'welcome',text:'记下失败时保留的原文'+i});
  const before=structuredClone(service.previewPrompt().variables.work_memory);
  await service.runBackground({name:'work_memory_convolution',characterId:'aiko',conversationId:'welcome',taskId:'failed-convolution'});
  await until(()=>service.listActivities().tasks.find(task=>task.id==='failed-convolution')?.status==='failed');
  assert.deepEqual(service.previewPrompt().variables.work_memory,before);
});


test('dream convolution removes its frozen sources and retains the newly generated dream',async t=>{
  let release,entered;
  const started=new Promise(resolve=>entered=resolve),held=new Promise(resolve=>release=resolve);
  const values={associate_memory:'synthetic association',memory_dream:{memories:[],relations:[]},
    persona_dream:null,dream:'# New fictional dream\n'+'New dream content. '.repeat(100),work_memory_convolution:'已卷积的旧梦摘要'};
  const {service}=await fixture(t,{workerClient:{async request(request){
    if(request.name==='work_memory_convolution'){entered();await held;}
    return {result:values[request.name]};
  }}});
  t.after(()=>release());
  for(let i=0;i<6;i++)await service.sendMessage({conversationId:'welcome',text:'记下待卷积旧梦原文'+i});
  await service.runBackground({name:'dream_cycle',characterId:'aiko',conversationId:'welcome',taskId:'dream-convolution-prune'});
  await started;
  await service.sendMessage({conversationId:'welcome',text:'记下卷积期间的新记忆'});
  release();
  await until(()=>service.listActivities().tasks.find(task=>task.id==='dream-convolution-prune')?.status==='completed');
  const work=service.previewPrompt().variables.work_memory;
  assert.equal(work.convolution,'已卷积的旧梦摘要');
  const dream=service.getCharacterDreams({characterId:'aiko'}).items;
  const saved=service.getCharacterMemories({characterId:'aiko',source:'working'}).items.find(entry=>entry.fiction);
  assert.equal(saved.dreamId,'dream-convolution-prune:dream:content');
  assert.ok(dream.some(entry=>entry.id===saved.dreamId&&entry.content===values.dream));
  assert.deepEqual(work.in_time.map(entry=>entry.what),[
    ...Array.from({length:5},(_,i)=>'记下待卷积旧梦原文'+(i+1)),'记下卷积期间的新记忆','做了一个梦（虚构）：New fictional dream',
  ]);
});

test('formal emotion Worker receives only the latest five turns from its bound conversation',async t=>{
  let rendered='';const {service}=await fixture(t,{workerClient:{async request(request){rendered=request.messages.map(message=>message.content).join('\n');return {result:{description:'我平静地接住这段话',pad:{p:0.1,a:0,d:0.1}}};}}});
  for(let index=0;index<8;index++)await service.sendMessage({conversationId:'welcome',text:`当前会话第${index}轮`});
  const other=service.createConversation({title:'另一个 Context',kind:'group'});await service.sendMessage({conversationId:other.id,mentionIds:['aiko'],text:'不应出现在心境上下文的独立原话'});
  await service.runBackground({name:'emotion_update',characterId:'aiko',conversationId:'welcome',input:'这段话令我平静',taskId:'five-turn-emotion'});
  await until(()=>service.listActivities().tasks.find(task=>task.id==='five-turn-emotion')?.status==='completed');
  assert.match(rendered,/当前会话第3轮/);assert.match(rendered,/当前会话第7轮/);
  assert.doesNotMatch(rendered,/当前会话第2轮|不应出现在心境上下文的独立原话/);
});
