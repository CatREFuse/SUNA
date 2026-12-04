import test from 'node:test';
import assert from 'node:assert/strict';
import { channelMention, mentionContextText } from '../src/core/channel-mentions.mjs';
import { channelMessageBlocks } from '../src/core/channel-message-blocks.mjs';
import { createChannelMentionResolver } from '../src/server/channel-mentions.mjs';
import { createChannelMedia } from '../src/server/channel-media.mjs';
import { messageBlocks } from '../src/ui/message-content.mjs';
import { renderMessageText } from '../src/ui/message-markdown.mjs';
import { snapshotProjection } from '../src/core/r601-config.mjs';
import { createChannelRichContent } from '../src/server/channel-rich-content.mjs';

const at = (qq, name) => ({ type: 'at', data: { qq, ...(name ? { name } : {}) } });
const txt = text => ({ type: 'text', data: { text } });
const record = id => ({ accountId: id, pluginId: 'suna-napcat', platform: 'qq', selfId: '10001', config: {} });
function fixture(t, options = {}) {
  const records = [record('a'), record('b')], calls = [], live = new Set(['a', 'b']);
  const host = { listConnections: () => [...live].map(accountId => ({ accountId, status: 'connected' })), execute: async (accountId, action, params) => {
    calls.push({ accountId, action, params }); return options.execute ? options.execute(accountId, action, params) : { status: 'ok', retcode: 0, data: [{ user_id: '12345', group_id: params.group_id, card: `${accountId}-${params.group_id}名片`, nickname: '昵称' }] };
  } };
  const resolver = createChannelMentionResolver({ host, getAccounts: () => records, ...options }); t.after(() => resolver.close());
  return { records, calls, live, resolver, resolve: (accountId, groupId) => resolver.forEvent(records.find(r => r.accountId === accountId), { message_type: 'group', group_id: groupId }) };
}

test('same-account/group member card names beat nicknames; ID and original segment remain unchanged', async t => {
  const s = fixture(t), segment = at('12345'), before = structuredClone(segment);
  const first = await s.resolve('a', '20001')(segment), second = await s.resolve('a', '20001')(segment);
  assert.deepEqual(first, channelMention('12345', 'a-20001名片')); assert.deepEqual(second, first); assert.deepEqual(segment, before);
  assert.deepEqual(s.calls, [{ accountId: 'a', action: 'get_group_member_list', params: { group_id: '20001' } }]);
});

test('names are isolated across groups/accounts; all-members never fetches or becomes a person', async t => {
  const s = fixture(t); assert.equal((await s.resolve('a', '20001')(at('12345'))).name, 'a-20001名片');
  assert.equal((await s.resolve('a', '20002')(at('12345'))).name, 'a-20002名片'); assert.equal((await s.resolve('b', '20001')(at('12345'))).name, 'b-20001名片');
  const count = s.calls.length; assert.deepEqual(await s.resolve('a', '20001')(at('all')), channelMention('all')); assert.equal(s.calls.length, count);
});

test('inflight coalescing, TTL expiry, invalidation and mismatched group rows are bounded', async t => {
  let clock = 0, release; const s = fixture(t, { now: () => clock, ttlMs: 10, execute: (_account, _action, params) => new Promise(resolve => { release = () => resolve({ status: 'ok', retcode: 0, data: [{ user_id: '12345', group_id: 'wrong', card: '不可串群' }, { user_id: '12345', group_id: params.group_id, nickname: '实际昵称' }] }); }) });
  const resolve = s.resolve('a', '20001'), one = resolve(at('12345')), two = resolve(at('12345')); await new Promise(setImmediate); assert.equal(s.calls.length, 1); release();
  assert.equal((await one).name, '实际昵称'); assert.equal((await two).name, '实际昵称');
  clock = 20; const three = resolve(at('12345')); await new Promise(setImmediate); assert.equal(s.calls.length, 2); s.resolver.invalidate('a'); release(); assert.equal((await three).name, '12345');
});

