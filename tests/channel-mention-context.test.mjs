import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createBookService } from '../src/core/book-service.mjs';
import { createChannelRouter } from '../src/server/channel-router.mjs';
import { messageBlocks } from '../src/ui/message-content.mjs';

const at = qq => ({ type: 'at', data: { qq } }), txt = text => ({ type: 'text', data: { text } });
async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'suna-mention-context-')), requests = [], calls = [], state = { source: null, beforeGet: null };
  const runtime = { async run(args) { requests.push(args); await args.tools.no_reply({}); } };
  const book = createBookService({ dataDir: path.join(directory, 'book'), runtime });
  book.setSettings({ groupScheduler: { enabled: false } });
  class Host extends EventEmitter {
    listPlugins() { return [{ id: 'suna-napcat', platform: 'qq', configSchema: {} }]; }
    listConnections() { return [{ accountId: 'fixture', status: 'connected' }]; }
    async createConnection() {} async close() {}
    async execute(accountId, action, params) {
      calls.push({ accountId, action, params }); assert.equal(action.startsWith('send_'), false);
      if (action === 'get_group_member_list') return { status: 'ok', retcode: 0, data: [{ user_id: '218471571', group_id: params.group_id, card: '小明', nickname: '昵称' }, { user_id: '33333', group_id: params.group_id, card: '群内机器人' }] };
      if (action === 'get_msg') { await state.beforeGet?.(); return { status: 'ok', retcode: 0, data: state.source }; }
      return { status: 'ok', retcode: 0, data: [] };
    }
  }
  const router = await createChannelRouter({ dataDir: directory, book, host: new Host(), log() {}, changed() {} });
  await router.create({ accountId: 'fixture', pluginId: 'suna-napcat' });
  const conversation = book.createConversation({ kind: 'group', channel: 'onebot', participantIds: ['aiko'], replyEnabled: true, scheduler: { enabled: false }, channelTarget: { accountId: 'fixture', platform: 'qq', kind: 'group', targetId: 'qq:group:12345', externalTargetId: '12345' } });
  async function incoming(id, message) { return router.incoming({ accountId: 'fixture', pluginId: 'suna-napcat', event: { post_type: 'message', message_type: 'group', group_id: '12345', self_id: '33333', user_id: '44444', message_id: id, sender: { nickname: '实际发送者' }, message } }); }
  t.after(async () => { await router.close(); await book.close(); await rm(directory, { recursive: true, force: true }); });
  return { router, book, conversation, incoming, calls, requests, state };
}

test('actual router/Book/runtime retain nickname+QQ while the displayed bubble uses nickname and original sender/trigger', async t => {
  const s = await fixture(t); await s.incoming('new-at', [at('33333'), txt(' '), at('218471571'), txt(' 电梯中；普通正文 218471571 @218471571')]);
  assert.equal(s.requests.length, 1); const request = s.requests[0], message = s.book.snapshot().messages.find(m => m.externalId === 'new-at');
  assert.equal(message.sender.id, '44444'); assert.deepEqual(message.mentionIds, ['aiko']);
  assert.match(request.inputPrompt, /@小明（QQ：218471571）/); assert.match(JSON.stringify(request.messages), /群内机器人/);
  assert.equal(message.blocks.find(block => block.type === 'mention' && block.userId === '218471571').name, '小明');
  assert.equal(messageBlocks(message)[0].text, '@群内机器人 @小明 电梯中；普通正文 218471571 @218471571');
  assert.equal(request.authority.sender.id, '44444'); assert.equal(request.authority.isOwner, false);
});

