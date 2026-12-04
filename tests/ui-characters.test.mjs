import test from 'node:test';
import assert from 'node:assert/strict';
import { nextTick } from 'vue';
import { componentFixture, settle } from './vue-setup-fixture.mjs';

function character(id, overrides = {}) {
  return { id, name: id === 'aiko' ? '助手' : '阿晴', role: id === 'aiko' ? 'administrator' : 'character', persona: '已有背景', version: 2,
    provider: 'saved-provider', model: 'saved-model', pet: { type: 'frames', name: '已有形象', url: '/assets-local/avatar.png', columns: 2, rows: 3, fps: 12 }, ...overrides };
}
function state() { return { characters: [character('aiko'), character('qing')] }; }

test('an empty address book can create its first role without a false dirty warning', async t => {
  const { ui, calls } = await componentFixture(t, 'views/CharactersView.vue', { state: { characters: [] } });
  assert.equal(ui.dirty.value, false);
  ui.selectPerson('__new__');
  assert.equal(ui.newOpen.value, true);
  assert.equal(ui.discardOpen.value, false);
  assert.equal(calls.length, 0);
});

test('the initial async snapshot selects a real role when the App first mounts with no characters', async t => {
  const { ui, props, calls } = await componentFixture(t, 'views/CharactersView.vue', { state: { characters: [] } });
  props.state = state();
  await nextTick();
  assert.equal(ui.selectedPerson.value.id, 'aiko');
  assert.equal(ui.name.value, '助手');
  assert.equal(ui.dirty.value, false);

  assert.equal(calls.length, 0);
});

test('contacts open with editable drafts; selecting and searching never write data or emit chat', async t => {
  const { ui, calls, events } = await componentFixture(t, 'views/CharactersView.vue', { state: state() });

  assert.equal(ui.selectedPerson.value.id, 'aiko');
  assert.equal(ui.dirty.value, false);
  ui.query.value = '阿晴';
  assert.deepEqual(Array.from(ui.filteredPeople.value, person => person.id), ['qing']);
  ui.selectPerson('qing');
  await nextTick();
  assert.equal(ui.selectedPerson.value.id, 'qing');
  assert.equal(ui.mobileDetail.value, true);

  assert.equal(ui.dirty.value, false);
  assert.equal(calls.length, 0);
  assert.equal(events.length, 0);
  ui.startChat();
  assert.deepEqual(events, [['chat', 'qing']]);
});

test('editable fields keep legacy backgrounds and empty values, with safe structured emotion descriptions', async t => {
  const person = character('qing', { persona: '历史背景', state: { emotion: { desc: '平静', pad: { p: 0.1, a: 0.2, d: 0.3 } }, environment: '' } });
  const { ui, props } = await componentFixture(t, 'views/CharactersView.vue', { state: { characters: [person] } });
  assert.equal(ui.selected.value, 'qing');
  assert.equal(ui.personality.value.immutable.backgrounds, '历史背景');
  assert.deepEqual(JSON.parse(JSON.stringify(ui.stateFields.value)), [{ label: '情绪', value: '平静' }]);
  props.state.characters = [{ ...person, personality: { immutable: { backgrounds: '', temper: '沉静' }, mutable: { trait: '', habit: ' ', dialogue: '仅编辑中显示' } } }];
  await nextTick();
  assert.equal(ui.personality.value.immutable.backgrounds, '');
  assert.equal(ui.personality.value.immutable.temper, '沉静');
  assert.equal(ui.personality.value.mutable.dialogue, '仅编辑中显示');
});

test('direct drafts keep all existing settings; discard restores the same saved character', async t => {
  const { ui, calls } = await componentFixture(t, 'views/CharactersView.vue', { state: state() });

  assert.equal(ui.provider.value, 'saved-provider');
  assert.equal(ui.model.value, 'saved-model');
  assert.equal(ui.pet.value.fps, 12);
  ui.name.value = '未保存名字';
  ui.personality.value.mutable.habit = '未保存习惯';
  ui.viewPerson();
  assert.equal(ui.discardOpen.value, true);

  ui.discardAndContinue();

  assert.equal(ui.name.value, '助手');
  assert.equal(ui.personality.value.mutable.habit, '');
  assert.equal(ui.dirty.value, false);
  assert.equal(ui.name.value, '助手');
  assert.equal(calls.length, 0);
});

