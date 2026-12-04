import test from 'node:test';
import assert from 'node:assert/strict';
import { nextTick } from 'vue';
import { componentFixture, settle } from './vue-setup-fixture.mjs';
import appMetadata from '../package.json' with {type:'json'};

const worker = JSON.stringify({ messages: [{ role: 'system', content: 'rules' }, { role: 'user', content: '{{worker_input}}' }], response_format: { type: 'text' } });

test('Worker component edits standard messages, optional Developer and output format', async t => {
  const { ui, props } = await componentFixture(t, 'components/PromptWorkerEditor.vue', { modelValue: worker });
  assert.equal(ui.developer.value, false);
  ui.toggleDeveloper();
  await nextTick();
  assert.deepEqual(JSON.parse(props.modelValue).messages.map(message => message.role), ['system', 'developer', 'user']);
  ui.changeMessage(1, 'Developer draft');
  await nextTick();
  ui.toggleDeveloper();
  await nextTick();
  assert.equal(JSON.parse(props.modelValue).messages.some(message => message.role === 'developer'), false);
  ui.toggleDeveloper();
  await nextTick();
  assert.equal(JSON.parse(props.modelValue).messages[1].content, 'Developer draft');
  ui.changeFormat('json_schema');
  ui.setSchemaName('result');
  ui.setStrict(true);
  ui.schemaText.value = '{"type":"object","properties":{"ok":{"type":"boolean"}}}';
  ui.commit();
  await nextTick();
  const format = JSON.parse(props.modelValue).response_format;
  assert.equal(format.type, 'json_schema');
  assert.equal(format.json_schema.name, 'result');
  assert.equal(format.json_schema.strict, true);
  assert.equal(format.json_schema.schema.properties.ok.type, 'boolean');
});

test('Worker component preserves a partially typed schema and inserts actual variables', async t => {
  const { ui, props } = await componentFixture(t, 'components/PromptWorkerEditor.vue', { modelValue: worker });
  await ui.insertVariable('tone_recent_dialogs', true);
  await nextTick();
  assert.equal(JSON.parse(props.modelValue).messages[0].content, 'rules<tone_recent_dialogs>{{tone_recent_dialogs}}</tone_recent_dialogs>');
  ui.changeFormat('json_schema');
  ui.schemaText.value = '{"type":';
  ui.commit();
  await nextTick();
  assert.notEqual(ui.error.value, '');
  assert.equal(ui.schemaText.value, '{"type":');
  assert.ok(props.modelValue.includes('"schema": {"type":'));
});

test('character editor migrates legacy persona, saves all five fields and preserves later edits', async t => {
  const state = { characters: [{ id: 'aiko', name: '助手', persona: 'legacy background', version: 4, role: 'administrator' }] };
  const { ui, calls } = await componentFixture(t, 'views/CharactersView.vue', { state });
  assert.equal(ui.personality.value.immutable.backgrounds, 'legacy background');
  assert.equal(ui.dirty.value, false);
  ui.personality.value.immutable.temper = '平静';
  ui.personality.value.mutable = { trait: '认真', habit: '看书', dialogue: '你好' };
  ui.provider.value = 'provider-a';
  ui.model.value = 'model-a';
  const saving = ui.save();
  assert.equal(calls[0].url, '/characters/aiko');
  assert.equal(calls[0].method, 'PATCH');
  assert.deepEqual(calls[0].body.personality, { immutable: { backgrounds: 'legacy background', temper: '平静' }, mutable: { trait: '认真', habit: '看书', dialogue: '你好' } });
  assert.equal(calls[0].body.provider, 'provider-a');
  assert.equal(calls[0].body.model, 'model-a');
  ui.personality.value.mutable.trait = '新的编辑';
  await settle(calls[0], { version: 5 });
  assert.equal(await saving, false);
  assert.equal(ui.personality.value.mutable.trait, '新的编辑');
  assert.equal(ui.dirty.value, true);
});

const modelState=(patch={})=>({version:1,providers:[{id:'api',kind:'api-key',name:'Client API',api:'openai-completions',baseURL:'https://example.invalid/v1',hasApiKey:true,models:[{id:'primary',imageInput:true},{id:'secondary',imageInput:false}]},{id:'openai-auth',kind:'openai-auth',name:'OpenAI 授权',models:[]},{id:'dsh',kind:'dsh',name:'DeepSeek Harness',available:true,models:[],catalogModels:[]}],assignments:{conversation:{providerId:'api',modelId:'primary',reasoningEffort:''},tone:null,worker:null,workerOverrides:{}},...patch});
const plain=value=>JSON.parse(JSON.stringify(value));
async function models(t,state=modelState()){const f=await componentFixture(t,'components/ModelSettings.vue',{active:false});const loading=f.ui.load();await settle(f.calls[0],state);await loading;return f;}

