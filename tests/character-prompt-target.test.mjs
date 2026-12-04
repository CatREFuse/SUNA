import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { nextTick } from 'vue';
import { componentFixture, settle } from './vue-setup-fixture.mjs';
import {managementFixture} from './fixtures/management-window.mjs';
import {managementTargetFromSearch,managementUrl} from '../src/ui/management-navigation.mjs';

const prompt = (key, patch = {}) => ({ id: key, key, scope: 'runtime', name: 'system', content: '全局已发布', draft: '全局未发布草稿', version: 4, revision: 2, metadata: { model: 'published' }, draftMetadata: { model: 'draft' }, ...patch });
const state = (overrides = []) => ({ prompts: [prompt('global'), ...overrides], characters: [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }], conversations: [], settings: {} });
const fixture = (t, overrides = [], target = { characterId: 'a' }) => componentFixture(t, 'views/PromptsView.vue', { active: true, state: state(overrides), promptTarget: target });

test('global-only editor excludes role records through selection, scope, legacy targets and overrides', async t => {
  const role = prompt('a:system', { characterId: 'a', draft: '甲的专用配置' });
  const tool = prompt('global:tool', { scope: 'tool', name: 'send_message' });
  const roleTool = prompt('a:tool', { characterId: 'a', scope: 'tool', name: 'send_message' });
  const data = state([tool, roleTool]); data.prompts.unshift(role);
  const { ui, props, calls } = await componentFixture(t, 'views/PromptsView.vue', { active: true, globalOnly: true, state: data });
  assert.equal(ui.selected.value, 'global');
  assert.equal(ui.entries.value.some(p => p.characterId), false);
  ui.select(role.key);
  assert.equal(ui.selected.value, 'global');
  ui.changeScope('tool');
  assert.equal(ui.selected.value, tool.key);
  props.promptTarget = { characterId: 'a', scope: 'runtime', name: 'system' };
  await nextTick();
  assert.equal(ui.selected.value, 'global');
  assert.equal(ui.targetContext.value, undefined);
  assert.equal(ui.inherited.value, false);
  ui.openOverride();
  assert.equal(ui.overrideOpen.value, false);
  await ui.createOverride();
  assert.equal(calls.length, 0);
  ui.text.value = '共有未保存';
  props.promptTarget = { characterId: 'b', scope: 'tool', name: 'send_message' };
  await nextTick();
  assert.equal(ui.discardOpen.value, true);
  assert.equal(ui.text.value, '共有未保存');
  ui.cancelPending();
  assert.equal(ui.selected.value, 'global');
});

test('scoped import/export never includes or writes a different configuration owner', async t => {
  const role = prompt('a:system', { characterId: 'a' });
  const envelope = { schema: 'book.prompt-config', version: 1, prompts: state([role]).prompts };
  const global = await componentFixture(t, 'views/PromptsView.vue', { active: true, globalOnly: true, state: state([role]) });
  assert.deepEqual(global.ui.scopedEnvelope(envelope).prompts.map(p => p.key), ['global']);
  assert.throws(() => global.ui.scopedEnvelope(envelope, true), /仅支持共有/);
  const input = { files: [{ text: async () => JSON.stringify(envelope) }], value: 'file' };
  await global.ui.importConfig({ target: input });
  assert.equal(global.calls.length, 0);
  assert.equal(global.events.filter(e => e[0] === 'error').length, 1);
  const local = await componentFixture(t, 'views/PromptsView.vue', { active: true, characterOnly: true, state: state([role]), promptTarget: { characterId: 'a' } });
  assert.deepEqual(local.ui.scopedEnvelope(envelope).prompts.map(p => p.key), ['a:system']);
  assert.throws(() => local.ui.scopedEnvelope(envelope, true), /当前角色/);
  assert.throws(() => local.ui.scopedEnvelope({ ...envelope, prompts: [prompt('b:system', { characterId: 'b' })] }, true), /当前角色/);
  assert.equal(local.ui.scopedEnvelope({ ...envelope, prompts: [role] }, true).prompts.length, 1);
});

test('character-only editor cannot leave its owner or write inherited global configuration', async t => {
  const { ui, calls } = await componentFixture(t, 'views/PromptsView.vue', { active: true, characterOnly: true, state: state([prompt('b:system', { characterId: 'b' })]), promptTarget: { characterId: 'a' } });
  assert.equal(ui.inherited.value, true);
  ui.viewGlobal();
  assert.equal(ui.targetContext.value.characterId, 'a');
  ui.select('b:system');
  assert.equal(ui.selected.value, 'global');
  assert.equal(await ui.save(), false);
  ui.overrideCharacter.value = 'b';
  await ui.createOverride();
  assert.equal(calls.length, 0);
});

