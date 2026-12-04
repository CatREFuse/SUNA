import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import {parse,compileTemplate} from '@vue/compiler-sfc';
import ts from 'typescript';
import * as Vue from 'vue';
import {renderToString} from '@vue/server-renderer';
import {componentFixture,settle} from './vue-setup-fixture.mjs';
const selection=(providerId='p1',modelId='m1',reasoningEffort='')=>({providerId,modelId,reasoningEffort});
const registry=(patch={})=>({version:1,providers:[{id:'p1',kind:'api-key',name:'Local API',api:'openai-completions',baseURL:'https://example.invalid/v1',hasApiKey:true,models:[{id:'m1',name:'First',reasoningEfforts:['low','high']},{id:'m2',name:'Second'}]},{id:'dsh',kind:'dsh',name:'DeepSeek Harness',available:true,models:[{id:'native',name:'Native'}],catalogModels:[{id:'native',name:'Native'}]}],assignments:{conversation:selection(),tone:selection(),worker:selection(),workerOverrides:{}},...patch});
const plain=value=>JSON.parse(JSON.stringify(value));
async function fixture(t){const f=await componentFixture(t,'components/ModelSettings.vue',{active:false,page:'providers'},{window:{crypto:{randomUUID:()=> 'fixture-new'}},globals:{URL}});const loading=f.ui.load();await settle(f.calls[0],registry());await loading;return f;}

test('provider settings retain failed secret drafts and redact errors; saved key never echoes',async t=>{
  const {ui,calls}=await fixture(t);ui.editor.value.apiKey='fixture-secret';ui.editor.value.name='Edited';
  const fail=ui.saveProvider();assert.equal(calls[1].url,'/model-providers/save');assert.equal(calls[1].body.expectedVersion,1);assert.equal(calls[1].body.apiKey,'fixture-secret');assert.equal('hasApiKey' in calls[1].body,false);
  calls[1].reject(new Error('Bad fixture-secret'));assert.equal(await fail,false);assert.equal(ui.editor.value.apiKey,'fixture-secret');assert.equal(ui.editor.value.name,'Edited');assert.equal(ui.error.value.includes('fixture-secret'),false);
  const save=ui.saveProvider();const next=registry({version:2});next.providers[0].name='Edited';await settle(calls[2],next);assert.equal(await save,true);assert.equal(ui.editor.value.apiKey,'');assert.equal(ui.editor.value.hasApiKey,true);assert.equal(ui.editorDirty.value,false);
});

test('catalog refresh and version conflict reload preserve provider and assignment drafts',async t=>{
  const {ui,calls}=await fixture(t);ui.selectProvider('dsh');ui.editor.value.name='My DSH';ui.changeEffort('tone','high');
  const refresh=ui.refreshCatalog();const next=registry({version:2});next.providers[1].catalogModels.push({id:'second',name:'Second'});await settle(calls[1],next);await refresh;
  assert.equal(ui.editor.value.name,'My DSH');assert.equal(ui.editor.value.catalogModels.length,2);assert.equal(ui.assignments.value.tone.reasoningEffort,'high');assert.equal(ui.state.value.version,2);
  const failed=ui.saveAssignments();calls[2].reject(new Error('配置版本已改变'));assert.equal(await failed,false);assert.equal(ui.assignmentDirty.value,true);
  const reload=ui.load();await settle(calls[3],registry({version:3}));await reload;assert.equal(ui.editor.value.name,'My DSH');assert.equal(ui.assignments.value.tone.reasoningEffort,'high');
  const save=ui.saveAssignments();assert.equal(calls[4].body.expectedVersion,3);const saved=registry({version:4});saved.assignments.tone.reasoningEffort='high';await settle(calls[4],saved);assert.equal(await save,true);assert.equal(ui.assignmentDirty.value,false);
});

test('worker overrides independently copy defaults and restore inheritance; model change clears old reasoning',async t=>{
  const {ui}=await fixture(t);ui.changeEffort('worker','high');ui.enableOverride('diary');assert.deepEqual(plain(ui.getSelection('diary')),selection('p1','m1','high'));
  ui.changeEffort('worker','low');assert.equal(ui.getSelection('diary').reasoningEffort,'high');ui.changeModel('diary','m2');assert.equal(ui.getSelection('diary').reasoningEffort,'');assert.deepEqual(plain(ui.effortOptions('diary')),[{value:'',label:'默认'}]);
  ui.setSelection('diary',null);assert.equal(ui.getSelection('diary'),null);assert.equal('diary' in ui.assignments.value.workerOverrides,false);
  assert.equal(ui.providerOptions('tone').find(p=>p.value==='dsh').disabled,false);assert.equal(ui.providerOptions('conversation').find(p=>p.value==='dsh').disabled,false);
});