test('settings delegates provider editing and preserves image declarations without resending saved secrets',async t=>{
  const settings=await componentFixture(t,'views/SettingsView.vue',{state:{settings:{}},runtime:{mode:'bundled'},active:false});assert.equal(settings.ui.appVersion,appMetadata.version.replace(/-alpha$/,' alpha'));
  const {ui,calls}=await models(t);assert.equal(ui.editor.value.models[0].imageInput,true);ui.editor.value.models.push({id:'third',imageInput:true},{id:'fourth',imageInput:true});
  const saving=ui.saveProvider();assert.equal(calls[1].url,'/model-providers/save');assert.deepEqual(calls[1].body.models.map(model=>model.id),['primary','secondary','third','fourth']);assert.equal(Object.hasOwn(calls[1].body,'apiKey'),false);
  const saved=modelState({version:2});saved.providers[0].models=plain(ui.editor.value.models);await settle(calls[1],saved);assert.equal(await saving,true);assert.equal(ui.editorDirty.value,false);assert.equal(ui.editor.value.models.filter(model=>model.imageInput).length,3);
});

test('external DSH assignment writes only the selected registered model and reasoning',async t=>{
  const initial=modelState();initial.providers[2].models=[{id:'external-provider::external-model',upstreamProvider:'external-provider',upstreamModel:'external-model'}];const {ui,calls}=await models(t,initial);
  ui.changeProvider('conversation','dsh');const saving=ui.saveAssignments();assert.equal(calls[1].url,'/model-providers/assignments');assert.deepEqual(calls[1].body.assignments.conversation,{providerId:'dsh',modelId:'external-provider::external-model',reasoningEffort:''});assert.equal(Object.hasOwn(calls[1].body,'apiKey'),false);
  const saved=modelState({version:2,providers:initial.providers,assignments:plain(ui.assignments.value)});await settle(calls[1],saved);assert.equal(await saving,true);
});

test('image declarations stay in the model record and a rejected duplicate retains the draft',async t=>{
  const {ui,calls}=await models(t);ui.editor.value.models[1].imageInput=true;ui.editor.value.models.push({id:'primary',imageInput:false});const failed=ui.saveProvider();calls[1].reject(new Error('模型 ID 重复'));assert.equal(await failed,false);assert.equal(ui.editorDirty.value,true);assert.equal(ui.editor.value.models.length,3);assert.equal(ui.editor.value.models[1].imageInput,true);
  ui.editor.value.models.pop();ui.editor.value.models.forEach(model=>model.imageInput=false);const clearing=ui.saveProvider();assert.equal(calls[2].body.models.every(model=>model.imageInput===false),true);const saved=modelState({version:2});saved.providers[0].models=plain(ui.editor.value.models);await settle(calls[2],saved);assert.equal(await clearing,true);assert.equal(ui.editorDirty.value,false);
});

test('DSH provider is hidden without an installed runtime while OpenAI remains an independent Client provider',async t=>{
  const initial=modelState();initial.providers[2].available=false;const {ui}=await models(t,initial);assert.deepEqual(plain(ui.allProviders.value.map(p=>p.id)),['api','openai-auth']);assert.equal(ui.allProviders.value.find(p=>p.id==='openai-auth').kind,'openai-auth');
  initial.providers[2].available=true;ui.applyState(initial,true);assert.deepEqual(plain(ui.allProviders.value.map(p=>p.id)),['api','openai-auth','dsh']);
});

test('DSH catalog refresh preserves enabled models and an existing selection instead of enabling new entries',async t=>{
  const initial=modelState();initial.providers[2].models=[{id:'deepseek-account::flash',name:'Flash'}];initial.assignments.conversation={providerId:'dsh',modelId:'deepseek-account::flash',reasoningEffort:''};const {ui,calls}=await models(t,initial);ui.selectProvider('dsh');
  const refresh=ui.refreshCatalog();const updated=modelState({version:2,providers:structuredClone(initial.providers),assignments:initial.assignments});updated.providers[2].catalogModels=[{id:'deepseek-account::flash',name:'Flash'},{id:'deepseek-account::pro',name:'Pro'}];await settle(calls[1],updated);await refresh;
  assert.equal(ui.editor.value.catalogModels.length,2);assert.deepEqual(plain(ui.editor.value.models.map(model=>model.id)),['deepseek-account::flash']);assert.equal(ui.getSelection('conversation').modelId,'deepseek-account::flash');
  ui.toggleModel(updated.providers[2].catalogModels[1]);assert.equal(ui.editor.value.models.length,2);assert.equal(ui.editorDirty.value,true);
});