test('character-only editor rejects absent ownership while global-only targets may omit a role', async t => {
  const role = await componentFixture(t, 'views/PromptsView.vue', { active: true, characterOnly: true, state: state(), promptTarget: { scope: 'runtime' } });
  assert.equal(role.ui.selected.value, '');
  assert.match(role.ui.targetError.value, /有效角色/);
  assert.equal(role.ui.current.value, undefined);
  assert.equal(await role.ui.save(), false);
  await role.ui.createOverride();
  assert.equal(role.calls.length, 0);
  const global = await componentFixture(t, 'views/PromptsView.vue', { active: true, globalOnly: true, state: state(), promptTarget: { scope: 'runtime', name: 'system' } });
  assert.equal(global.ui.selected.value, 'global');
  assert.equal(global.ui.targetError.value, '');
});

test('parent leave gate preserves dirty drafts on cancel and saves the original owner before leaving', async t => {
  const { ui, calls } = await fixture(t, [prompt('a:system', { characterId: 'a', draft: '甲原文' })]);
  ui.text.value = '甲未保存';
  const cancelled = ui.confirmLeave();
  assert.equal(ui.discardOpen.value, true);
  ui.cancelPending();
  assert.equal(await cancelled, false);
  assert.equal(ui.text.value, '甲未保存');
  const leaving = ui.confirmLeave();
  const saving = ui.saveAndSelectPending();
  assert.equal(calls[0].body.characterId, 'a');
  assert.equal(calls[0].body.content, '甲未保存');
  await settle(calls[0], { version: 5 });
  await saving;
  assert.equal(await leaving, true);
  assert.equal(ui.dirty.value, false);
  ui.text.value = '再编辑';
  const discarding = ui.confirmLeave();
  ui.finishPending();
  assert.equal(await discarding, true);
  assert.equal(ui.dirty.value, false);
});

test('target chooses the exact role override and scope; refreshing preserves dirty role text and version', async t => {
  const a = prompt('a:system', { characterId: 'a', draft: '甲草稿' }), b = prompt('b:system', { characterId: 'b', draft: '乙草稿' });
  const { ui, props, state: data } = await fixture(t, [a, b]);
  assert.equal(ui.selected.value, a.key);
  assert.equal(ui.characterId.value, 'a');
  assert.equal(ui.inherited.value, false);
  assert.equal(ui.entries.value.some(entry => entry.characterId === 'b'), false);
  ui.text.value = '甲正在编辑';
  props.promptTarget = { characterId: 'a', requestId: 2 };
  await nextTick();
  assert.equal(ui.text.value, '甲正在编辑');
  data.prompts = data.prompts.map(entry => entry.key === a.key ? { ...entry, draft: '服务器较新草稿', version: 8 } : entry);
  await nextTick();
  assert.equal(ui.text.value, '甲正在编辑');
  assert.equal(ui.baseVersion.value, 4);
  props.promptTarget = { characterId: 'b' };
  await nextTick();
  assert.equal(ui.discardOpen.value, true);
  assert.equal(ui.selected.value, a.key);
  ui.finishPending();
  assert.equal(ui.selected.value, b.key);
  assert.equal(ui.characterId.value, 'b');
  assert.equal(ui.text.value, '乙草稿');
});

test('inherited template is published, read-only and creates a role override without writing global', async t => {
  const { ui, calls, state: data } = await fixture(t);
  assert.equal(ui.selected.value, 'global');
  assert.equal(ui.inherited.value, true);
  assert.equal(ui.text.value, '全局已发布');
  assert.equal(ui.metadata.value.model, 'published');
  assert.equal(await ui.save(), false);
  await ui.restore(1);
  assert.equal(calls.length, 0);
  const creating = ui.createInheritedOverride();
  assert.deepEqual(calls[0].body, { scope: 'runtime', name: 'system', characterId: 'a', content: '全局已发布', label: 'system', metadata: { model: 'published' }, expectedRevision: 0 });
  const created = prompt('a:system', { characterId: 'a', draft: '全局已发布', version: 1, revision: 1 });
  await settle(calls[0], created);
  await creating;
  assert.equal(ui.selected.value, 'a:system');
  assert.equal(ui.current.value.characterId, 'a');
  assert.equal(ui.inherited.value, false);
  ui.text.value = '甲的专用编辑';
  data.prompts = [...data.prompts, created];
  await nextTick();
  assert.equal(ui.text.value, '甲的专用编辑');
  assert.equal(ui.dirty.value, true);
});

