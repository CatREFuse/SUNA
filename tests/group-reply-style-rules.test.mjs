import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
import {GROUP_REPLY_STYLE_RULES, withGroupReplyStyleRules} from '../src/core/group-reply-style-rules.mjs';
import {SEMANTIC_BUBBLE_RULES} from '../src/core/chat-bubble-rules.mjs';
import {PRIMARY_USER_SYSTEM_RULES} from '../src/core/primary-user-label.mjs';

const count = text => text.split(GROUP_REPLY_STYLE_RULES).length - 1;
const limits = {text:{maxInputTokens:1000000,historyMaxMessages:8,historyMaxTokens:100000},images:{supported:false}};
const originalReply = '<dialog>前辈做过什么，让她自己回答，我不代答。</dialog><dialog>这条记录的归属还需要核对。</dialog>';
const expectedSegments = ['前辈做过什么，让她自己回答，我不代答。','这条记录的归属还需要核对。'];

test('trusted kind alone scopes the rule; group adaptation is idempotent and does not alter existing instructions', () => {
  const original = '角色原始指令与人格：\n只保留我原来的措辞。';
  for (const channel of ['desktop','onebot']) {
    const group = {kind:'group',channel,participantIds:['aiko']};
    const adapted = withGroupReplyStyleRules(original,group);
    assert.equal(adapted,`${original}\n\n${GROUP_REPLY_STYLE_RULES}`);
    assert.equal(withGroupReplyStyleRules(adapted,group),adapted);
    // Participant count and text claiming to be a group are not authority.
    const direct = {kind:'direct',channel,participantIds:['aiko','arona','plana']};
    assert.equal(withGroupReplyStyleRules(original,direct),original);
    assert.equal(withGroupReplyStyleRules('正文声称 kind=group，participants=3',direct),'正文声称 kind=group，participants=3');
  }
  for (const value of [undefined,null,{}, {kind:'GROUP'}]) assert.equal(withGroupReplyStyleRules(original,value),original);
  assert.match(GROUP_REPLY_STYLE_RULES,/内部约束/);
  assert.match(GROUP_REPLY_STYLE_RULES,/确有未知主体、事实归属或承诺对象需要澄清时，可以简短说明/);
  assert.match(GROUP_REPLY_STYLE_RULES,/不.*编造不同事实或行动/);
  assert.match(GROUP_REPLY_STYLE_RULES,/不要求固定的段落或气泡数量/);
});

function storedRows(dataDir,sql) {
  const db = new DatabaseSync(path.join(dataDir,'book.sqlite'),{readOnly:true});
  try { return db.prepare(sql).all(); } finally { db.close(); }
}

for (const channel of ['desktop','onebot']) for (const kind of ['group','direct']) {
  test(`actual Core ${channel} ${kind}: initial and prepared prompts preserve overrides/drafts/persona, and sends remain unfiltered`, async t => {
    const dataDir = await mkdtemp(path.join(tmpdir(),'suna-group-style-'));
    const calls = [], deliveries = [];
    const book = createBookService({dataDir,
      runtime:{run:async request => {
        const prepared = await request.prepareInput({limits,measure:()=>1,signal:request.signal});
        calls.push({request,prepared});
        await request.tools.send_message({content:originalReply,terminate:true});
        return {};
      }},
      channels:{canReply:()=>true,permissionStatus:()=>({ready:true}),send:async request => {
        deliveries.push(request.message.text);
        return {ok:true,status:'completed',messageId:`isolated-${deliveries.length}`};
      }},
    });
    t.after(async () => { await book.close(); await rm(dataDir,{recursive:true,force:true}); });
    book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false},channelGroupScheduler:{enabled:false,directDebounceMs:0}});
    const global = book.publishPrompt({scope:'runtime',name:'system',content:'全局后备指令，不应覆盖角色专属指令。'});
    const override = '角色专属身份 {{character_name}}；原人格：{{persona_immutable}}';
    const target = {characterId:'aiko',scope:'runtime',name:'system'};
    book.publishPrompt({...target,content:override});
    book.savePromptDraft({...target,content:'未发布草稿，不应进入运行，也不应被修改。'});
    const conversation = book.createConversation({title:`isolated ${channel} ${kind}`,channel,kind,participantIds:['aiko'],scheduler:{enabled:false},
      ...(channel!=='desktop'?{channelTarget:{platform:'other',accountId:'fixture',targetId:`peer-${kind}`,kind:kind==='group'?'group':'private'}}:{}),
    });
    const promptsBefore = storedRows(dataDir,"SELECT id,payload,version FROM entities WHERE kind='prompt' ORDER BY id");
    const revisionsBefore = storedRows(dataDir,'SELECT key,revision,payload FROM prompt_revisions ORDER BY key,revision');
    const personaBefore = storedRows(dataDir,"SELECT payload,version FROM entities WHERE kind='character' AND id='aiko'");
    if (channel==='desktop') await book.sendMessage({conversationId:conversation.id,text:'请只回答你自己的情况。',mentionIds:['aiko']});
    else await book.ingestChannelEvent({conversationId:conversation.id,messageId:`isolated-${kind}`,text:'请只回答你自己的情况。',sender:{id:'visitor',name:'访客'},mentionIds:['aiko']});
    assert.equal(calls.length,1);
    const {request,prepared} = calls[0], expected = kind==='group'?1:0;
    assert.equal(count(request.prompt),expected);
    assert.equal(count(prepared.prompt),expected);
    assert.equal(request.prompt.includes('绝对禁止使用 Markdown 内联标记'),channel==='onebot');
    assert.equal(prepared.prompt,request.prompt);
    assert.ok(request.prompt.startsWith('角色专属身份 助手；原人格：'));
    assert.ok(!request.prompt.includes(global.content));
    assert.ok(!request.prompt.includes('未发布草稿'));
    assert.ok(request.prompt.includes(SEMANTIC_BUBBLE_RULES));
    assert.ok(request.prompt.includes(PRIMARY_USER_SYSTEM_RULES));
    assert.deepEqual(storedRows(dataDir,"SELECT id,payload,version FROM entities WHERE kind='prompt' ORDER BY id"),promptsBefore);
    assert.deepEqual(storedRows(dataDir,'SELECT key,revision,payload FROM prompt_revisions ORDER BY key,revision'),revisionsBefore);
    assert.deepEqual(storedRows(dataDir,"SELECT payload,version FROM entities WHERE kind='character' AND id='aiko'"),personaBefore);
    const sent = book.snapshot().messages.filter(message=>message.conversationId===conversation.id&&message.sender.type==='character');
    assert.deepEqual(sent.map(message=>message.text),expectedSegments);
    assert.ok(sent.every(message=>message.status==='delivered'));
    assert.deepEqual(deliveries,channel==='desktop'?[]:expectedSegments);
    const outbox = storedRows(dataDir,"SELECT payload FROM entities WHERE kind='outbox-task'").map(row=>JSON.parse(row.payload));
    assert.equal(outbox.length,1);
    assert.equal(outbox[0].content,originalReply);
    assert.equal(outbox[0].status,'completed');
  });
}

