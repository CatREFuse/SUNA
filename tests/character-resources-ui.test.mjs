import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture,settle} from './vue-setup-fixture.mjs';
const flush=async()=>{await nextTick();await Promise.resolve();await nextTick();};
const listing=(items=[],extra={})=>({items,total:items.length,offset:0,limit:30,...extra});

test('resource browsing rejects late responses after switching characters and sources',async t=>{
  const {ui,props,calls}=await componentFixture(t,'components/CharacterResources.vue',{characterId:'one',kind:'memories',active:true});
  assert.equal(calls[0].url,'/characters/one/memories?offset=0&limit=30&source=working');
  props.characterId='two';await flush();
  await settle(calls[1],listing([{id:'two-memory',desc:'second character'}]));
  await settle(calls[0],listing([{id:'one-memory',desc:'first character'}]));
  assert.equal(ui.result.value.items[0].id,'two-memory');
  ui.source.value='long';ui.changeSource();
  assert.match(calls[2].url,/characters\/two\/memories.*source=long/);
  calls[2].reject(new Error('无法读取'));await flush();
  assert.equal(ui.result.value,undefined);assert.equal(ui.error.value,'无法读取');
});

test('knowledge details never display a previous character late body',async t=>{
  const {ui,props,calls}=await componentFixture(t,'components/CharacterResources.vue',{characterId:'one',kind:'knowledge',active:true});
  await settle(calls[0],listing([{id:'document-one',title:'private'}]));
  const reading=ui.openEntry(ui.result.value.items[0]);
  assert.equal(calls[1].url,'/characters/one/knowledge/document-one');
  props.characterId='two';await flush();await settle(calls[2],listing());
  await settle(calls[1],{id:'document-one',title:'private',content:'must remain hidden'});await reading;
  assert.equal(ui.detail.value,undefined);assert.equal(ui.selected.value,undefined);assert.equal(ui.detailBusy.value,false);
});

test('imports retain separate unsaved drafts per character and category',async t=>{
  const {ui,props}=await componentFixture(t,'components/CharacterResources.vue',{characterId:'one',kind:'knowledge',active:false});
  ui.draft.value.title='unsaved';ui.draft.value.content='private one';
  assert.equal(ui.dirty.value,true);
  props.characterId='two';await flush();assert.equal(ui.draft.value.content,'');
  ui.draft.value.title='second';ui.draft.value.content='private two';
  props.kind='emojis';await flush();assert.equal(ui.draft.value.title,'');
  props.characterId='one';props.kind='knowledge';await flush();assert.equal(ui.draft.value.content,'private one');
  ui.discard();assert.equal(ui.draft.value.content,'');assert.equal(ui.dirty.value,true);
});

test('saving an import stays bound to original role, and failure preserves its draft',async t=>{
  const {ui,props,calls,events}=await componentFixture(t,'components/CharacterResources.vue',{characterId:'one',kind:'knowledge',active:false});
  ui.draft.value.title='one';ui.draft.value.content='body one';
  const saving=ui.saveImport();assert.equal(calls[0].url,'/characters/one/knowledge');
  assert.deepEqual(calls[0].body,{title:'one',content:'body one'});
  props.characterId='two';await flush();ui.draft.value.title='two';ui.draft.value.content='body two';
  await settle(calls[0],{id:'saved-one'});assert.equal(await saving,true);
  assert.equal(ui.draft.value.content,'body two');assert.equal(calls.length,1);
  props.characterId='one';await flush();assert.equal(ui.draft.value.content,'');
  props.characterId='two';await flush();const failed=ui.saveImport();calls[1].reject(new Error('磁盘不可用'));assert.equal(await failed,false);
  assert.equal(ui.draft.value.content,'body two');assert.equal(ui.draft.value.error,'磁盘不可用');
  assert.equal(events.filter(([name])=>name==='notice').length,1);
});

test('search omits whitespace query and paginates dream tasks without generated bodies',async t=>{
  const {ui,calls}=await componentFixture(t,'components/CharacterResources.vue',{characterId:'one',kind:'dreams',active:true});
  await settle(calls[0],listing([],{taskTotal:35,tasks:[{id:'queued',status:'queued'}]}));
  assert.equal(ui.pageTotal.value,35);
  ui.search.value='   ';ui.runSearch();assert.equal(calls[1].url,'/characters/one/dreams?offset=0&limit=30');
  await settle(calls[1],listing());ui.search.value='saved dream';ui.runSearch();assert.match(calls[2].url,/query=saved\+dream/);
  await settle(calls[2],listing([]));assert.deepEqual(ui.result.value.items,[]);
});

test('switching role resources keeps unsaved edits isolated without fetching removed channel details',async t=>{
  const state={characters:[{id:'one',name:'One',persona:'first',version:1},{id:'two',name:'Two',persona:'second',version:1}],settings:{toneEnabled:true},conversations:[]};
  const {ui,calls}=await componentFixture(t,'views/CharactersView.vue',{state});
  ui.detailTab.value='memories';await flush();
  ui.selectPerson('two');await flush();
  assert.equal(calls.length,0);
  ui.editPerson('two');ui.name.value='Unsaved Two';ui.selectPerson('one');
  assert.equal(ui.selected.value,'two');assert.equal(ui.discardOpen.value,true);
  ui.discardAndContinue();assert.equal(ui.selected.value,'one');
});

test('opening a resource focuses and reveals its detail, closing restores the source entry',async t=>{
  const {ui}=await componentFixture(t,'components/CharacterResources.vue',{characterId:'one',kind:'memories',active:false});
  const actions=[];
  ui.detailElement.value={focus:()=>actions.push('detail-focus'),scrollIntoView:()=>actions.push('detail-scroll')};
  const trigger={isConnected:true,focus:()=>actions.push('entry-focus'),scrollIntoView:()=>actions.push('entry-scroll')};
  await ui.openEntry({id:'first-of-thirty',desc:'full body'},{currentTarget:trigger});await flush();
  assert.deepEqual(actions,['detail-focus','detail-scroll']);
  ui.closeDetail();assert.deepEqual(actions,['detail-focus','detail-scroll','entry-focus','entry-scroll']);
  assert.equal(ui.selected.value,undefined);
});

test('refresh retries failed images for the current role without clearing another role state',async t=>{
  const {ui,calls}=await componentFixture(t,'components/CharacterResources.vue',{characterId:'one',kind:'emojis',active:false});
  ui.failedImages.value={'one:temporary-failure':true,'two:other-failure':true};
  ui.refresh();assert.equal(ui.failedImages.value['one:temporary-failure'],undefined);assert.equal(ui.failedImages.value['two:other-failure'],true);
  await settle(calls[0],listing([{id:'temporary-failure',name:'restored'}]));
  assert.equal(ui.result.value.items[0].id,'temporary-failure');
});