test('save-before-external-switch saves the original role with version and then opens requested role', async t => {
  const { ui, props, calls } = await fixture(t, [prompt('a:system', { characterId: 'a', draft: '甲原文' }), prompt('b:system', { characterId: 'b', draft: '乙原文' })]);
  ui.text.value = '甲提交内容';
  props.promptTarget = { characterId: 'b' };
  await nextTick();
  const saving = ui.saveAndSelectPending();
  assert.equal(calls[0].body.characterId, 'a');
  assert.equal(calls[0].body.expectedVersion, 4);
  assert.equal(calls[0].body.content, '甲提交内容');
  await settle(calls[0], { version: 5 });
  await saving;
  assert.equal(ui.discardOpen.value, false);
  assert.equal(ui.selected.value, 'b:system');
  assert.equal(ui.text.value, '乙原文');
});

test('new typing, cancel and newer target events cannot silently discard or redirect the old draft', async t => {
  const { ui, props, calls } = await fixture(t, [prompt('a:system', { characterId: 'a', draft: '甲原文' }), prompt('b:system', { characterId: 'b', draft: '乙原文' }), prompt('b:tool', { characterId: 'b', scope: 'tool', name: 'send_message', draft: '乙工具' })]);
  ui.text.value = '甲提交内容';
  props.promptTarget = { characterId: 'b' };
  await nextTick();
  const saving = ui.saveAndSelectPending();
  ui.text.value = '甲继续编辑';
  props.promptTarget = { characterId: 'b', scope: 'tool', name: 'send_message' };
  await nextTick();
  await settle(calls[0], { version: 5 });
  await saving;
  assert.equal(ui.text.value, '甲继续编辑');
  assert.equal(ui.selected.value, 'a:system');
  assert.equal(ui.discardOpen.value, true);
  ui.cancelPending();
  assert.equal(ui.text.value, '甲继续编辑');
  assert.equal(ui.targetContext.value.characterId, 'a');
  props.promptTarget = { characterId: 'b', scope: 'tool', name: 'send_message', requestId: 3 };
  await nextTick();
  ui.finishPending();
  assert.equal(ui.selected.value, 'b:tool');
  assert.equal(ui.text.value, '乙工具');
});

test('late override creation and preview responses cannot steal another role using the same global template', async t => {
  const { ui, props, calls } = await fixture(t);
  const previewing = ui.showPreview();
  const creating = ui.createInheritedOverride();
  props.promptTarget = { characterId: 'b' };
  await nextTick();
  assert.equal(ui.targetContext.value.characterId, 'b');
  await settle(calls[0], { text: '甲预览' });
  await previewing;
  assert.equal(ui.previewOpen.value, false);
  await settle(calls[1], prompt('a:system', { characterId: 'a' }));
  await creating;
  assert.equal(ui.selected.value, 'global');
  assert.equal(ui.targetContext.value.characterId, 'b');
  assert.equal(ui.overrideCharacter.value, 'b');
});

test('missing target is an explicit error and never falls back to an unrelated role or name', async t => {
  const { ui, props, calls } = await fixture(t, [prompt('a:tool', { characterId: 'a', scope: 'tool', name: 'send_message' })]);
  props.promptTarget = { characterId: 'b', scope: 'tool', name: 'not_available' };
  await nextTick();
  assert.equal(ui.selected.value, '');
  assert.equal(ui.targetError.value, '未找到对应提示词');
  assert.equal(await ui.save(), false);
  assert.equal(calls.length, 0);
  props.promptTarget = { characterId: 'missing' };
  await nextTick();
  assert.equal(ui.targetError.value, '角色不存在');
});

test('return to global config asks before discarding a role draft and removes role filtering', async t => {
  const { ui } = await fixture(t, [prompt('a:system', { characterId: 'a', draft: '甲原文' }), prompt('b:system', { characterId: 'b' })]);
  ui.text.value = '甲未保存';
  ui.viewGlobal();
  assert.equal(ui.discardOpen.value, true);
  assert.equal(ui.targetContext.value.characterId, 'a');
  assert.equal(ui.text.value, '甲未保存');
  ui.cancelPending();
  assert.equal(ui.text.value, '甲未保存');
  ui.viewGlobal();
  ui.finishPending();
  assert.equal(ui.targetContext.value, undefined);
  assert.equal(ui.selected.value, 'global');
  assert.equal(ui.inherited.value, false);
  assert.equal(ui.text.value, '全局未发布草稿');
  assert.equal(ui.entries.value.some(entry => entry.characterId === 'b'), true);
});

