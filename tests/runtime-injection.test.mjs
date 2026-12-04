import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBookService } from '../src/core/book-service.mjs';
import { assembleRuntimePrompts } from '../src/core/prompts.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const admitted = request => ({ type: 'input-admitted', contextId: request.contextId, sessionId: `session:${request.contextId}`, messageId: `accepted:${request.messages.at(-1).id}`, inputDigest: digest(request.inputPrompt) });
const directInputTimers={now:()=>Date.now()*100,setTimeout:(fn,ms)=>setTimeout(fn,Math.ceil(ms/100))};
async function fixture(t, handler) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'suna-injection-'));
  const requests = [];
  const service = createBookService({ directInputTimers, dataDir, runtime: { async run(request) {
    requests.push(request);
    if (handler) return handler(request, requests.length, service);
    request.onEvent(admitted(request));
    await request.tools.no_reply({ reason: 'isolated protocol test' });
    return { sessionId: `session:${request.contextId}` };
  } } });
  service.setSettings({ toneEnabled: false, background: { diaryEnabled: false } });
  t.after(async () => { await service.close(); await rm(dataDir, { recursive: true, force: true }); });
  const send = (conversationId = 'welcome') => service.sendMessage({ conversationId, text: '本轮输入', mentionIds: service.snapshot().conversations.find(c => c.id === conversationId)?.participantIds });
  return { service, requests, send, dataDir };
}

test('published system stays byte-stable; dynamic values and fresh persona rolls go into user input', async t => {
  const { service, requests, send } = await fixture(t);
  const person = service.snapshot().characters[0];
  const personality = structuredClone(person.personality);
  personality.mutable.dialogue = 'seed=@{utils.roll}, second={{utils.roll}}';
  service.updateCharacter('aiko', { personality });
  const authored = '稳定规则\n{{persona_mutable}}\n<message_context>{{message_context}}</message_context>\n<state s-if="state_updated != \'\'">{{state_updated}}</state>';
  service.savePromptDraft({ scope: 'runtime', name: 'system', content: authored });
  service.publishPrompt({ scope: 'runtime', name: 'system' });
  await send(); await send();
  assert.equal(requests[0].prompt, requests[1].prompt);
  assert.doesNotMatch(requests[0].prompt, /@\{utils\.roll\}|{{utils\.roll}}|msg_/);
  for (const request of requests) {
    const values = JSON.parse(request.inputPrompt.match(/<runtime_variables>(.*?)<\/runtime_variables>/s)[1]);
    for (const name of ['utils.roll.1', 'utils.roll.2']) assert.ok(Number.isInteger(values[name]) && values[name] >= 1 && values[name] <= 100);
    assert.equal(values.message_context.message_id, request.messages.at(-1).id);
  }
  assert.match(requests[0].inputPrompt, /<state_updated>/);
  assert.match(requests[0].inputPrompt, /<work_memory_updated>/);
  assert.doesNotMatch(requests[1].inputPrompt, /<state_updated>|<work_memory_updated>|<state>/);
  assert.equal(service.snapshot().prompts.find(p => p.id === '*:runtime:system').content, authored);
  assert.equal(service.snapshot().characters[0].personality.mutable.dialogue, personality.mutable.dialogue);
});

test('a changed counter alone does not reinject identical state; each conversation and context gets its own baseline', async t => {
  const { service, requests, send, dataDir } = await fixture(t);
  await send();
  const state = structuredClone(service.snapshot().characters[0].state);
  service.updateCharacterState('aiko', state);
  await send();
  assert.doesNotMatch(requests.at(-1).inputPrompt, /<state_updated>/);
  const other = service.createConversation({ kind: 'group', participantIds: ['aiko'] });
  await send(other.id);
  assert.match(requests.at(-1).inputPrompt, /<state_updated>/);
  assert.notEqual(requests[0].contextId, requests.at(-1).contextId);
  const db = new DatabaseSync(path.join(dataDir, 'book.sqlite'));
  const row = db.prepare("SELECT payload FROM entities WHERE kind='context' AND id=?").get('aiko:welcome');
  const context = JSON.parse(row.payload); context.contextId = 'rebuilt-context';
  db.prepare("UPDATE entities SET payload=? WHERE kind='context' AND id=?").run(JSON.stringify(context), 'aiko:welcome'); db.close();
  await send();
  assert.match(requests.at(-1).inputPrompt, /<state_updated>/);
  assert.match(requests.at(-1).inputPrompt, /<work_memory_updated>/);
});

