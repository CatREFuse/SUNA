import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';
import {managementTargetFromSearch} from '../src/ui/management-navigation.mjs';
const state=()=>({characters:[{id:'a',name:'甲',version:1},{id:'b',name:'乙',version:1}],prompts:[],conversations:[],settings:{}});
test('legacy role settings links only locate shared scope and cannot forward role identity',async t=>{
 const target=managementTargetFromSearch('?window=settings&tab=prompts&characterId=a&scope=tool&name=bash');
 assert.equal(target.section,'settings');
 assert.equal(target.settingsTarget.characterId,'a');
 const {ui,props}=await componentFixture(t,'views/SettingsView.vue',{active:true,state:state(),runtime:{},target:{requestId:1,value:target.settingsTarget}});
 assert.equal(ui.settingsTab.value,'prompts');
 assert.equal(ui.promptTarget.value.characterId,undefined);
 assert.equal(ui.promptTarget.value.scope,'tool');
 assert.equal(ui.promptTarget.value.name,'bash');
 ui.appearanceForm.value.transparency=71;
 props.target={requestId:2,value:{tab:'prompts',characterId:'b',scope:'worker'}};await nextTick();
 assert.equal(ui.promptTarget.value.characterId,undefined);
 assert.equal(ui.promptTarget.value.scope,'worker');
 assert.equal(ui.appearanceForm.value.transparency,71);
});
test('role prompt links remain in role details and reset scope when switching roles',async t=>{
 let nativeOpens=0;
 const {ui}=await componentFixture(t,'views/CharactersView.vue',{state:state()},{window:{sandbook:{openSettings(){nativeOpens++;}}}});
 await ui.openRoleSettings('prompts','worker');
 assert.equal(nativeOpens,0);
 assert.equal(ui.detailTab.value,'prompts');
 assert.equal(ui.rolePromptTarget.value.characterId,'a');
 assert.equal(ui.rolePromptTarget.value.scope,'worker');
 ui.selected.value='b';await nextTick();
 assert.equal(ui.rolePromptTarget.value.characterId,'b');
 assert.equal(ui.rolePromptTarget.value.scope,undefined);
 await ui.openRoleSettings('permissions',undefined,'bash');
 assert.equal(nativeOpens,0);
});
test('shared and character editors keep their own scope and retain the first mounted editor',async t=>{
 const settings=await readFile(new URL('../src/ui/views/SettingsView.vue',import.meta.url),'utf8');
 const roles=await readFile(new URL('../src/ui/views/CharactersView.vue',import.meta.url),'utf8');
 assert.match(settings,/<PromptsView v-if="promptsVisited"[^>]*v-show="settingsTab==='prompts'"[^>]*:global-only="true"/);
 assert.match(roles,/<PromptsView v-if="promptsVisited" ref="rolePromptEditor" v-show="detailTab==='prompts'"[^>]*:character-only="true"[^>]*:prompt-target="rolePromptTarget"/);

 const globalEditor=await componentFixture(t,'views/SettingsView.vue',{active:true,state:state(),runtime:{}});
 const roleEditor=await componentFixture(t,'views/CharactersView.vue',{active:true,state:state()});
 for(const [editor,tab,initial] of [[globalEditor,globalEditor.ui.settingsTab,'appearance'],[roleEditor,roleEditor.ui.detailTab,'identity']]){
  assert.equal(editor.ui.promptsVisited.value,false);
  tab.value='prompts';
  assert.equal(editor.ui.promptsVisited.value,true);
  tab.value=initial;
  editor.props.active=false;
  await nextTick();
  assert.equal(editor.ui.promptsVisited.value,true);
 }
});

test('role change waits for prompt draft confirmation and cancellation preserves selected role',async t=>{
 const {ui}=await componentFixture(t,'views/CharactersView.vue',{state:state()});
 let resolve;ui.rolePromptEditor.value={confirmLeave:()=>new Promise(done=>{resolve=done;})};
 ui.selectPerson('b');assert.equal(ui.selected.value,'a');resolve(false);await new Promise(resolve=>setImmediate(resolve));await nextTick();assert.equal(ui.selected.value,'a');
 ui.selectPerson('b');assert.equal(ui.selected.value,'a');resolve(true);await new Promise(resolve=>setImmediate(resolve));await nextTick();assert.equal(ui.selected.value,'b');
});
test('leaving prompt category waits for confirmation and hidden role page disables the editor',async t=>{
 const {ui}=await componentFixture(t,'views/CharactersView.vue',{state:state(),active:false});
 ui.detailTab.value='prompts';let allow=false;
 ui.rolePromptEditor.value={confirmLeave:async()=>allow};
 await ui.selectDetailTab('identity');assert.equal(ui.detailTab.value,'prompts');
 allow=true;await ui.selectDetailTab('identity');assert.equal(ui.detailTab.value,'identity');
 const source=await readFile(new URL('../src/ui/views/CharactersView.vue',import.meta.url),'utf8');
 assert.match(source,/:active="active&&detailTab==='prompts'"/);
});

test('queued target reaches first settings mount and empty reopen retains tab and dirty draft',async t=>{
 let ipcSubscriptions=0;
 const {ui,props}=await componentFixture(t,'views/SettingsView.vue',{active:false,state:state(),runtime:{},target:{requestId:1,value:{tab:'prompts',scope:'worker',name:'dream'}}},{window:{sandbook:{onSettingsTarget(){ipcSubscriptions++;return ()=>{};}}}});
 assert.equal(ipcSubscriptions,0,'App alone owns the native subscription');
 assert.equal(ui.settingsTab.value,'prompts');assert.equal(ui.promptTarget.value.scope,'worker');assert.equal(ui.promptTarget.value.name,'dream');assert.equal(ui.promptTarget.value.characterId,undefined);
 ui.appearanceForm.value.transparency=71;const requestId=ui.promptTarget.value.requestId;
 props.active=true;props.target={requestId:2,value:{}};await nextTick();
 assert.equal(ui.settingsTab.value,'prompts');assert.equal(ui.appearanceForm.value.transparency,71);assert.equal(ui.promptTarget.value.requestId,requestId);
 props.target={requestId:3,value:{tab:'model'}};await nextTick();assert.equal(ui.settingsTab.value,'model');assert.equal(ui.appearanceForm.value.transparency,71);
 props.target={requestId:4,value:{tab:'prompts',scope:'tool',name:'bash'}};await nextTick();assert.equal(ui.promptTarget.value.scope,'tool');assert.equal(ui.promptTarget.value.name,'bash');assert.equal(ui.promptTarget.value.characterId,undefined);assert.equal(ui.appearanceForm.value.transparency,71);
});