test('dirty selection and chat wait for a decision; dismissing leaves the draft intact', async t => {
  const { ui, events } = await componentFixture(t, 'views/CharactersView.vue', { state: state() });
  ui.name.value = '未保存名字';
  ui.selectPerson('qing');
  assert.equal(ui.selected.value, 'aiko');
  ui.discardOpen.value = false;
  assert.equal(ui.name.value, '未保存名字');
  ui.startChat();
  assert.equal(events.length, 0);
  ui.discardAndContinue();
  assert.deepEqual(events, [['chat', 'aiko']]);
  assert.equal(ui.name.value, '助手');
  assert.equal(ui.dirty.value, false);
});

test('save and continue waits for persistence, then opens the intended editable role', async t => {
  const { ui, calls } = await componentFixture(t, 'views/CharactersView.vue', { state: state() });
  ui.name.value = '已更新助手';
  ui.selectPerson('qing');
  const saving = ui.saveAndContinue();
  assert.equal(ui.selected.value, 'aiko');
  assert.equal(calls[0].body.name, '已更新助手');
  assert.equal(calls[0].body.expectedVersion, 2);
  await settle(calls[0], { version: 3 });
  await saving;
  await nextTick();
  assert.equal(ui.selected.value, 'qing');

  assert.equal(ui.discardOpen.value, false);
  assert.equal(ui.dirty.value, false);
});

test('failed or concurrent saves preserve the draft and pending destination', async t => {
  const { ui, calls, events } = await componentFixture(t, 'views/CharactersView.vue', { state: state() });
  ui.name.value = '版本冲突后保留';
  ui.viewPerson();
  const failed = ui.saveAndContinue();
  calls[0].reject(Object.assign(new Error('版本已变化'), { code: 'VERSION_CONFLICT' }));
  await failed;
  assert.equal(ui.name.value, '版本冲突后保留');

  assert.equal(ui.discardOpen.value, true);
  assert.equal(ui.dirty.value, true);
  assert.equal(events.filter(event => event[0] === 'error').length, 1);
  const retry = ui.saveAndContinue();
  ui.name.value = '请求期间继续编辑';
  await settle(calls[1], { version: 3 });
  await retry;
  assert.equal(ui.name.value, '请求期间继续编辑');

  assert.equal(ui.discardOpen.value, true);
  assert.equal(ui.dirty.value, true);
});

test('inline editing keeps one draft across categories and cancel restores every edited field', async t => {
  const { ui, calls } = await componentFixture(t, 'views/CharactersView.vue', { state: state() });
  ui.detailTab.value = 'reply';
  assert.equal(ui.detailTab.value, 'reply');
  ui.provider.value = 'draft-provider';
  ui.detailTab.value = 'identity';
  ui.updatePersonalityDraft(ui.personalityInputs.find(field => field.id === 'backgrounds'), '原位编辑背景');
  ui.updatePersonalityDraft(ui.personalityInputs.find(field => field.id === 'dialogue'), '原位编辑对话样例');
  ui.detailTab.value = 'background';
  ui.dreamCron.value = '0 2 * * *';
  ui.detailTab.value = 'appearance';
  ui.pet.value.fps = 20;
  await nextTick();

  assert.equal(ui.provider.value, 'draft-provider');
  assert.equal(ui.personality.value.immutable.backgrounds, '原位编辑背景');
  assert.equal(ui.personality.value.mutable.dialogue, '原位编辑对话样例');
  assert.equal(ui.dirty.value, true);
  ui.viewPerson();
  assert.equal(ui.discardOpen.value, true);
  ui.discardAndContinue();

  assert.equal(ui.provider.value, 'saved-provider');
  assert.equal(ui.personality.value.immutable.backgrounds, '已有背景');
  assert.equal(ui.personality.value.mutable.dialogue, '');
  assert.equal(ui.pet.value.fps, 12);
  assert.equal(ui.dirty.value, false);
  assert.equal(calls.length, 0);
});

test('direct save persists the shared draft and blocks competing actions', async t => {
  const { ui, calls, events } = await componentFixture(t, 'views/CharactersView.vue', { state: state() });
  ui.name.value = '原位保存角色';
  ui.provider.value = 'inline-provider';
  ui.personality.value.mutable.habit = '原位保存习惯';
  const pending = ui.saveInline();
  assert.equal(ui.busy.value, true);
  ui.selectPerson('qing');
  ui.viewPerson();
  ui.startChat();
  assert.equal(await ui.saveInline(), false);
  assert.equal(ui.selected.value, 'aiko');

  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.expectedVersion, 2);
  assert.equal(calls[0].body.provider, 'inline-provider');
  assert.equal(calls[0].body.personality.mutable.habit, '原位保存习惯');
  assert.equal(events.some(event => event[0] === 'chat'), false);
  await settle(calls[0], { version: 3 });
  assert.equal(await pending, true);

  assert.equal(ui.version.value, 3);
  assert.equal(ui.dirty.value, false);
});