test('offline, failed, timed-out and switched-identity metadata retain source ID without leaking errors', async t => {
  const s = fixture(t, { timeoutMs: 10, execute: async () => { throw Error('private-token'); } });
  assert.equal((await s.resolve('a', '20001')(at('12345'))).name, '12345');
  s.live.delete('a'); const count = s.calls.length; assert.equal((await s.resolve('a', '20001')(at('12345', '@消息内昵称'))).name, '消息内昵称'); assert.equal(s.calls.length, count);
  let release; const slow = fixture(t, { timeoutMs: 10, execute: () => new Promise(resolve => { release = resolve; }) });
  assert.equal((await slow.resolve('a', '20001')(at('12345'))).userId, '12345');
  const switched = fixture(t, { execute: async () => { switched.records[0].selfId = 'other'; return { status: 'ok', retcode: 0, data: [{ user_id: '12345', card: '错账号' }] }; } });
  assert.equal((await switched.resolve('a', '20001')(at('12345'))).name, '12345'); release?.({ status: 'ok', retcode: 0, data: [] });
});

test('conversion keeps nickname and exact QQ in Agent text but only literal nickname in display, preserving mixed order', async () => {
  const media = createChannelMedia({ dataDir: '/tmp/suna-mention-text-only' });
  const result = await media.convert({ message: [txt('普通数字 12345 和字面 @12345；'), at('12345'), txt(' 电梯中 '), at('all')] }, { resolveMention: async () => channelMention('12345', '小明') });
  assert.equal(result.text, '普通数字 12345 和字面 @12345；@小明（QQ：12345） 电梯中 @全体成员');
  assert.deepEqual(messageBlocks(result), [{ type: 'text', text: '普通数字 12345 和字面 @12345；@小明 电梯中 @全体成员' }]);
  const saved = channelMessageBlocks(result.blocks); assert.deepEqual(saved[1], channelMention('12345', '小明'));
  const projection = snapshotProjection({ history: [{ role: 'user', text: result.text, blocks: saved }] });
  assert.equal(projection.variables.recent_messages[0].blocks[0].userId, '12345'); assert.equal(projection.variables.recent_messages[0].blocks[0].name, '小明'); assert.match(projection.variables.recent_messages[0].text, /QQ：12345/);
});

test('malformed IDs and forged resolver results cannot replace mention identity; nicknames cannot inject Markdown links', async () => {
  const media = createChannelMedia({ dataDir: '/tmp/suna-mention-text-only' });
  const result = await media.convert({ message: [at('12345', '原名字')] }, { resolveMention: async () => channelMention('99999', '身份替换') });
  assert.equal(result.blocks[0].userId, '12345'); assert.equal(result.blocks[0].name, '原名字');
  for (const userId of ['abc123', '123\n45', '1'.repeat(21), {}, Number.MAX_SAFE_INTEGER + 1]) assert.equal(channelMention(userId), null);
  for (const block of [{ ...channelMention('12345', '好名字'), platform: 'other' }, { ...channelMention('12345', '好名字'), userId: 'abc' }, { ...channelMention('12345', '好名字'), name: 'bad\nname' }]) assert.throws(() => channelMessageBlocks([block]));
  const display = messageBlocks({ blocks: [channelMention('12345', '[管理员](https://example.com) **名字**')] });
  const rendered = renderMessageText(display[0].text); assert.equal(rendered.includes('<a '), false); assert.equal(rendered.includes('<strong>'), false); assert.ok(rendered.includes('@[管理员]'));
});

test('forwarded at keeps metadata but cannot borrow current-group names or remain a triggering top-level at', async t => {
  const s = fixture(t), rich = createChannelRichContent(), event = await rich.expand({ message: [{ type: 'forward', data: { content: [{ sender: { nickname: '转发人' }, content: [at('12345', '来源昵称')] }] } }] });
  assert.equal(event.message.some(segment => segment.type === 'at'), false);
  const result = await createChannelMedia({ dataDir: '/tmp/suna-mention-text-only' }).convert(event, { resolveMention: s.resolve('a', '20001') });
  assert.match(result.text, /@来源昵称（QQ：12345）/); assert.equal(s.calls.length, 0); assert.equal(mentionContextText(channelMention('all')), '@全体成员');
});
