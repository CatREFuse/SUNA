import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {componentFixture} from './vue-setup-fixture.mjs';
const state=()=>({characters:[{id:'a'}],conversations:[],settings:{theme:'dark',version:1,accentColor:'#6366f1',accentTextMode:'auto',appearance:{transparency:50,blur:'system'}}});
async function fixture(t,options={}){const events=[];const f=await componentFixture(t,'views/SettingsView.vue',{state:state(),runtime:{mode:'bundled'},active:true,externalNavigation:true,onTabChange:tab=>events.push(['tabChange',tab]),onRoleTarget:target=>events.push(['roleTarget',target])},options);return {...f,events};}

test('external category targets report their active page while retaining the appearance draft',async t=>{
 const {ui,props,events}=await fixture(t);ui.appearanceForm.value.accentTextMode='light';ui.appearanceForm.value.transparency=74;
 for(const [i,tab] of ['model','model-scheduling','search','runtime','hooks','behavior','background','group','developer','appearance'].entries()){
  props.target={requestId:i+1,value:{tab}};await nextTick();assert.equal(ui.settingsTab.value,tab);assert.deepEqual(events.at(-1),['tabChange',tab]);assert.equal(ui.settingsNavId.value,`management-settings-${tab}-nav`);assert.equal(ui.appearanceForm.value.accentTextMode,'light');assert.equal(ui.appearanceForm.value.transparency,74);assert.equal(ui.appearanceDirty.value,true);
 }
});
test('global prompt destinations keep scope, name and request progression in external navigation',async t=>{
 const {ui,props,events}=await fixture(t);
 props.target={requestId:1,value:{tab:'prompts',scope:'worker',name:'memory'}};await nextTick();assert.equal(ui.settingsTab.value,'prompts');assert.equal(ui.promptTarget.value.scope,'worker');assert.equal(ui.promptTarget.value.name,'memory');const request=ui.promptTarget.value.requestId;
 props.target={requestId:2,value:{tab:'prompts',scope:'tool',name:'search'}};await nextTick();assert.equal(ui.promptTarget.value.scope,'tool');assert.equal(ui.promptTarget.value.name,'search');assert.ok(ui.promptTarget.value.requestId>request);assert.deepEqual(events.at(-1),['tabChange','prompts']);
});
test('role permission redirects retain trusted identifiers without selecting global settings',async t=>{
 const {ui,props,events}=await fixture(t);ui.selectSettingsTab('model');
 props.target={requestId:1,value:{tab:'permissions',characterId:'a',permissionTool:'camera',permissionAccountId:'qq-a',permissionConversationId:'channel-a'}};await nextTick();
 const target=events.find(([name])=>name==='roleTarget')?.[1];assert.deepEqual(JSON.parse(JSON.stringify(target)),{characterId:'a',tab:'permissions',tool:'camera',accountId:'qq-a',conversationId:'channel-a'});assert.equal(ui.settingsTab.value,'model');
});
test('standalone settings retain their local navigation label target',async t=>{
 const {ui,props}=await fixture(t);props.externalNavigation=false;ui.selectSettingsTab('search');await nextTick();assert.equal(ui.settingsNavId.value,'settings-search-nav');
});

test('ordinary external categories preserve scoped prompt selection and do not create a new prompt request',async t=>{
 const {ui,props}=await fixture(t);props.target={requestId:1,value:{tab:'prompts',scope:'tool',name:'search'}};await nextTick();const target=ui.promptTarget.value;assert.equal(target.scope,'tool');
 props.navigationTab='model';await nextTick();assert.equal(ui.settingsTab.value,'model');props.navigationTab='prompts';await nextTick();assert.equal(ui.settingsTab.value,'prompts');assert.equal(ui.promptTarget.value,target);assert.equal(ui.promptTarget.value.requestId,target.requestId);
 props.active=false;await nextTick();props.active=true;await nextTick();assert.equal(ui.promptTarget.value,target);
 props.target={requestId:2,value:{tab:'prompts',scope:'worker',name:'memory'}};await nextTick();assert.equal(ui.promptTarget.value.scope,'worker');assert.equal(ui.promptTarget.value.name,'memory');assert.ok(ui.promptTarget.value.requestId>target.requestId);
});
test('initial explicit deep link wins over the previous ordinary category and reports only its real destination',async t=>{
 const events=[];const f=await componentFixture(t,'views/SettingsView.vue',{state:state(),runtime:{mode:'bundled'},active:true,externalNavigation:true,navigationTab:'model',target:{requestId:1,value:{tab:'prompts',scope:'worker',name:'memory'}},onTabChange:tab=>events.push(tab)});
 assert.equal(f.ui.settingsTab.value,'prompts');assert.equal(f.ui.promptTarget.value.scope,'worker');assert.equal(events.at(-1),'prompts');
});