test('inline save failures and version conflicts keep the current category and all draft values', async t => {
  const { ui, calls, events } = await componentFixture(t, 'views/CharactersView.vue', { state: state() });
  ui.detailTab.value = 'background';
  ui.dreamCron.value = '0 2 * * *';
  ui.name.value = '待保存名字';
  const failed = ui.saveInline();
  calls[0].reject(new Error('保存失败'));
  assert.equal(await failed, false);

  assert.equal(ui.detailTab.value, 'background');
  assert.equal(ui.name.value, '待保存名字');
  assert.equal(ui.dreamCron.value, '0 2 * * *');
  const conflict = ui.saveInline();
  calls[1].reject(Object.assign(new Error('版本已变化'), { code: 'VERSION_CONFLICT' }));
  assert.equal(await conflict, false);
  assert.equal(ui.version.value, 2);

  assert.equal(ui.dirty.value, true);
  assert.equal(events.filter(event => event[0] === 'error').length, 2);
});

test('an edit made while persistence is pending keeps the newer draft editable', async t => {
  const { ui, calls } = await componentFixture(t, 'views/CharactersView.vue', { state: state() });
  ui.name.value = '请求内名字';
  const pending = ui.saveInline();
  ui.personality.value.mutable.dialogue = '请求后的新草稿';
  await settle(calls[0], { version: 3 });
  assert.equal(await pending, false);

  assert.equal(ui.personality.value.mutable.dialogue, '请求后的新草稿');
  assert.equal(ui.dirty.value, true);
});

test('inline submission without changes is a no-op, and invalid frame values cannot bypass direct save', async t => {
  const { ui, calls, events } = await componentFixture(t, 'views/CharactersView.vue', { state: state() });
  assert.equal(await ui.saveInline(), false);
  assert.equal(calls.length, 0);
  ui.pet.value.columns = 0;
  assert.equal(await ui.saveInline(), false);

  assert.equal(ui.dirty.value, true);
  assert.equal(calls.length, 0);
  assert.match(events.find(event => event[0] === 'error')[1].message, /列数/);
  ui.selectPerson('qing');
  await ui.saveAndContinue();
  assert.equal(ui.selected.value, 'aiko');
  assert.equal(ui.discardOpen.value, true);
  assert.equal(calls.length, 0);
});

test('invalid role names cannot bypass shared validation through save-and-continue', async t => {
  for (const invalidName of ['', '   ', '角'.repeat(41)]) {
    const { ui, calls, events } = await componentFixture(t, 'views/CharactersView.vue', { state: state() });
      ui.name.value = invalidName;
    ui.personality.value.mutable.habit = '应保留的人格草稿';
    ui.selectPerson('qing');
    const destination = ui.pendingAction.value;
    await ui.saveAndContinue();
    assert.equal(calls.length, 0);
    assert.equal(ui.selected.value, 'aiko');

    assert.equal(ui.discardOpen.value, true);
    assert.equal(ui.pendingAction.value, destination);
    assert.equal(ui.name.value, invalidName);
    assert.equal(ui.personality.value.mutable.habit, '应保留的人格草稿');
    assert.equal(ui.dirty.value, true);
    assert.equal(ui.busy.value, false);
    assert.match(events.find(event => event[0] === 'error')[1].message, invalidName.length > 40 ? /40/ : /不能为空/);
    assert.equal(await ui.saveInline(), false);
    assert.equal(calls.length, 0);
  }
});

test('direct edits survive asynchronous snapshots and discarding restores the latest saved role', async t => {
  const { ui, props, calls } = await componentFixture(t, 'views/CharactersView.vue', { state: state() });
  ui.name.value = '正在直接输入';
  ui.personality.value.mutable.dialogue = '跨刷新保留的草稿';
  props.state.characters = [character('aiko', { name: '外部更新名字', version: 3 }), character('qing')];
  await nextTick();
  assert.equal(ui.name.value, '正在直接输入');
  assert.equal(ui.personality.value.mutable.dialogue, '跨刷新保留的草稿');
  assert.equal(ui.version.value, 2);
  ui.viewPerson();
  ui.discardAndContinue();
  assert.equal(ui.name.value, '外部更新名字');
  assert.equal(ui.version.value, 3);
  assert.equal(ui.dirty.value, false);
  assert.equal(ui.personality.value.mutable.dialogue, '');
  assert.equal(calls.length, 0);
});