test('Electron settings targets reuse the independent manager and preserve latest prompt ownership without reloading drafts', async () => {
  const f=managementFixture();
  await f.navigation.openSettings({tab:'prompts',characterId:'a',scope:'tool'});
  await f.navigation.openSettings({tab:'prompts',characterId:'b'});
  const manager=f.windows[0];assert.equal(manager.sent.length,0);assert.equal(f.windows.length,1);assert.equal(f.getMain(),undefined);
  manager.finish();assert.equal(manager.sent.length,1);assert.equal(manager.sent[0][0],'sandbook:management-target');
  assert.deepEqual(manager.sent[0][1].settingsTarget,{tab:'prompts',characterId:'b'});
  manager.draft='角色未保存草稿';await f.navigation.openSettings({tab:'group',characterId:'a'});
  assert.deepEqual(manager.sent.at(-1)[1].settingsTarget,{tab:'group',characterId:'a'});assert.equal(manager.draft,'角色未保存草稿');assert.equal(manager.loads.length,1);
  await f.navigation.openSettings();assert.deepEqual(manager.sent.at(-1)[1].settingsTarget,{});
  await assert.rejects(f.navigation.openSettings({tab:'prompts',scope:'invalid'}),/提示词类型无效/);
});

test('manager owns legacy URL parsing while the global settings editor preserves other settings drafts', async t => {
  const target=managementTargetFromSearch('?window=settings&tab=prompts&characterId=a&scope=tool&name=send_message');assert.equal(target.settingsTarget.characterId,'a');assert.equal(managementTargetFromSearch(new URL(managementUrl('http://fixture.invalid/',target)).search).settingsTarget.characterId,'a');
  const { ui, props } = await componentFixture(t, 'views/SettingsView.vue', { active: false, state: state(), runtime: { mode: 'bundled' },target:{requestId:1,value:target.settingsTarget} }, { window: { sandbook: {} } });
  assert.equal(ui.settingsTab.value, 'prompts');
  assert.equal(ui.promptTarget.value.characterId, undefined);
  assert.equal(ui.promptTarget.value.scope, 'tool');
  const before = ui.promptTarget.value.requestId;
  const appearanceDraft = ui.appearanceForm.value;
  appearanceDraft.transparency = 73;
  props.target={requestId:1,value:{ tab:'prompts',characterId:'b' }};await nextTick();
  assert.equal(ui.promptTarget.value.characterId, undefined);
  assert.ok(ui.promptTarget.value.requestId > before);
  assert.equal(ui.appearanceForm.value, appearanceDraft);
  assert.equal(ui.appearanceForm.value.transparency, 73);
  props.target={requestId:2,value:{ tab:'group',characterId:'a' }};await nextTick();
  assert.equal(ui.settingsTab.value, 'group');
  assert.equal(ui.appearanceForm.value.transparency, 73);
  props.target={requestId:3,value:{ tab:'prompts',characterId:'b',scope:'invalid' }};await nextTick();
  assert.equal(ui.settingsTab.value, 'group');
});

test('preload forwards options, exposes only target payload and removes subscribed callbacks', async () => {
  const source = await readFile(new URL('../desktop/preload.cjs', import.meta.url), 'utf8');
  let bridge;
  const handlers = new Map(), calls = [];
  vm.runInNewContext(source, { process: { platform: 'darwin' }, require() { return { contextBridge: { exposeInMainWorld(_name, value) { bridge = value; } }, ipcRenderer: { invoke(...args) { calls.push(args); return Promise.resolve(); }, on(name, fn) { handlers.set(name, fn); }, removeListener(name, fn) { if (handlers.get(name) === fn) handlers.delete(name); } } }; } });
  await bridge.openSettings({ tab: 'prompts', characterId: 'a' });
  assert.deepEqual(calls[0], ['sandbook:open-settings', { tab: 'prompts', characterId: 'a' }]);
  let received;
  const stop = bridge.onSettingsTarget((...args) => { received = args; });
  handlers.get('sandbook:settings-target')({ sender: 'private IPC event' }, { characterId: 'b' });
  assert.deepEqual(received, [{ characterId: 'b' }]);
  stop();
  assert.equal(handlers.has('sandbook:settings-target'), true, 'document-level buffering remains active after unsubscribe');
  handlers.get('sandbook:settings-target')({ privateEvent: true }, { characterId: 'a' });
  assert.deepEqual(received, [{ characterId: 'b' }], 'unsubscribed callbacks are not called');
  assert.equal('ipcRenderer' in bridge, false);
});
