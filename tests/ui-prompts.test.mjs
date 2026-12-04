import test from 'node:test';
import assert from 'node:assert/strict';
import * as Vue from 'vue';
import { componentFixture, settle } from './vue-setup-fixture.mjs';

function fixture(t) {
  return componentFixture(t, 'views/PromptsView.vue', { active: true, state: {
    prompts: [
      { id: 'runtime:system', key: 'runtime:system', scope: 'runtime', name: 'system', content: 'A original', draft: 'A original', revision: 3, version: 7 },
      { id: 'tool:send_message', key: 'tool:send_message', scope: 'tool', name: 'send_message', characterId: 'aiko', content: 'B original', draft: 'B original', revision: 6, version: 20 },
    ],
    characters: [{ id: 'aiko', name: '助手' }], conversations: [], settings: {},
  } });
}

test('save and publish keep their original prompt and leave a newly selected editor untouched', async t => {
  const { ui, calls } = await fixture(t);
  ui.text.value = 'A submitted';
  const saving = ui.save();
  ui.select('tool:send_message', true);
  ui.text.value = 'B still being edited';
  await settle(calls[0], { version: 8 });
  assert.deepEqual(calls.map(({ url, body }) => ({ url, body })), [
    { url: '/prompts/draft', body: { scope: 'runtime', name: 'system', content: 'A submitted', label: 'system', metadata: {}, expectedVersion: 7 } },
    { url: '/prompts/publish', body: { scope: 'runtime', name: 'system', content: 'A submitted', label: 'system', metadata: {}, expectedRevision: 3, expectedVersion: 8 } },
  ]);
  await settle(calls[1], { version: 9, revision: 4 });
  assert.equal(await saving, false);
  assert.equal(ui.selected.value, 'tool:send_message');
  assert.equal(ui.text.value, 'B still being edited');
  assert.equal(ui.baseline.value, 'B original');
  assert.equal(ui.baseVersion.value, 20);
  assert.equal(ui.baseRevision.value, 6);
  assert.equal(ui.dirty.value, true);
});

test('typing during a save survives its snapshot and publication and remains unsaved', async t => {
  const { ui, calls, state } = await fixture(t);
  ui.text.value = 'A submitted';
  const saving = ui.save();
  ui.text.value = 'A newer local edit';
  await settle(calls[0], { version: 8 });
  state.prompts = state.prompts.map(p => p.scope === 'runtime' ? { ...p, draft: 'A submitted', version: 8 } : p);
  await Vue.nextTick();
  assert.equal(ui.text.value, 'A newer local edit');
  assert.equal(calls[1].body.content, 'A submitted');
  await settle(calls[1], { version: 9, revision: 4 });
  assert.equal(await saving, false);
  assert.equal(ui.text.value, 'A newer local edit');
  assert.equal(ui.baseline.value, 'A submitted');
  assert.equal(ui.baseVersion.value, 9);
  assert.equal(ui.baseRevision.value, 4);
  assert.equal(ui.dirty.value, true);
});

test('returning to the old text while saving is not overwritten by a saved-draft snapshot', async t => {
  const { ui, calls, state } = await fixture(t);
  ui.text.value = 'A submitted';
  const saving = ui.save(false);
  ui.text.value = 'A original';
  assert.equal(ui.dirty.value, false);
  state.prompts = state.prompts.map(p => p.scope === 'runtime' ? { ...p, draft: 'A submitted', version: 8 } : p);
  await Vue.nextTick();
  assert.equal(ui.text.value, 'A original');
  await settle(calls[0], { version: 8 });
  assert.equal(await saving, false);
  assert.equal(ui.text.value, 'A original');
  assert.equal(ui.baseline.value, 'A submitted');
  assert.equal(ui.dirty.value, true);
});