test('failure or cancellation before exact admission never advances the baseline', async t => {
  let mode = 'failure';
  const { service, requests, send } = await fixture(t, async request => {
    if (mode === 'failure') {
      request.onEvent({ ...admitted(request), inputDigest: digest('different message') });
      throw Error('not accepted');
    }
    if (mode === 'cancel') {
      service.cancelConversation(request.conversation.id);
      throw Error('cancelled before admission');
    }
    request.onEvent(admitted(request)); await request.tools.no_reply({});
  });
  await send(); mode = 'cancel'; await send(); mode = 'ok'; await send();
  for (const request of requests) assert.match(request.inputPrompt, /<state_updated>/);
  await send(); assert.doesNotMatch(requests.at(-1).inputPrompt, /<state_updated>/);
});

test('admitted input advances once even if the reply later fails or is cancelled', async t => {
  let mode = 'failure';
  const { service, requests, send } = await fixture(t, async request => {
    request.onEvent(admitted(request));
    if (mode === 'failure') throw Error('reply failed after persisted input');
    if (mode === 'cancel') { service.cancelConversation(request.conversation.id); throw Error('reply cancelled after persisted input'); }
    await request.tools.no_reply({});
  });
  await send(); mode = 'cancel'; await send(); mode = 'ok'; await send();
  assert.match(requests[0].inputPrompt, /<state_updated>/);
  for (const request of requests.slice(1)) assert.doesNotMatch(request.inputPrompt, /<state_updated>/);
});

test('admission saves the frozen input, not state changed during the model turn; duplicated receipts cannot overwrite it', async t => {
  const { service, requests, send } = await fixture(t, async (request, count) => {
    const event = admitted(request); request.onEvent(event);
    if (count === 1) service.updateCharacterState('aiko', { environment: '本轮接纳后的新环境' });
    request.onEvent(event);
    await request.tools.no_reply({});
  });
  await send(); await send();
  assert.match(requests[1].inputPrompt, /<state_updated>.*本轮接纳后的新环境/s);
  await send(); assert.doesNotMatch(requests.at(-1).inputPrompt, /<state_updated>/);
});

test('inline dynamic system references are rebound without editing the authored template', () => {
  const source = '稳定规则 {{system_time}} {{user_input}}';
  const first = assembleRuntimePrompts({ system: source, input: '{{user_input}}', variables: { system_time: 'first', user_input: 'a' } });
  const next = assembleRuntimePrompts({ system: source, input: '{{user_input}}', variables: { system_time: 'next', user_input: 'b' } });
  assert.equal(first.prompt, next.prompt);
  assert.match(first.inputPrompt, /"system_time":"first"/);
  assert.match(next.inputPrompt, /"system_time":"next"/);
});

test('different roles in one group retain independent accepted state and memory baselines', async t => {
  const { service, requests, send } = await fixture(t);
  const second = service.createCharacter({ name: '独立角色' });
  const group = service.createConversation({ kind: 'group', participantIds: ['aiko', second.id] });
  await send(group.id); await send(group.id);
  assert.equal(requests.length, 4);
  for (const request of requests.slice(0, 2)) assert.match(request.inputPrompt, /<state_updated>/);
  for (const request of requests.slice(2)) assert.doesNotMatch(request.inputPrompt, /<state_updated>|<work_memory_updated>/);
  service.updateCharacterState('aiko', { environment: '仅助手的新环境' });
  await send(group.id);
  const latest = requests.slice(-2);
  assert.match(latest.find(request => request.character.id === 'aiko').inputPrompt, /<state_updated>/);
  assert.doesNotMatch(latest.find(request => request.character.id === second.id).inputPrompt, /<state_updated>/);
});

test('late admission events from a settled failed run cannot advance a newer input baseline', async t => {
  let oldRequest;
  const { requests, send } = await fixture(t, async (request, count) => {
    if (count === 1) { oldRequest = request; throw Error('failed before admission'); }
    oldRequest.onEvent(admitted(oldRequest));
    if (count >= 3) request.onEvent(admitted(request));
    await request.tools.no_reply({});
  });
  await send(); await send(); await send();
  for (const request of requests) assert.match(request.inputPrompt, /<state_updated>/);
  await send(); assert.doesNotMatch(requests.at(-1).inputPrompt, /<state_updated>/);
});

test('nested authored conditions move to user input with their structure preserved', () => {
  const system = '<x s-if="state_updated != \'\'">外层<x s-if="state_updated != \'\'">{{state_updated}}</x></x>';
  const result = assembleRuntimePrompts({ system, input: '输入', variables: { state_updated: '当前状态' } });
  assert.equal(result.prompt, '');
  assert.match(result.inputPrompt, /<x>外层<x>当前状态<\/x><\/x>/);
});