test('saving direct fields clears dirty state and the next edit needs no mode transition', async t => {
  const { ui, calls } = await componentFixture(t, 'views/CharactersView.vue', { state: state() });
  ui.personality.value.mutable.habit = '第一次输入';
  const first = ui.saveInline();
  await settle(calls[0], { version: 3 });
  assert.equal(await first, true);
  assert.equal(ui.dirty.value, false);
  ui.personality.value.mutable.habit = '第二次直接输入';
  assert.equal(ui.dirty.value, true);
  const second = ui.saveInline();
  assert.equal(calls[1].body.expectedVersion, 3);
  assert.equal(calls[1].body.personality.mutable.habit, '第二次直接输入');
  await settle(calls[1], { version: 4 });
  assert.equal(await second, true);
  assert.equal(ui.dirty.value, false);
});

test('showing a pet never silently saves direct drafts and uses the existing leave guard', async t => {
  const { ui, calls, events } = await componentFixture(t, 'views/CharactersView.vue', { state: state() });
  ui.showPet();
  await nextTick();
  assert.equal(calls.length, 0);
  ui.name.value = '未保存的角色名字';
  ui.showPet();
  assert.equal(ui.discardOpen.value, true);
  assert.equal(ui.pendingAction.value.type, 'pet');
  assert.equal(ui.name.value, '未保存的角色名字');
  assert.equal(calls.length, 0);
  assert.equal(events.filter(event => event[0] === 'notice').length, 1);
});

test('renaming preserves disabled background work and unknown compatible fields', async t => {
  const background = { enabled: false, diaryEnabled: false, dreamCron: '0 2 * * *', future: { limit: 4 } };
  const expectedBackground = structuredClone(background);
  const { ui, props, calls } = await componentFixture(t, 'views/CharactersView.vue', { state: { characters: [character('aiko', { background })] } });
  assert.equal(ui.dirty.value, false);
  ui.name.value = '仅修改名字';
  props.state.characters[0].background.future.limit = 9;
  const pending = ui.saveInline();
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].body.background)), expectedBackground);
  await settle(calls[0], { version: 3 });
  assert.equal(await pending, true);
  assert.equal(ui.dirty.value, false);
});

test('a dirty background baseline survives snapshots and conflicts; discard loads the latest complete background', async t => {
  const initial = { enabled: false, diaryEnabled: false, dreamCron: '0 2 * * *', future: { limit: 4 } };
  const latest = { enabled: true, diaryEnabled: true, dreamCron: '0 4 * * *', future: { limit: 8 }, newField: 'keep' };
  const { ui, props, calls } = await componentFixture(t, 'views/CharactersView.vue', { state: { characters: [character('aiko', { background: initial })] } });
  ui.name.value = '未保存的名字';
  ui.dreamCron.value = '0 3 * * *';
  props.state.characters = [character('aiko', { name: '外部保存名字', version: 3, background: latest })];
  await nextTick();
  assert.equal(ui.version.value, 2);
  assert.equal(ui.dreamCron.value, '0 3 * * *');
  const pending = ui.saveInline();
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].body.background)), { ...initial, dreamCron: '0 3 * * *' });
  calls[0].reject(Object.assign(new Error('版本冲突'), { code: 'VERSION_CONFLICT' }));
  assert.equal(await pending, false);
  assert.equal(ui.formValue().background.enabled, false);
  assert.equal(ui.name.value, '未保存的名字');
  ui.viewPerson();
  ui.discardAndContinue();
  assert.equal(ui.name.value, '外部保存名字');
  assert.equal(ui.version.value, 3);
  assert.equal(ui.dirty.value, false);
  assert.deepEqual(JSON.parse(JSON.stringify(ui.formValue().background)), latest);
  ui.name.value = '基于最新配置改名';
  const next = ui.saveInline();
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1].body.background)), latest);
  await settle(calls[1], { version: 4 });
  assert.equal(await next, true);
});