test('provider editor switching retains drafts; new API providers coexist; referenced delete is blocked',async t=>{
  const {ui,calls}=await fixture(t);ui.editor.value.name='Draft name';ui.selectProvider('dsh');ui.selectProvider('p1');assert.equal(ui.editor.value.name,'Draft name');
  ui.addProvider();assert.equal(ui.selected.value,'provider-fixture-new');assert.equal(ui.allProviders.value.length,3);assert.equal(ui.editor.value.kind,'api-key');ui.discardProvider();assert.equal(ui.allProviders.value.length,2);
  const before=calls.length;await ui.deleteProvider();assert.equal(calls.length,before);assert.match(ui.error.value,/已用于模型调度/);
});

test('managed provider model subsets are saved separately from the read-only catalog',async t=>{
  const {ui,calls}=await fixture(t);ui.selectProvider('dsh');ui.toggleModel({id:'native',name:'Native'});assert.equal(ui.editor.value.models.length,0);assert.equal(ui.editor.value.catalogModels.length,1);
  const save=ui.saveProvider();assert.deepEqual(calls[1].body.models,[]);assert.equal('catalogModels' in calls[1].body,false);const saved=registry({version:2});saved.providers[1].models=[];await settle(calls[1],saved);await save;
});

test('model reasoning declarations, image capability, and legacy selected effort survive editing',async t=>{
  const {ui,calls}=await fixture(t);ui.toggleEffort(ui.editor.value.models[0],'xhigh');ui.editor.value.models[0].imageInput=true;
  const save=ui.saveProvider();assert.deepEqual(calls[1].body.models[0].reasoningEfforts,['low','high','xhigh']);assert.equal(calls[1].body.models[0].imageInput,true);const saved=registry({version:2});saved.providers[0].models=plain(ui.editor.value.models);await settle(calls[1],saved);await save;
  ui.changeEffort('tone','ultra');assert.equal(ui.effortOptions('tone').some(option=>option.value==='ultra'),true);
  ui.toggleEffort(ui.editor.value.models[0],'xhigh');assert.deepEqual(plain(ui.editor.value.models[0].reasoningEfforts),['low','high']);
});

test('refresh updates pristine providers while preserving an edited provider',async t=>{
  const {ui,calls}=await fixture(t);ui.editor.value.name='Unsaved local name';const next=registry({version:2});next.providers[1].name='Updated DSH';next.providers[0].hasApiKey=false;
  const loading=ui.load();await settle(calls[1],next);await loading;assert.equal(ui.drafts.p1.name,'Unsaved local name');assert.equal(ui.drafts.p1.hasApiKey,false);assert.equal(ui.drafts.dsh.name,'Updated DSH');
  ui.selectProvider('dsh');assert.equal(ui.editorDirty.value,false);ui.selectProvider('p1');assert.equal(ui.editorDirty.value,true);
});

test('restoring inherited worker settings sends a null tombstone for the saved override',async t=>{
  const {ui,calls}=await fixture(t);const saved=registry();saved.assignments.workerOverrides.diary=selection();ui.applyState(saved,true);ui.setSelection('diary',null);
  const saving=ui.saveAssignments();assert.equal(calls[1].body.assignments.workerOverrides.diary,null);await settle(calls[1],registry({version:2}));assert.equal(await saving,true);assert.equal(ui.assignmentDirty.value,false);
});

test('API model blank display names are omitted from the saved provider payload',async t=>{
  const {ui,calls}=await fixture(t);ui.addModel();ui.editor.value.models.at(-1).id='m3';
  const saving=ui.saveProvider();assert.equal('name' in calls[1].body.models.at(-1),false);const saved=registry({version:2});saved.providers[0].models.push({id:'m3'});await settle(calls[1],saved);assert.equal(await saving,true);
});

