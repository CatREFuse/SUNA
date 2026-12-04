import test from 'node:test';
import assert from 'node:assert/strict';
import { nextTick } from 'vue';
import { componentFixture } from './vue-setup-fixture.mjs';
import * as content from '../src/ui/message-content.mjs';

const mention = { type: 'mention', platform: 'qq', userId: '218471571', name: '小明' };
const old = { id: 'old', conversationId: 'group', externalId: 'source-id', text: '@218471571 电梯中', role: 'user', sender: { id: 'other', name: '发送人', type: 'human' }, status: 'received', createdAt: '' };
async function fixture(t, message = old, extra = {}) {
  const observers = [], signals = []; let underlying;
  class Observer { constructor(callback) { this.callback = callback; observers.push(this); } observe() { this.connected = true; } disconnect() { this.connected = false; } trigger(visible = true) { this.callback([{ isIntersecting: visible }]); } }
  const disposers=[];const lifecycle={after(fn){let done=false;const dispose=()=>{if(!done){done=true;fn()}};disposers.push(dispose);t.after(dispose)}};
  const result = await componentFixture(lifecycle, 'components/MessageContent.vue', { message: structuredClone(message), channel: true, active: true, ...extra }, { modules: { '../message-content.mjs': content, '../message-markdown.mjs': { renderMessageText: text => text }, '../api': { request: (...args) => { signals.push(args[4]); return new Promise((resolve, reject) => { underlying = { resolve, reject, args }; }); } } }, globals: { IntersectionObserver: Observer, AbortController } });
  result.ui.host.value = {}; result.ui.observeMedia(); return { ...result, observers, signals, dispose(){for(const fn of disposers)fn()}, get pending() { return underlying; } };
}
const flush = async () => { await new Promise(setImmediate); await nextTick(); };

test('only visible historical candidates request once and display nickname after verified server recovery', async t => {
  const s = await fixture(t); assert.equal(s.signals.length, 0); s.observers.at(-1).trigger(false); assert.equal(s.signals.length, 0); s.observers.at(-1).trigger();
  assert.equal(s.signals.length, 1); assert.equal(s.pending.args[0], '/conversations/group/media'); assert.equal(s.pending.args[1].messageIds[0], old.id);
  s.pending.resolve({ messages: [{ ...old, text: '@小明（QQ：218471571） 电梯中', blocks: [mention, { type: 'text', text: ' 电梯中' }] }] }); await flush();
  assert.equal(s.ui.blocks.value[0].text, '@小明 电梯中'); s.ui.observeMedia(); s.observers.at(-1).trigger(); await s.ui.recoverMedia(); assert.equal(s.signals.length, 1);
});

test('literal numeric text is never rewritten when original QQ source has no at, and failures do not loop', async t => {
  const s = await fixture(t); s.observers.at(-1).trigger(); s.pending.resolve({ messages: [old] }); await flush();
  assert.equal(s.ui.blocks.value[0].text, old.text); assert.equal(s.ui.recovery.value, 'done'); await s.ui.recoverMedia(); assert.equal(s.signals.length, 1);
  const failed = await fixture(t); failed.observers.at(-1).trigger(); failed.pending.reject(new Error('原消息无法读取')); await flush(); await failed.ui.recoverMedia(); failed.ui.observeMedia(); assert.equal(failed.signals.length, 1); assert.equal(failed.ui.blocks.value[0].text, old.text);
});

test('manual/new structured/no-platform-ID/inactive messages do not schedule historical metadata work', async t => {
  for (const [message, extra] of [[{ ...old, taskId: 'manual' }, {}], [{ ...old, source: { type: 'manual' } }, {}], [{ ...old, blocks: [mention] }, {}], [{ ...old, externalId: undefined }, {}], [old, { active: false }], [old, { channel: false }]]) {
    const s = await fixture(t, message, extra); assert.equal(s.observers.length, 0); assert.equal(s.signals.length, 0);
  }
});

test('leaving or unmounting aborts pending restoration and ignores late results', async t => {
  const s = await fixture(t); s.observers.at(-1).trigger(); const pending = s.pending; s.props.active = false; await nextTick(); assert.equal(s.signals[0].aborted, true);
  pending.resolve({ messages: [{ ...old, blocks: [mention] }] }); await flush(); assert.equal(s.ui.recovered.value, null);
  const removed = await fixture(t); removed.observers.at(-1).trigger(); const late = removed.pending; removed.dispose(); assert.equal(removed.signals[0].aborted, true); late.resolve({ messages: [{ ...old, blocks: [mention] }] }); await flush(); assert.equal(removed.ui.recovered.value, null);
});

test('adding mention blocks before media never replaces an already available image with a failure', async t => {
  const image = { type: 'image', url: '/media-local/' + 'a'.repeat(64) + '.png', alt: '原图' };
  const s = await fixture(t, { ...old, blocks: [{ type: 'text', text: old.text }, image] }); s.observers.at(-1).trigger();
  s.pending.resolve({ messages: [{ ...old, blocks: [mention, { type: 'text', text: ' 电梯中' }, { type: 'unavailable', mediaType: 'image', text: '图片无法加载' }] }] }); await flush();
  assert.equal(s.ui.blocks.value[0].text, '@小明 电梯中'); assert.equal(s.ui.blocks.value[1].type, 'image'); assert.equal(s.ui.blocks.value[1].url, image.url);
});