test('save-before-switch preserves additional typing and suppresses repeated save shortcuts', async t => {
  const { ui, calls } = await fixture(t);
  ui.text.value = 'A submitted';
  ui.select('tool:send_message');
  assert.equal(ui.discardOpen.value, true);
  const saving = ui.saveAndSelectPending();
  let prevented = false;
  ui.key({ metaKey: true, key: 's', preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(calls.length, 1);
  ui.text.value = 'A newer local edit';
  await settle(calls[0], { version: 8 });
  await saving;
  assert.equal(ui.selected.value, 'runtime:system');
  assert.equal(ui.discardOpen.value, true);
  assert.equal(ui.text.value, 'A newer local edit');
  assert.equal(ui.dirty.value, true);
});

test('save-before-switch still navigates when the saved editor was not changed', async t => {
  const { ui, calls } = await fixture(t);
  ui.text.value = 'A submitted';
  ui.select('tool:send_message');
  const saving = ui.saveAndSelectPending();
  await settle(calls[0], { version: 8 });
  await saving;
  assert.equal(ui.selected.value, 'tool:send_message');
  assert.equal(ui.text.value, 'B original');
  assert.equal(ui.discardOpen.value, false);
  assert.equal(ui.busy.value, false);
});

test('metadata and model routes are frozen with each save and newer route edits remain dirty', async t => {
  const { ui, calls } = await fixture(t);
  ui.entryLabel.value = '主对话配置';
  ui.metadata.value = { provider: 'provider-a', model: 'model-a', enabled: false };
  const saving = ui.save();
  ui.metadata.value.model = 'model-newer';
  await settle(calls[0], { version: 8 });
  assert.equal(calls[0].body.label, '主对话配置');
  assert.deepEqual(calls[0].body.metadata, { provider: 'provider-a', model: 'model-a', enabled: false });
  assert.deepEqual(calls[1].body.metadata, calls[0].body.metadata);
  await settle(calls[1], { version: 9, revision: 4 });
  assert.equal(await saving, false);
  assert.equal(ui.metadata.value.model, 'model-newer');
  assert.equal(ui.dirty.value, true);
});

test('Checkpoint stores current unpublished content and metadata without publishing it', async t => {
  const { ui, calls } = await fixture(t);
  ui.text.value = '未发布的检查点';
  ui.metadata.value = { provider: 'service', model: 'worker-model' };
  const opening = ui.openCheckpoint();
  assert.equal(calls[0].url, '/prompts/checkpoints?scope=runtime&name=system');
  await settle(calls[0], [{ id: 'cp1', label: '#1' }]);
  await opening;
  assert.equal(ui.checkpointName.value, '#2');
  const saving = ui.saveCheckpoint();
  assert.equal(calls[1].url, '/prompts/checkpoints');
  assert.deepEqual(calls[1].body, { scope: 'runtime', name: 'system', label: '#2', entryLabel: 'system', content: '未发布的检查点', metadata: { provider: 'service', model: 'worker-model' } });
  await settle(calls[1], { id: 'cp2' });
  await saving;
  assert.equal(ui.baseline.value, 'A original');
  assert.equal(ui.dirty.value, true);
  assert.equal(calls.some(call => call.url === '/prompts/publish'), false);
});


test('publication uses the saved draft version and preserves local text on an intervening writer conflict',async t=>{
  const {ui,calls,events}=await fixture(t);
  ui.text.value='A submitted';const saving=ui.save();
  await settle(calls[0],{version:8});
  assert.equal(calls[1].body.expectedVersion,8);
  ui.text.value='A newer local edit';calls[1].reject(Object.assign(new Error('draft version conflict'),{code:'VERSION_CONFLICT'}));
  assert.equal(await saving,false);
  assert.equal(ui.text.value,'A newer local edit');assert.equal(ui.dirty.value,true);
  assert.equal(events.some(event=>event[0]==='error'),true);
  assert.equal(events.some(event=>event[0]==='notice'&&event[1]==='提示词已发布'),false);
});

test('historical fetch prompt records do not generate Client global or role tool choices',async t=>{
 const {ui,state}=await fixture(t);
 const send=state.prompts.find(item=>item.name==='send_message');
 for(const name of ['webfetch','web_fetch','suna_webfetch','suna_web_fetch','fetch_url']){
   for(const characterId of [undefined,'aiko'])state.prompts.push({...send,key:[characterId,'tool',name].join(':'),name,characterId});
 }
 ui.changeScope('tool');
 assert.deepEqual(Array.from(ui.entries.value,item=>item.name),['send_message']);
});