test('DSH worker-ineligible models are disabled; selection starts with a supported or unknown model',async t=>{
  const {ui}=await fixture(t);const saved=registry();saved.providers[1].models=[{id:'oauth',name:'DSH OAuth',workerSupported:false},{id:'key',name:'DSH API',workerSupported:true},{id:'legacy',name:'Legacy'}];ui.applyState(saved,true);
  ui.changeProvider('tone','dsh');assert.equal(ui.getSelection('tone').modelId,'key');assert.equal(ui.modelOptions('tone').find(m=>m.value==='oauth').disabled,true);assert.equal(ui.modelOptions('tone').find(m=>m.value==='legacy').disabled,false);
  ui.changeModel('tone','oauth');assert.equal(ui.getSelection('tone').modelId,'key');ui.changeProvider('conversation','dsh');assert.equal(ui.getSelection('conversation').modelId,'oauth');assert.equal(ui.modelOptions('conversation')[0].disabled,false);
  saved.providers[1].models=[{id:'oauth',workerSupported:false}];ui.applyState(saved,true);assert.equal(ui.providerOptions('worker').find(p=>p.value==='dsh').disabled,true);assert.equal(ui.providerOptions('conversation').find(p=>p.value==='dsh').disabled,false);
});

test('unavailable DSH is hidden from provider tabs and retained only as an unavailable saved assignment option',async t=>{
  const {ui}=await fixture(t);ui.selectProvider('dsh');const saved=registry();saved.providers[1].available=false;ui.applyState(saved,true);
  assert.equal(ui.allProviders.value.some(p=>p.id==='dsh'),false);assert.equal(ui.selected.value,'p1');assert.equal(ui.providerOptions('conversation').some(p=>p.value==='dsh'),false);
  saved.assignments.conversation=selection('dsh','native');ui.applyState(saved,true);assert.equal(ui.allProviders.value.some(p=>p.id==='dsh'),false);const unavailable=ui.providerOptions('conversation').find(p=>p.value==='dsh');assert.equal(unavailable.disabled,true);assert.match(unavailable.label,/不可用/);
});

test('new API reasoning declarations use SDK accepted levels while old configured none remains visible',async t=>{
  const {ui}=await fixture(t);assert.deepEqual(plain(ui.declaredEfforts),['off','minimal','low','medium','high','xhigh','max']);ui.toggleEffort(ui.editor.value.models[0],'off');assert.equal(ui.editor.value.models[0].reasoningEfforts.includes('off'),true);ui.toggleEffort(ui.editor.value.models[0],'ultra');assert.equal(ui.editor.value.models[0].reasoningEfforts.includes('ultra'),false);
  ui.changeEffort('tone','none');assert.equal(ui.effortOptions('tone').some(option=>option.value==='none'&&option.label.includes('关闭')),true);
});

test('enabled managed models remain visible before catalog discovery or after a catalog omission',async t=>{
 const {ui}=await fixture(t);ui.selectProvider('dsh');ui.editor.value.catalogModels=[];assert.equal(ui.editorModels.value[0].id,'native');ui.editor.value.catalogModels=[{id:'new-model'}];assert.deepEqual(Array.from(ui.editorModels.value,m=>m.id),['new-model','native']);
});


