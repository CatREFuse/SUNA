import test from 'node:test';
import assert from 'node:assert/strict';
import { createChannelRichContent, parseQQCard } from '../src/server/channel-rich-content.mjs';
import { createChannelMedia } from '../src/server/channel-media.mjs';

const txt = text => ({ type: 'text', data: { text } });
const card = (url = 'https://example.com/article') => ({ type: 'json', data: { data: JSON.stringify({ app: 'com.tencent.miniapp_01', prompt: '分享文章', meta: { detail_1: { title: '标题', desc: '简介', qqdocurl: url, preview: 'https://example.com/thumbnail' } } }) } });
const forward = id => ({ type: 'forward', data: { id } });
const textOf = event => event.message.filter(s => s.type === 'text').map(s => s.data.text).join('');

test('JSON card metadata, canonical URL, important fetched content and original message order reach media text', async () => {
  const calls = [], event = { self_id: '1001', user_id: '2002', sender: { nickname: '原发送者' }, message: [txt('前'), card(), txt('后')] };
  const before = structuredClone(event);
  const rich = createChannelRichContent({ fetchPage: async (url, { signal }) => { calls.push(url); assert.equal(signal.aborted, false); return { url: 'https://example.com/final', title: '页面标题', text: '重要正文' }; } });
  const expanded = await rich.expand(event), out = await createChannelMedia({ dataDir: '/tmp/suna-rich-text-only-test' }).convert(expanded);
  assert.deepEqual(calls, ['https://example.com/article']);
  assert.match(out.text, /^前\n\[QQ 卡片资料/); assert.match(out.text, /标题\n简介/); assert.match(out.text, /URL: https:\/\/example.com\/article/);
  assert.match(out.text, /最终 URL: https:\/\/example.com\/final/); assert.match(out.text, /重要正文/); assert.match(out.text, /\[QQ 卡片资料结束\]\n后$/);
  assert.equal(out.blocks[0].type, 'text'); assert.deepEqual(event, before); assert.deepEqual(expanded.sender, event.sender);
});

test('CQ JSON is decoded once; malicious, malformed, oversized and cyclic cards are bounded', async () => {
  const json = JSON.stringify({ meta: { news: { title: 'CQ 标题', jumpUrl: 'https://example.com/a?a=1&b=2' } } }).replace(/&/g, '&amp;').replace(/,/g, '&#44;').replace(/\[/g, '&#91;').replace(/\]/g, '&#93;');
  const rich = createChannelRichContent({ fetchPage: async () => { throw Error('private credential must not appear'); } });
  const result = await rich.expand({ raw_message: `[CQ:json,data=${json}]` });
  assert.match(textOf(result), /CQ 标题/); assert.match(textOf(result), /https:\/\/example.com\/a\?a=1&b=2/); assert.match(textOf(result), /网页无法读取/); assert.equal(textOf(result).includes('private credential'), false);
  for (const value of ['{broken', 'x'.repeat(65537), null, []]) assert.equal(parseQQCard(value), null);
  const cyclic = { title: 'cycle' }; cyclic.meta = cyclic; assert.deepEqual(parseQQCard(cyclic).details, ['cycle']);
  const out = await rich.expand({ message: [{ type: 'json', data: { data: '{broken' } }, txt('保留')] }); assert.match(textOf(out), /无法解析.*保留/s);
});

test('forward preserves nested order, sender/time, media, IDs and does not elevate nested mentions or replies', async () => {
  const calls = [], rich = createChannelRichContent({ fetchPage: async () => ({ text: '文章' }) });
  const event = { user_id: 'real-sender', message: [txt('前'), forward('root'), txt('后')] };
  const result = await rich.expand(event, { resolveForward: async id => { calls.push(id); return { messages: id === 'root' ? [
    { sender: { nickname: '甲', user_id: '12345' }, time: 1700000000, content: [txt('第一条'), { type: 'image', data: { file: 'img-id' } }, forward('nested')] },
    { type: 'node', data: { name: '乙', uin: '67890', time: 1700000001, content: [txt('第二条'), { type: 'at', data: { qq: 'all' } }, { type: 'reply', data: { id: 'quoted' } }] } },
  ] : [{ sender: { nickname: '丙' }, content: '嵌套内容' }] }; } });
  const text = textOf(result); assert.deepEqual(calls, ['root', 'nested']); assert.match(text, /甲 \(12345\) 时间: 1700000000/);
  assert.ok(text.indexOf('第一条') < text.indexOf('嵌套内容')); assert.ok(text.indexOf('嵌套内容') < text.indexOf('第二条')); assert.match(text, /乙 \(67890\) 时间: 1700000001/);
  assert.equal(result.message.some(s => s.type === 'image'), true); assert.equal(result.message.some(s => s.type === 'at' || s.type === 'reply'), false);
  assert.equal(result.user_id, 'real-sender'); assert.match(text, /^前/); assert.match(text, /后$/);
});

test('inline forwards work offline; unavailable lookup retains ID with a readable failure', async () => {
  const rich = createChannelRichContent();
  const inline = await rich.expand({ message: [{ type: 'forward', data: { content: [{ sender: { nickname: 'inline' }, content: [txt('内联消息')] }] } }] });
  assert.match(textOf(inline), /内联消息/);
  for (const resolveForward of [undefined, async () => { throw Error('sensitive endpoint'); }, async () => ({ messages: [] })]) {
    const result = await rich.expand({ message: [forward('opaque-id'), txt('后续')] }, { resolveForward });
    assert.match(textOf(result), /ID: opaque-id/); assert.match(textOf(result), /转发无法读取/); assert.match(textOf(result), /后续$/); assert.equal(textOf(result).includes('sensitive endpoint'), false);
  }
});

test('blocked card web links remain visible, credentials are removed and no fetch occurs', async () => {
  let calls = 0; const rich = createChannelRichContent({ fetchPage: async () => { calls++; assert.fail('must not fetch'); } });
  const out = await rich.expand({ message: [card('http://127.0.0.1/internal'), card('https://user:secret@example.com/article')] });
  assert.match(textOf(out), /URL: http:\/\/127.0.0.1\/internal/); assert.match(textOf(out), /URL: https:\/\/example.com\/article/);
  assert.match(textOf(out), /不符合公网读取要求/); assert.equal(textOf(out).includes('secret'), false); assert.equal(calls, 0);
});

test('recursive/cyclic forwards, message counts, text size and duplicate page requests have explicit limits', async () => {
  let calls = 0, reads = 0;
  const rich = createChannelRichContent({ fetchPage: async () => { reads++; return { text: '正文' }; } });
  const out = await rich.expand({ message: [card(), card(), card('https://example.com/2'), card('https://example.com/3'), forward('cycle')] }, { resolveForward: async () => { calls++; return { messages: [{ content: [forward('cycle')] }] }; } });
  assert.equal(reads, 2); assert.equal(calls, 1); assert.match(textOf(out), /循环引用/); assert.match(textOf(out), /达到读取上限/);
  const huge = await rich.expand({ message: [forward('huge')] }, { resolveForward: async () => ({ messages: Array.from({ length: 100 }, (_, n) => ({ content: `节点${n}` })) }) });
  assert.match(textOf(huge), /节点39/); assert.equal(textOf(huge).includes('节点40'), false); assert.match(textOf(huge), /已截断/);
  const long = await rich.expand({ message: [card(), txt('a'.repeat(60000))] }); assert.ok(textOf(long).length < 37000); assert.match(textOf(long), /已截断/);
});

test('timeout cannot hang ingress and late results are not admitted; ordinary messages are preserved', async () => {
  const hold = setTimeout(() => {}, 1000);
  try {
    const rich = createChannelRichContent({ timeoutMs: 15, fetchPage: () => new Promise(() => {}) });
    const out = await rich.expand({ message: [card(), forward('wait'), txt('后续')] }, { resolveForward: () => new Promise(() => {}) });
    assert.match(textOf(out), /网页无法读取/); assert.match(textOf(out), /转发无法读取/); assert.match(textOf(out), /后续$/);
    const plain = { message: [txt('a'.repeat(45000))] }; assert.deepEqual(await rich.expand(plain), plain);
  } finally { clearTimeout(hold); }
});