test('returning to system prompts keeps a real dirty tool editor and never opens a discard dialog',async t=>{
 const Vue=await import('vue');const outer=await fixture(t);
 const prompts=[{id:'runtime:system',key:'runtime:system',scope:'runtime',name:'system',content:'runtime',revision:1,version:1},{id:'tool:search',key:'tool:search',scope:'tool',name:'search',content:'tool original',revision:1,version:1},{id:'worker:memory',key:'worker:memory',scope:'worker',name:'memory',content:'worker original',revision:1,version:1}];
 outer.props.state={...state(),prompts};outer.props.target={requestId:1,value:{tab:'prompts',scope:'tool',name:'search'}};await nextTick();
 const editor=await componentFixture(t,'views/PromptsView.vue',{state:outer.props.state,active:true,globalOnly:true,promptTarget:outer.ui.promptTarget.value});
 const stopTarget=Vue.watch(()=>outer.ui.promptTarget.value,target=>{editor.props.promptTarget=target},{flush:'sync'}),stopActive=Vue.watch(()=>outer.ui.settingsTab.value,tab=>{editor.props.active=tab==='prompts'},{flush:'sync'});t.after(()=>{stopTarget();stopActive();});
 assert.equal(editor.ui.selected.value,'tool:search');editor.ui.text.value='keep unsaved tool instructions';assert.equal(editor.ui.dirty.value,true);
 outer.props.navigationTab='model';await nextTick();outer.props.navigationTab='prompts';await nextTick();
 assert.equal(editor.ui.selected.value,'tool:search');assert.equal(editor.ui.text.value,'keep unsaved tool instructions');assert.equal(editor.ui.discardOpen.value,false);assert.equal(editor.ui.pendingSelection.value,'');
 outer.props.target={requestId:2,value:{tab:'prompts',scope:'worker',name:'memory'}};await nextTick();assert.equal(editor.ui.discardOpen.value,true,'an explicit different prompt destination still protects a dirty editor');assert.equal(editor.ui.pendingSelection.value,'worker:memory');assert.equal(editor.ui.text.value,'keep unsaved tool instructions');
});

test('actual outer navigation routes all settings categories without manufacturing a new SettingsTarget',async()=>{
 const fs=await import('node:fs/promises'),ts=await import('typescript'),vm=await import('node:vm'),Vue=await import('vue');
 const {parse}=await import('@vue/compiler-sfc'),{normalizeManagementTarget}=await import('../src/ui/management-navigation.mjs'),{settingsPages}=await import('../src/ui/settings-navigation.ts');
 const source=parse(await fs.readFile(new URL('../src/ui/ManagementApp.vue',import.meta.url),'utf8')).descriptor.scriptSetup.content;
 const ast=ts.createSourceFile('ManagementApp.ts',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
 const names=['dispatchTarget','receiveTarget','receiveSettings','navigateSettings'];const code=ast.statements.filter(node=>ts.isFunctionDeclaration(node)&&names.includes(node.name?.text)).map(node=>node.getText(ast)).join('\n');
 const originalTarget={requestId:5,value:{tab:'prompts',scope:'tool',name:'search'}};
 const context=vm.createContext({normalizeManagementTarget,nextTick:Vue.nextTick,ready:Vue.ref(true),closed:false,characterEditor:Vue.ref(),pendingTarget:null,dispatchSequence:0,lastRequest:0,section:Vue.ref('plugins'),diagnosticsOpen:Vue.ref(true),settingsPage:Vue.ref('prompts'),settingsTarget:Vue.ref(originalTarget),settingsSequence:5,channelTarget:Vue.ref(),state:Vue.ref({characters:[]}),refresh:()=>Promise.resolve()});
 vm.runInContext(ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText,context);
 const retained=context.settingsTarget.value;
 for(const page of settingsPages){context.navigateSettings(page.id);await nextTick();assert.equal(context.section.value,'settings');assert.equal(context.settingsPage.value,page.id);assert.equal(context.settingsTarget.value,retained);assert.equal(context.settingsSequence,5);assert.equal(context.diagnosticsOpen.value,false);}
 context.receiveSettings({tab:'prompts',scope:'worker',name:'memory'});await nextTick();assert.equal(context.settingsSequence,6);assert.equal(context.settingsTarget.value.value.scope,'worker');assert.equal(context.settingsTarget.value.value.name,'memory');
});