async function renderModelPage(ui,page){
 const {descriptor}=parse(await fs.readFile(new URL('../src/ui/components/ModelSettings.vue',import.meta.url),'utf8'));
 const template=compileTemplate({source:descriptor.template.content,filename:'ModelSettings.vue',id:'model-pages'});assert.deepEqual(template.errors,[]);
 const compiled=ts.transpileModule(template.code,{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText,module={exports:{}};
 vm.runInNewContext(compiled,{module,exports:module.exports,require:()=>Vue});
 const app=Vue.createSSRApp({props:['page'],render:module.exports.render,setup:()=>({...ui})},{page});
 for(const name of ['CustomSelect','Icon','ToggleSwitch'])app.component(name,{render:()=>Vue.h('span')});
 app.config.warnHandler=()=>{};return renderToString(app);
}
function sectionHidden(html,label){const opening=html.match(new RegExp('<section[^>]*aria-label="'+label+'"[^>]*>'));assert.ok(opening,`missing ${label} section`);return opening[0].includes('display:none');}

test('settings navigation exposes separate model services and model scheduling pages with independent titles',async t=>{
 const {ui}=await componentFixture(t,'views/SettingsView.vue',{state:{settings:{},characters:[],conversations:[]},runtime:{mode:'bundled'},active:false});
 assert.deepEqual(plain(ui.settingsPages.filter(page=>page.id==='model'||page.id==='model-scheduling').map(({id,label})=>({id,label}))),[{id:'model',label:'模型服务'},{id:'model-scheduling',label:'模型调度'}]);
 ui.selectSettingsTab('model');assert.equal(ui.settingsTitle.value,'模型服务');ui.selectSettingsTab('model-scheduling');assert.equal(ui.settingsTitle.value,'模型调度');
 ui.receiveSettingsTarget({tab:'model'});assert.equal(ui.settingsTab.value,'model');ui.receiveSettingsTarget({tab:'model-scheduling'});assert.equal(ui.settingsTab.value,'model-scheduling');
});

test('ModelSettings page prop renders only its selected page and switching preserves both unsaved drafts',async t=>{
 const {ui,props,calls}=await fixture(t);ui.editor.value.name='Unsaved provider';ui.editor.value.apiKey='UNSAVED_FIXTURE_KEY';ui.changeEffort('tone','high');ui.enableOverride('diary');
 const providerBefore=plain(ui.editor.value),schedulingBefore=plain(ui.assignments.value),requestsBefore=calls.length;
 let html=await renderModelPage(ui,props.page);assert.equal(sectionHidden(html,'Provider'),false);assert.equal(sectionHidden(html,'模型调度'),true);
 props.page='scheduling';await Vue.nextTick();html=await renderModelPage(ui,props.page);assert.equal(sectionHidden(html,'Provider'),true);assert.equal(sectionHidden(html,'模型调度'),false);assert.ok(html.includes('保存模型调度'));
 props.page='providers';await Vue.nextTick();html=await renderModelPage(ui,props.page);assert.equal(sectionHidden(html,'Provider'),false);assert.equal(sectionHidden(html,'模型调度'),true);
 assert.deepEqual(plain(ui.editor.value),providerBefore);assert.deepEqual(plain(ui.assignments.value),schedulingBefore);assert.equal(ui.editorDirty.value,true);assert.equal(ui.assignmentDirty.value,true);assert.equal(calls.length,requestsBefore);
});

test('opening active model scheduling does not read hidden OpenAI authorization; providers page reads it when visible',async t=>{
 const {ui,props,calls}=await componentFixture(t,'components/ModelSettings.vue',{active:true,page:'scheduling'});
 assert.equal(calls.length,1);assert.equal(calls[0].url,'/model-providers');
 const saved=registry();saved.providers.unshift({id:'openai-auth',kind:'openai-auth',name:'OpenAI',models:[{id:'gpt-fixture'}]});
 await settle(calls[0],saved);await Vue.nextTick();assert.equal(ui.editor.value.kind,'openai-auth');assert.deepEqual(calls.map(call=>call.url),['/model-providers']);
 props.page='providers';await Vue.nextTick();assert.equal(calls.length,2);assert.equal(calls[1].url,'/model-providers/openai-auth');await settle(calls[1],{authorized:false,status:'idle'});
 props.page='scheduling';await Vue.nextTick();assert.equal(calls.length,2);
 props.active=false;props.page='providers';await Vue.nextTick();assert.equal(calls.length,2);
 props.active=true;await Vue.nextTick();assert.equal(calls.length,3);assert.equal(calls[2].url,'/model-providers/openai-auth');await settle(calls[2],{authorized:false,status:'idle'});
});

test('authorization failure stays on model services when switching pages and preserves both drafts',async t=>{
 const {ui,props,calls}=await fixture(t);ui.editor.value.name='Provider draft';ui.changeEffort('tone','high');const provider=plain(ui.editor.value),assignments=plain(ui.assignments.value);
 const reading=ui.pollAuth();assert.equal(calls[1].url,'/model-providers/openai-auth');calls[1].reject(new Error('OAuth service unavailable'));await reading;
 assert.match(ui.error.value,/OAuth service unavailable$/);assert.ok((await renderModelPage(ui,props.page)).includes('role="alert"'));
 props.page='scheduling';await Vue.nextTick();assert.equal(ui.error.value,'');assert.equal((await renderModelPage(ui,props.page)).includes('role="alert"'),false);
 assert.deepEqual(plain(ui.editor.value),provider);assert.deepEqual(plain(ui.assignments.value),assignments);
 props.page='providers';await Vue.nextTick();assert.match(ui.error.value,/OAuth service unavailable$/);assert.equal(ui.editorDirty.value,true);assert.equal(ui.assignmentDirty.value,true);
});

test('late authorization failure remains hidden on scheduling and appears only on returning to services',async t=>{
 const {ui,props,calls}=await fixture(t);ui.editor.value.name='Retained provider';ui.changeEffort('tone','high');
 const reading=ui.pollAuth();props.page='scheduling';await Vue.nextTick();calls[1].reject(new Error('Late OAuth failure'));await reading;
 assert.equal(ui.error.value,'');assert.equal((await renderModelPage(ui,props.page)).includes('Late OAuth failure'),false);assert.equal(ui.editor.value.name,'Retained provider');assert.equal(ui.getSelection('tone').reasoningEffort,'high');
 props.page='providers';await Vue.nextTick();assert.match(ui.error.value,/Late OAuth failure$/);assert.ok((await renderModelPage(ui,props.page)).includes('Late OAuth failure'));
});

test('late scheduling save failure stays on scheduling without leaking into services or clearing drafts',async t=>{
 const {ui,props,calls}=await fixture(t);ui.editor.value.name='Provider draft';ui.editor.value.apiKey='FIXTURE_DRAFT_KEY';ui.changeEffort('tone','high');ui.enableOverride('diary');const provider=plain(ui.editor.value),assignments=plain(ui.assignments.value);
 props.page='scheduling';await Vue.nextTick();const saving=ui.saveAssignments();assert.equal(calls[1].url,'/model-providers/assignments');
 props.page='providers';await Vue.nextTick();calls[1].reject(new Error('Scheduling conflict'));assert.equal(await saving,false);
 assert.equal(ui.error.value,'');assert.equal((await renderModelPage(ui,props.page)).includes('Scheduling conflict'),false);
 props.page='scheduling';await Vue.nextTick();assert.match(ui.error.value,/Scheduling conflict$/);assert.ok((await renderModelPage(ui,props.page)).includes('Scheduling conflict'));
 assert.deepEqual(plain(ui.editor.value),provider);assert.deepEqual(plain(ui.assignments.value),assignments);assert.equal(ui.editorDirty.value,true);assert.equal(ui.assignmentDirty.value,true);
});

for(const page of ['providers','scheduling'])test(`successful reload clears only the captured ${page} error after changing tabs and retains drafts`,async t=>{
 const {ui,props,calls}=await fixture(t);ui.editor.value.name='Unsaved provider';ui.changeEffort('tone','high');
 const authorization=ui.pollAuth();calls[1].reject(new Error('Provider failure'));await authorization;
 props.page='scheduling';await Vue.nextTick();const saving=ui.saveAssignments();calls[2].reject(new Error('Scheduling failure'));assert.equal(await saving,false);
 const provider=plain({...ui.editor.value,catalogModels:undefined}),assignments=plain(ui.assignments.value),other=page==='providers'?'scheduling':'providers';
 props.page=page;await Vue.nextTick();const reloading=ui.reload();assert.equal(calls[3].url,'/model-providers');
 props.page=other;await Vue.nextTick();await settle(calls[3],registry({version:2}));await reloading;
 assert.match(ui.error.value,other==='providers'?/Provider failure$/:/Scheduling failure$/);
 props.page=page;await Vue.nextTick();assert.equal(ui.error.value,'');assert.equal((await renderModelPage(ui,props.page)).includes('role="alert"'),false);
 assert.deepEqual(plain({...ui.editor.value,catalogModels:undefined}),provider);assert.deepEqual(plain(ui.assignments.value),assignments);assert.equal(ui.editorDirty.value,true);assert.equal(ui.assignmentDirty.value,true);
});

test('successful reload does not erase a newer authorization failure with the same text',async t=>{
 const {ui,props,calls}=await fixture(t);ui.editor.value.name='Retained';ui.changeEffort('tone','high');
 const first=ui.pollAuth();calls[1].reject(new Error('Identical auth failure'));await first;
 const reloading=ui.reload();assert.equal(calls[2].url,'/model-providers');
 const newer=ui.pollAuth();assert.equal(calls[3].url,'/model-providers/openai-auth');calls[3].reject(new Error('Identical auth failure'));await newer;
 await settle(calls[2],registry({version:2}));await reloading;assert.match(ui.error.value,/Identical auth failure$/);assert.ok((await renderModelPage(ui,props.page)).includes('Identical auth failure'));
 assert.equal(ui.editor.value.name,'Retained');assert.equal(ui.getSelection('tone').reasoningEffort,'high');
});

test('failed reload leaves the previous page error available beneath the shared load failure',async t=>{
 const {ui,props,calls}=await fixture(t);const authorization=ui.pollAuth();calls[1].reject(new Error('Prior authorization failure'));await authorization;
 const reloading=ui.reload();calls[2].reject(new Error('Registry unavailable'));await reloading;assert.match(ui.error.value,/Registry unavailable$/);
 props.page='scheduling';await Vue.nextTick();assert.match(ui.error.value,/Registry unavailable$/);
 assert.match(ui.feedback.providers,/Prior authorization failure$/);assert.equal(ui.feedback.scheduling,'');
});


test('provider logos use connection identity without branding compatible third-party endpoints',async t=>{
  const {ui}=await fixture(t);
  assert.equal(ui.providerIcon({kind:'openai-auth'}),'brand:openai');
  assert.equal(ui.providerIcon({kind:'api-key',baseURL:'https://api.deepseek.com/v1'}),'brand:deepseek');
  assert.equal(ui.providerIcon({kind:'api-key',baseURL:'https://api.anthropic.com/v1'}),'brand:anthropic');
  assert.equal(ui.providerIcon({kind:'api-key',baseURL:'https://generativelanguage.googleapis.com/v1beta'}),'brand:google');
  for(const baseURL of ['https://proxy.example/v1','https://api.openai.com.evil.example/v1','https://api.openai.com@evil.example/v1','invalid'])assert.equal(ui.providerIcon({kind:'api-key',api:'openai-completions',name:'OpenAI',baseURL}),'key');
  assert.equal(ui.providerIcon({kind:'dsh'}),'provider');
  assert.equal(ui.modelIcon({id:'native',upstreamProvider:'deepseek-account'},{kind:'dsh'}),'brand:deepseek');
  assert.equal(ui.modelIcon({id:'gpt-looking-name'},{kind:'api-key',baseURL:'https://proxy.example/v1'}),'model');
});


test('invalid price blocks Provider saving, survives reload/switch, and discard resets validity',async t=>{
 const {ui,calls}=await fixture(t);ui.priceValidity['p1:0']=false;assert.equal(ui.editorDirty.value,true);assert.equal(await ui.saveProvider(),false);assert.equal(calls.length,1);
 ui.selectProvider('dsh');assert.equal(ui.providerPricingValid('dsh'),true);ui.selectProvider('p1');assert.equal(ui.providerPricingValid('p1'),false);
 const current=ui.editor.value;const reload=ui.load();await settle(calls[1],registry({version:2}));await reload;assert.equal(ui.editor.value,current);assert.equal(ui.providerPricingValid('p1'),false);ui.discardProvider();assert.equal(ui.providerPricingValid('p1'),true);
});
test('Provider price saves preserve null, zero and original conditional provenance through CAS failures',async t=>{
 const {ui,calls}=await fixture(t);const price={currency:'CNY',inputPer1M:0,outputPer1M:null,source:'https://example.com/prices',contextRule:{inputTokensAbove:272000,inputMultiplier:2},origin:'custom',userOverride:true};ui.editor.value.models[0].pricing=price;
 const saving=ui.saveProvider();assert.deepEqual(calls[1].body.models[0].pricing,price);assert.equal(calls[1].body.expectedVersion,1);calls[1].reject(Error('版本冲突'));assert.equal(await saving,false);assert.deepEqual(plain(ui.editor.value.models[0].pricing),price);
 ui.editor.value.models[0].pricing=null;const clear=ui.saveProvider();assert.equal(calls[2].body.models[0].pricing,null);calls[2].reject(Error('offline'));await clear;assert.equal(ui.editor.value.models[0].pricing,null);
});
test('removing an enabled model remaps remaining per-index validity without losing independent model state',async t=>{
 const {ui}=await fixture(t);ui.priceValidity['p1:0']=true;ui.priceValidity['p1:1']=false;const key=ui.priceKey(ui.editor.value.models[1]);ui.removeModel(0);assert.equal(ui.editor.value.models[0].id,'m2');assert.equal(ui.priceValidity['p1:0'],false);assert.equal(ui.priceKey(ui.editor.value.models[0]),key);assert.equal('p1:1' in ui.priceValidity,false);
});