test('desktop retries after clearing message history retain dedupe without recreating messages or model calls', async t => {
  const { service, requests, dataDir } = await fixture(t);
  const input = { conversationId: 'welcome', text: '只发送一次', requestId: 'same-request' };
  const first = await service.sendMessage(input);
  const db = new DatabaseSync(path.join(dataDir, 'book.sqlite'));
  db.exec('DELETE FROM messages; DELETE FROM runs;'); db.close();
  const replay = await service.sendMessage(input);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.historyCleared, true);
  assert.equal(replay.acceptance, 'not-persisted');
  assert.equal(replay.directInput.messageId, first.message.id);
  assert.deepEqual(replay.messageIds, []);
  assert.deepEqual(replay.runs, []);
  assert.equal(service.snapshot().messages.length, 0);
  assert.equal(requests.length, 1);
});

test('channel redelivery after clearing history retains incoming tombstones without redispatch', async t => {
  const { service, requests, dataDir } = await fixture(t);
  const conv = service.createConversation({ channel: 'onebot', participantIds: ['aiko'], channelTarget: { platform: 'qq', accountId: 'fixture', kind: 'private', externalTargetId: '123456', targetId: 'fixture:123456' } });
  const input = { conversationId: conv.id, messageId: 'platform-message', text: '只接收一次', sender: { id: '123456', name: '隔离用户' } };
  const first = await service.ingestChannelEvent(input);
  const db = new DatabaseSync(path.join(dataDir, 'book.sqlite'));
  db.exec('DELETE FROM messages; DELETE FROM runs;'); db.close();
  const replay = await service.ingestChannelEvent(input);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.messageId, first.message.id);
  assert.deepEqual(replay.runs, []);
  assert.equal(service.snapshot().messages.length, 0);
  assert.equal(requests.length, 1);
});

test('cleared manual emoji delivery returns a terminal duplicate and checks conflicting fingerprints before library access', async t => {
  const { service, requests, dataDir } = await fixture(t);
  const input = { conversationId: 'welcome', characterId: 'aiko', requestId: 'cleared-send', emojiId: 'cleared-emoji' };
  const id = `manual-emoji:${input.conversationId}:${input.requestId}`;
  const value = { id, version: 1, historyCleared: true, fingerprint: digest(JSON.stringify([input.characterId, input.emojiId])), receipt: { status: 'cancelled' } };
  const db = new DatabaseSync(path.join(dataDir, 'book.sqlite'));
  db.prepare('INSERT INTO entities(kind,id,version,payload) VALUES(?,?,?,?)').run('delivery', id, 1, JSON.stringify(value)); db.close();
  assert.deepEqual(await service.sendEmoji(input), { status: 'cancelled', historyCleared: true, duplicate: true });
  await assert.rejects(service.sendEmoji({ ...input, emojiId: 'different-emoji' }), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(service.snapshot().messages.length, 0); assert.equal(service.snapshot().messageTasks.length, 0);
  assert.equal(requests.length, 0);
});

test('cleared plugin channel delivery returns a terminal duplicate without reading a removed outbox task', async t => {
  const { service, requests, dataDir } = await fixture(t);
  const conv = service.createConversation({ channel: 'onebot', participantIds: ['aiko'], channelTarget: { platform: 'qq', accountId: 'fixture', kind: 'private', externalTargetId: '123456', targetId: 'fixture:123456' } });
  const input = { pluginId: 'suna-test', deliveryId: 'cleared-plugin-send', conversationId: conv.id, characterId: 'aiko', content: '<dialog>已清除的消息</dialog>' };
  const id = digest(JSON.stringify([input.pluginId, input.deliveryId]));
  const value = { id, version: 1, historyCleared: true, fingerprint: digest(JSON.stringify(['channel', input.characterId, conv.id, conv.channelTarget, input.content])), receipt: { status: 'cancelled', deliveryId: input.deliveryId } };
  const db = new DatabaseSync(path.join(dataDir, 'book.sqlite'));
  db.prepare('INSERT INTO entities(kind,id,version,payload) VALUES(?,?,?,?)').run('plugin-delivery', id, 1, JSON.stringify(value)); db.close();
  assert.deepEqual(await service.sendPluginChannel(input), { status: 'cancelled', historyCleared: true, deliveryId: input.deliveryId, duplicate: true });
  await assert.rejects(service.sendPluginChannel({ ...input, content: '<dialog>另一条消息</dialog>' }), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(service.snapshot().messages.length, 0); assert.equal(service.snapshot().messageTasks.length, 0);
  assert.equal(requests.length, 0);
});