test('legacy source at must be confirmed by exact account/message/group/sender and supplies strong restoration evidence', async t => {
  const s = await fixture(t); await s.incoming('legacy-at', [txt('@218471571 电梯中')]);
  const message = s.book.snapshot().messages.find(m => m.externalId === 'legacy-at');
  const actual = { message_id: 'legacy-at', message_type: 'group', group_id: '12345', user_id: '44444', message: [at('218471571'), txt(' 电梯中')] }; s.state.source = actual;
  const recovered = await s.router.recoverMentions(message); assert.equal(recovered.verified, true); assert.equal(recovered.text, '@小明（QQ：218471571） 电梯中'); assert.equal(messageBlocks(recovered)[0].text, '@小明 电梯中');
  assert.deepEqual(recovered.source, { conversationId: s.conversation.id, channel: 'onebot', platform: 'qq', accountId: 'fixture', kind: 'group', targetId: 'qq:group:12345', externalTargetId: '12345', messageId: 'legacy-at', senderId: '44444' });
  for (const patch of [{ message_id: 'other' }, { group_id: 'other' }, { user_id: 'other' }, { message: [txt('@218471571 电梯中')] }, { message: [at('218471571'), txt(' 正文被编辑')] }]) { s.state.source = { ...actual, ...patch }; assert.equal(await s.router.recoverMentions(message), null); }
  assert.equal(s.book.snapshot().messages.find(m => m.id === message.id).text, '@218471571 电梯中', 'router alone never mutates stored history');
});

test('mention restoration reuses archived media in place and never starts an image download', async t => {
  const s = await fixture(t); await s.incoming('legacy-media', [txt('@218471571[图片]后')]);
  const stored = s.book.snapshot().messages.find(m => m.externalId === 'legacy-media'), image = { type: 'image', url: '/media-local/' + 'a'.repeat(64) + '.png', alt: '已归档' };
  const message = { ...stored, blocks: [{ type: 'text', text: '@218471571' }, image, { type: 'text', text: '后' }] };
  s.state.source = { message_id: stored.externalId, message_type: 'group', group_id: '12345', user_id: '44444', message: [at('218471571'), { type: 'image', data: { url: 'https://must-not-download.invalid/a' } }, txt('后')] };
  const result = await s.router.recoverMentions(message); assert.ok(result?.verified); assert.deepEqual(result.blocks.find(block => block.type === 'image'), image); assert.match(result.text, /QQ：218471571/);
});

test('a route or account binding change while source lookup waits rejects late restoration', async t => {
  const s = await fixture(t); await s.incoming('legacy-race', [txt('@218471571 电梯中')]);
  const message = s.book.snapshot().messages.find(m => m.externalId === 'legacy-race');
  s.state.source = { message_id: message.externalId, message_type: 'group', group_id: '12345', user_id: '44444', message: [at('218471571'), txt(' 电梯中')] };
  let release, entered; const arrived = new Promise(resolve => { entered = resolve; }); s.state.beforeGet = () => new Promise(resolve => { release = resolve; entered(); });
  const pending = s.router.recoverMentions(message); await arrived; await s.router.saveConfig('fixture', { changed: true }); release(); assert.equal(await pending, null);
});

test('verified router restoration commits through Book and reaches the next Agent context without replaying the old trigger', async t => {
  const s = await fixture(t); await s.incoming('history-roundtrip', [txt('@218471571 电梯中')]);
  const original = s.book.snapshot().messages.find(m => m.externalId === 'history-roundtrip');
  s.state.source = { message_id: original.externalId, message_type: 'group', group_id: '12345', user_id: '44444', message: [at('218471571'), txt(' 电梯中')] };
  const result = await s.book.materializeChannelMentions({ conversationId: s.conversation.id, messageIds: [original.id] }, (message, options) => s.router.recoverMentions(message, options));
  assert.equal(result.messages[0].text, '@小明（QQ：218471571） 电梯中'); assert.equal(messageBlocks(result.messages[0])[0].text, '@小明 电梯中');
  for (const key of ['id', 'externalId', 'sequence', 'createdAt', 'sender', 'mentionIds', 'replyToMessageId', 'dispatchEligible']) assert.deepEqual(result.messages[0][key], original[key], key);
  assert.equal(s.requests.length, 0, 'restoring history never dispatches an old input');
  await s.incoming('next-user-turn', [at('33333'), txt('继续')]); assert.equal(s.requests.length, 1);
  assert.match(s.requests[0].messages.find(m => m.id === original.id).text, /@小明（QQ：218471571）/);
});