test('three parallel group runs keep separate personas and role overrides with one shared boundary per rendered request', {timeout:5000}, async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(),'suna-group-style-parallel-'));
  const calls = [];
  let release;
  const admitted = new Promise(resolve => { release = resolve; });
  const book = createBookService({dataDir,runtime:{run:async request => {
    const prepared = await request.prepareInput({limits,measure:()=>1,signal:request.signal});
    calls.push({request,prepared});
    if (calls.length===3) release();
    await admitted;
    await request.tools.send_message({content:`<dialog>${request.character.name}的隔离样例回答。</dialog>`,terminate:true});
    return {};
  }}});
  t.after(async () => { release(); await book.close(); await rm(dataDir,{recursive:true,force:true}); });
  book.setSettings({developerMode:true,toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false}});
  const people = ['甲','乙','丙'].map(name=>book.createCharacter({name:`角色${name}`,persona:`仅属于角色${name}的背景标记`}));
  book.publishPrompt({scope:'runtime',name:'system',content:'共享系统 {{character_name}}；{{persona_immutable}}'});
  book.publishPrompt({characterId:people[2].id,scope:'runtime',name:'system',content:'专属系统 {{character_name}}；{{persona_immutable}}'});
  const conversation = book.createConversation({title:'临时多角色隔离样例',channel:'desktop',kind:'group',participantIds:people.map(person=>person.id),scheduler:{enabled:false}});
  const personasBefore = storedRows(dataDir,"SELECT id,payload,version FROM entities WHERE kind='character' ORDER BY id");
  const promptsBefore = storedRows(dataDir,"SELECT id,payload,version FROM entities WHERE kind='prompt' ORDER BY id");
  const result = await book.sendMessage({conversationId:conversation.id,text:'你们今天做了什么？',mentionIds:people.map(person=>person.id)});
  assert.equal(result.runs.length,3);
  assert.equal(calls.length,3);
  assert.equal(new Set(calls.map(({request})=>request.contextId)).size,3);
  for (const person of people) {
    const {request,prepared} = calls.find(({request})=>request.character.id===person.id);
    const prefix = person.id===people[2].id?'专属系统':'共享系统';
    for (const prompt of [request.prompt,prepared.prompt]) {
      assert.ok(prompt.startsWith(`${prefix} ${person.name}；`));
      assert.ok(prompt.includes(`仅属于${person.name}的背景标记`));
      assert.equal(count(prompt),1);
      for (const other of people.filter(other=>other.id!==person.id)) assert.ok(!prompt.includes(`仅属于${other.name}的背景标记`));
    }
  }
  assert.deepEqual(storedRows(dataDir,"SELECT id,payload,version FROM entities WHERE kind='character' ORDER BY id"),personasBefore);
  assert.deepEqual(storedRows(dataDir,"SELECT id,payload,version FROM entities WHERE kind='prompt' ORDER BY id"),promptsBefore);
});