test('personality tabs move from the focused tab without activating or changing drafts', async t => {
  const { ui, calls } = await componentFixture(t, 'views/CharactersView.vue', { state: state() });
  const focused = [], scrolled = [];
  let activeIndex = 0;
  const parent = { querySelectorAll: () => buttons };
  const buttons = ui.personalityInputs.map((field, index) => ({ parentElement: parent, focus() { activeIndex = index; focused.push(index); }, scrollIntoView: () => scrolled.push(index) }));
  ui.name.value = '保留未保存的名字';
  const draft = JSON.stringify(ui.formValue());
  const key = (value, isComposing = false) => {
    let prevented = false;
    ui.onPersonalityTabKey({ key: value, isComposing, preventDefault() { prevented = true; }, currentTarget: buttons[activeIndex] });
    return prevented;
  };
  assert.equal(ui.personalitySlot.value, 'backgrounds');
  assert.equal(key('ArrowRight'), true);
  assert.equal(activeIndex, 1);
  assert.equal(ui.personalitySlot.value, 'backgrounds');
  key('ArrowRight');
  assert.equal(activeIndex, 2);
  assert.equal(ui.personalitySlot.value, 'backgrounds');
  key('End');
  assert.equal(activeIndex, 4);
  key('Home');
  assert.equal(activeIndex, 0);
  assert.equal(key('ArrowRight', true), false);
  assert.equal(activeIndex, 0);
  assert.equal(ui.personalitySlot.value, 'backgrounds');
  assert.equal(key('ArrowDown'), false);
  assert.deepEqual(focused, [1, 2, 4, 0]);
  assert.deepEqual(scrolled, focused);
  assert.equal(JSON.stringify(ui.formValue()), draft);
  assert.equal(ui.dirty.value, true);
  assert.equal(calls.length, 0);
});

test('slot changes retain every personality draft and reset only after an approved role switch', async t => {
  const { ui, calls } = await componentFixture(t, 'views/CharactersView.vue', { state: state() });
  ui.name.value = '背景故事中的名字';
  for (const field of ui.personalityInputs) {
    ui.personalitySlot.value = field.id;
    ui.updatePersonalityDraft(field, `修改${field.label}`);
  }
  ui.detailTab.value = 'reply';
  ui.detailTab.value = 'identity';
  assert.equal(ui.personalitySlot.value, 'dialogue');
  for (const field of ui.personalityInputs) assert.equal(ui.personalityDraft(field), `修改${field.label}`);
  const saving = ui.saveInline();
  assert.equal(calls[0].body.name, '背景故事中的名字');
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].body.personality)), {
    immutable: { backgrounds: '修改背景故事', temper: '修改气质' },
    mutable: { trait: '修改特质', habit: '修改习惯', dialogue: '修改对话样例' }
  });
  await settle(calls[0], { version: 3 });
  assert.equal(await saving, true);
  assert.equal(ui.personalitySlot.value, 'dialogue');
  ui.personality.value.mutable.dialogue = '新草稿';
  ui.selectPerson('qing');
  await nextTick();
  assert.equal(ui.personalitySlot.value, 'dialogue');
  assert.equal(ui.selected.value, 'aiko');
  ui.discardAndContinue();
  await nextTick();
  assert.equal(ui.selected.value, 'qing');
  assert.equal(ui.personalitySlot.value, 'backgrounds');
  assert.equal(ui.dirty.value, false);
});

test('Client role tools omit fetch aliases from an old capability snapshot',async t=>{
 const names=['suna_webserach','webfetch','web_fetch','suna_webfetch','suna_web_fetch','fetch_url'];
 const {ui}=await componentFixture(t,'views/CharactersView.vue',{active:true,state:{...state(),capabilities:{tools:names}}});
 assert.deepEqual(Array.from(ui.roleTools.value),['suna_webserach']);
});

test('switch from GLB and edit sprite layout in one versioned save without mutating the snapshot',async t=>{
  const model={type:'glb',url:'/assets-local/test/model.glb'},frames={type:'frames',url:'/assets-local/test/image.png',columns:4,rows:4,fps:6};
  const person=character('qing',{pet:model,outfits:[frames,model]});
  const {ui,calls,events}=await componentFixture(t,'views/CharactersView.vue',{state:{characters:[person]}});
  ui.selectOutfit(frames.url);ui.pet.value.columns=2;ui.pet.value.rows=2;ui.pet.value.fps=12;
  assert.equal(person.outfits[0].fps,6);
  const task=ui.save();await nextTick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].body.outfit)),{url:frames.url,frame:{columns:2,rows:2,fps:12}});
  assert.equal(calls[0].body.expectedVersion,2);
  calls[0].reject(Error('VERSION_CONFLICT'));assert.equal(await task,false);assert.equal(ui.dirty.value,true);
  const dropped=ui.save();await nextTick();calls[1].resolve({...person,version:3,pet:frames});
  assert.equal(await dropped,false);assert.equal(ui.dirty.value,true);
  const retry=ui.save();await nextTick();const edited={...frames,columns:2,rows:2,fps:12};
  calls[2].resolve({...person,version:3,pet:edited,outfits:[edited,model]});assert.equal(await retry,true);
  assert.ok(events.some(e=>e[0]==='notice'));
});
