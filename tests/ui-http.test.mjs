import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import {nextTick} from 'vue';
import {createBookServer} from '../src/server.mjs';
import {createProviderRegistry} from '../src/models/provider-registry.mjs';
import {createWorkerClientRequest} from '../src/client/worker-request.mjs';
import {componentFixture} from './vue-setup-fixture.mjs';

// Compile the actual UI client; its bootstrap/CSRF retry goes through a real loopback HTTP server.
async function fixture(t,{realRuntime=false}={}){
  const directory=await mkdtemp(path.join(tmpdir(),'sandbook-ui-http-'));
  const runtime={async health(){return {ok:false,status:'stopped',mode:'bundled',modelConfigured:false}},async stop(){},async openGui(){return 'http://127.0.0.1:43210/'},async run(){throw new Error('This UI persistence test must not invoke a model')}};
  let server;
  t.after(async()=>{await server?.close();await rm(directory,{recursive:true,force:true})});
  server=await createBookServer({projectRoot:directory,dataDir:path.join(directory,'data'),port:0,...(realRuntime?{}:{runtime})});
  const source=await readFile(new URL('../src/ui/api.ts',import.meta.url),'utf8');
  const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const module={exports:{}},requests=[];
  vm.runInNewContext(compiled,{module,exports:module.exports,fetch:async(url,options)=>{const response=await fetch(new URL(url,server.url),options);requests.push({path:url,method:options.method,status:response.status});return response},Blob,URL,JSON,setTimeout,btoa},{filename:'actual-ui-api.cjs'});
  const request=module.exports.request;
  const snapshot=await request('/snapshot');
  return {request,snapshot,requests,runtimeDataDir:path.join(directory,'data/runtime')};
}
const plain=value=>JSON.parse(JSON.stringify(value));

async function workerEditor(t,fixture){
  const prompts=await componentFixture(t,'views/PromptsView.vue',{state:fixture.snapshot,active:true},{request:fixture.request});
  const entry=fixture.snapshot.prompts.find(item=>item.scope==='worker'&&item.name==='tone');
  assert.ok(entry,'the real r601 tone Worker seed must be available');
  prompts.ui.select(entry.key,true);
  const worker=await componentFixture(t,'components/PromptWorkerEditor.vue',{modelValue:prompts.ui.text.value});
  return {prompts,worker,entry};
}

test('real Worker editor and metadata persist through UI client, HTTP and SQLite without activating the draft',async t=>{
  const http=await fixture(t),{prompts,worker,entry}=await workerEditor(t,http);
  assert.equal(worker.ui.developer.value,false);
  worker.ui.changeMessage(0,'编辑后的系统配置 {{tone_recent_dialogs}}');
  worker.ui.toggleDeveloper();await nextTick();worker.ui.changeMessage(1,'Developer 草稿');
  worker.ui.changeFormat('json_schema');worker.ui.setSchemaName('tone_result');worker.ui.setStrict(true);
  worker.ui.schemaText.value='{"type":"object","properties":{"text":{"type":"string"}},"required":["text"],"additionalProperties":false}';worker.ui.commit();await nextTick();
  prompts.ui.text.value=worker.props.modelValue;
  prompts.ui.entryLabel.value='已编辑 Tone';
  const metadata={description:'HTTP 编辑验证',trigger:'收到文本时',input:'输入文本',output:'结构化文本',writeTarget:'本次回执',provider:'suna-model',model:'secondary-model',enabled:true};
  prompts.ui.metadata.value=metadata;
  assert.equal(await prompts.ui.save(false),true);
  let saved=(await http.request('/snapshot')).prompts.find(item=>item.key===entry.key);
  assert.equal(saved.content,entry.content);assert.deepEqual(saved.metadata,plain(entry.metadata));
  assert.equal(saved.draftLabel,'已编辑 Tone');assert.deepEqual(saved.draftMetadata,metadata);
  const chat=JSON.parse(saved.draft);assert.deepEqual(chat.messages.map(message=>message.role),['system','developer','user']);
  assert.equal(chat.messages[1].content,'Developer 草稿');assert.equal(chat.response_format.json_schema.strict,true);
  assert.equal(chat.response_format.json_schema.schema.additionalProperties,false);
  assert.equal(await prompts.ui.save(),true);
  saved=(await http.request('/snapshot')).prompts.find(item=>item.key===entry.key);
  assert.equal(saved.content,saved.draft);assert.deepEqual(saved.metadata,metadata);assert.equal(saved.label,'已编辑 Tone');
  assert.equal(saved.revision,entry.revision+1);
  const publish=prompts.calls.find(call=>call.url==='/prompts/publish');assert.equal(publish.body.expectedVersion,saved.version-1);
  assert.equal(prompts.events.filter(event=>event[0]==='error').length,0);
  assert.ok(http.requests.some(request=>request.path==='/api/prompts/draft'&&request.status===403),'the actual client should bootstrap CSRF on its first write');
  assert.ok(http.requests.some(request=>request.path==='/api/prompts/publish'&&request.status===200));
});

test('Checkpoint UI saves, reads, copies and deletes an incomplete Worker draft over real HTTP',async t=>{
  const http=await fixture(t),{prompts,entry}=await workerEditor(t,http);
  const text='{"messages":[',metadata={description:'未发布的片段',provider:'suna-model',model:'checkpoint-model'};
  prompts.ui.text.value=text;prompts.ui.entryLabel.value='Checkpoint 中的条目名称';prompts.ui.metadata.value=metadata;
  await prompts.ui.openCheckpoint();prompts.ui.checkpointName.value='待完成的配置';await prompts.ui.saveCheckpoint();
  await prompts.ui.showHistory();
  assert.equal(prompts.ui.checkpoints.value.length,1);
  const checkpoint=prompts.ui.checkpoints.value[0];
  assert.equal(checkpoint.label,'待完成的配置');
  await prompts.ui.readCheckpoint(checkpoint.id);
  assert.equal(prompts.ui.checkpointDetail.value.content,text);
  assert.equal(prompts.ui.checkpointDetail.value.entryLabel,'Checkpoint 中的条目名称');
  assert.deepEqual(plain(prompts.ui.checkpointDetail.value.metadata),metadata);
  await prompts.ui.copyCheckpoint();assert.deepEqual(prompts.clipboard,[text]);
  const unchanged=(await http.request('/snapshot')).prompts.find(item=>item.key===entry.key);
  assert.equal(unchanged.content,entry.content);assert.equal(unchanged.revision,entry.revision);assert.equal(unchanged.draft,entry.draft);
  prompts.ui.checkpointDelete.value=checkpoint;await prompts.ui.deleteCheckpoint();
  assert.equal(prompts.ui.checkpoints.value.length,0);assert.equal(prompts.ui.checkpointDetail.value,undefined);
  assert.equal((await http.request('/prompts/checkpoints?scope=worker&name=tone')).length,0);
  await assert.rejects(http.request(`/prompts/checkpoints/${checkpoint.id}`),/不存在|not found/i);
  assert.equal(prompts.ui.text.value,text);assert.equal(prompts.ui.dirty.value,true);
  assert.equal(prompts.events.filter(event=>event[0]==='error').length,0);
});

test('character personality and model route round-trip through the actual editor and versioned HTTP API',async t=>{
  const http=await fixture(t);
  const editor=await componentFixture(t,'views/CharactersView.vue',{state:http.snapshot},{request:http.request});
  const personality={immutable:{backgrounds:'身份与背景',temper:'稳定气质'},mutable:{trait:'当前特质',habit:'当前习惯',dialogue:'表达示例'}};
  editor.ui.personality.value=personality;editor.ui.provider.value='suna-model';editor.ui.model.value='secondary-model';
  assert.equal(await editor.ui.save(),true);
  const saved=(await http.request('/snapshot')).characters.find(person=>person.id==='aiko');
  assert.deepEqual(saved.personality,personality);assert.equal(saved.persona,'身份与背景');assert.equal(saved.provider,'suna-model');assert.equal(saved.model,'secondary-model');
  editor.props.state=await http.request('/snapshot');await nextTick();
  assert.deepEqual(plain(editor.ui.personality.value),personality);assert.equal(editor.ui.dirty.value,false);
  assert.equal(editor.ui.version.value,saved.version);
  const stale=await componentFixture(t,'views/CharactersView.vue',{state:http.snapshot},{request:http.request});
  stale.ui.personality.value.immutable.backgrounds='过期编辑';assert.equal(await stale.ui.save(),false);
  assert.equal(stale.ui.personality.value.immutable.backgrounds,'过期编辑');assert.equal(stale.ui.dirty.value,true);assert.equal(stale.events.filter(event=>event[0]==='error').length,1);
  assert.deepEqual((await http.request('/snapshot')).characters.find(person=>person.id==='aiko').personality,personality);
});

test('background settings save all global fields and retain failed Cron/timezone edits with an explicit error',async t=>{
  const http=await fixture(t),editor=await componentFixture(t,'views/SettingsView.vue',{state:http.snapshot,runtime:{mode:'bundled'},active:false},{request:http.request});
  editor.ui.backgroundForm.value={enabled:false,diaryEnabled:false,dreamCron:'  0 3 * * *  ',timeZone:'Asia/Tokyo'};
  assert.equal(await editor.ui.saveBackground(),true);
  const saved=await http.request('/settings');
  assert.deepEqual(saved.background,{...http.snapshot.settings.background,enabled:false,diaryEnabled:false,dreamCron:'0 3 * * *'});
  assert.equal(saved.timeZone,'Asia/Tokyo');assert.equal(editor.ui.backgroundForm.value.dreamCron,'0 3 * * *');assert.equal(editor.ui.backgroundDirty.value,false);
  editor.ui.backgroundForm.value.enabled=true;editor.ui.backgroundForm.value.diaryEnabled=true;editor.ui.backgroundForm.value.dreamCron='not a valid cron';
  assert.equal(await editor.ui.saveBackground(),false);assert.match(editor.ui.backgroundError.value,/cron/i);
  assert.equal(editor.ui.backgroundForm.value.dreamCron,'not a valid cron');assert.equal(editor.ui.backgroundDirty.value,true);
  let stored=await http.request('/settings');assert.deepEqual(stored.background,saved.background);assert.equal(stored.version,saved.version);
  editor.ui.backgroundForm.value.dreamCron='@daily';editor.ui.backgroundForm.value.timeZone='Invalid/Zone';
  assert.equal(await editor.ui.saveBackground(),false);assert.match(editor.ui.backgroundError.value,/时区|timezone/i);assert.equal(editor.ui.backgroundForm.value.timeZone,'Invalid/Zone');
  stored=await http.request('/settings');assert.deepEqual(stored.background,saved.background);assert.equal(stored.timeZone,saved.timeZone);
  editor.ui.backgroundForm.value.dreamCron='';editor.ui.backgroundForm.value.timeZone='UTC';
  assert.equal(await editor.ui.saveBackground(),true);stored=await http.request('/settings');
  assert.equal(stored.background.enabled,true);assert.equal(stored.background.diaryEnabled,true);assert.equal(stored.background.dreamCron,'');assert.equal(stored.timeZone,'UTC');assert.equal(editor.ui.backgroundError.value,'');
  assert.equal(editor.calls.filter(call=>call.url==='/settings'&&call.method==='PATCH').length,4);
});

test('background settings preserve edits on a real version conflict and reload only on explicit action',async t=>{
  const http=await fixture(t),editor=await componentFixture(t,'views/SettingsView.vue',{state:http.snapshot,runtime:{mode:'bundled'},active:false},{request:http.request});
  editor.ui.backgroundForm.value.dreamCron='7 5 * * *';
  await http.request('/settings',{theme:'dark'},'PATCH');
  editor.props.state=await http.request('/snapshot');await nextTick();
  assert.equal(editor.ui.backgroundForm.value.dreamCron,'7 5 * * *');
  assert.equal(await editor.ui.saveBackground(),false);assert.ok(editor.ui.backgroundError.value);assert.equal(editor.ui.backgroundDirty.value,true);
  await editor.ui.reloadBackground();assert.equal(editor.ui.backgroundError.value,'');assert.equal(editor.ui.backgroundDirty.value,false);
  assert.equal(editor.ui.backgroundForm.value.dreamCron,http.snapshot.settings.background?.dreamCron??'');
  editor.ui.backgroundForm.value.dreamCron='@daily';assert.equal(await editor.ui.saveBackground(),true);
  assert.equal((await http.request('/settings')).background.dreamCron,'@daily');
});

test('Client Search settings and provider order persist through the actual UI client and HTTP API',async t=>{
  const http=await fixture(t),editor=await componentFixture(t,'components/SearchSettings.vue',{active:false},{request:http.request,globals:{URL}});
  await editor.ui.loadSearch();
  let saved=await http.request('/search/status');
  assert.equal(saved.schemaVersion,4);assert.deepEqual(saved.operations.search.order,[]);assert.deepEqual(saved.operations.fetch.order,[]);assert.equal(saved.available,false);
  assert.equal(await editor.ui.addProvider('tavily','search'),true);assert.equal(editor.ui.draft.value.enabled,false);
  const fixtureKey='local-ui-search-fixture-key';editor.ui.draft.value.apiKey=fixtureKey;editor.ui.draft.value.enabled=true;
  assert.equal(await editor.ui.saveSearch(),true);saved=await http.request('/search/status');
  let tavily=saved.operations.search.providers.find(provider=>provider.id==='tavily');
  assert.equal(tavily.enabled,true);assert.equal(tavily.hasApiKey,true);assert.equal(tavily.state.status,'unverified');assert.equal(saved.available,true);assert.equal(saved.fetchAvailable,false);
  assert.equal(editor.ui.draft.value.apiKey,'');assert.equal(editor.ui.searchDirty.value,false);
  const firstWrite=editor.calls.find(call=>call.body?.action==='update');assert.deepEqual(firstWrite.body,{operation:'search',action:'update',provider:'tavily',expectedVersion:1,enabled:true,apiKey:fixtureKey});
  const snapshot=await http.request('/snapshot');assert.equal(snapshot.capabilities.tools.includes('suna_webserach'),true);assert.equal(snapshot.capabilities.tools.includes('suna_webfetch'),false);assert.equal(snapshot.capabilities.tools.includes('websearch'),false);
  editor.ui.draft.value.enabled=false;assert.equal(await editor.ui.saveSearch(),true);saved=await http.request('/search/status');assert.equal(saved.available,false);assert.equal(saved.operations.search.providers[0].hasApiKey,true);assert.equal((await http.request('/snapshot')).capabilities.tools.includes('suna_webserach'),false);
  editor.ui.draft.value.enabled=true;assert.equal(await editor.ui.saveSearch(),true);assert.equal(Object.hasOwn(editor.calls.at(-1).body,'apiKey'),false);
  assert.equal(await editor.ui.saveSearch(true),true);saved=await http.request('/search/status');assert.equal(saved.available,false);assert.equal(saved.operations.search.providers[0].hasApiKey,false);assert.equal(editor.ui.searchCanEnable.value,false);assert.equal(editor.ui.operationLabel(editor.ui.currentProvider.value.state),'未配置密钥');
  assert.equal(await editor.ui.addProvider('deepseek','search'),true);editor.ui.draft.value.apiKey='local-ui-deepseek-search-key';editor.ui.draft.value.enabled=true;editor.ui.draft.value.baseURL='https://search.example.test/v1/tools';assert.equal(await editor.ui.saveSearch(),true);
  saved=await http.request('/search/status');assert.deepEqual(saved.operations.search.order,['tavily','deepseek']);assert.equal(saved.available,true);assert.equal(saved.fetchAvailable,false,'configuring Search must not implicitly configure Fetch');assert.deepEqual(saved.operations.fetch.providers,[]);
  const beforeFetch=plain(saved.operations.fetch);
  await editor.ui.moveProvider('deepseek',-1,'search');assert.equal(await editor.ui.saveOrder('search'),true);saved=await http.request('/search/status');
  assert.deepEqual(saved.operations.search.order,['deepseek','tavily']);assert.deepEqual(saved.operations.fetch,beforeFetch);
  assert.equal(await editor.ui.removeProvider('deepseek','search'),true);
  assert.deepEqual((await http.request('/search/status')).operations.search.order,['tavily']);
  assert(editor.calls.every(call=>!call.body?.operation||call.body.operation==='search'));
  assert.equal(editor.events.filter(event=>event[0]==='error').length,0);
});

test('Search settings preserve an unsaved key on a real HTTP version conflict until explicit discard',async t=>{
  const http=await fixture(t),editor=await componentFixture(t,'components/SearchSettings.vue',{active:false},{request:http.request,globals:{URL}});
  await editor.ui.loadSearch();assert.equal(await editor.ui.addProvider('tavily','search'),true);
  editor.ui.draft.value.apiKey='retained-unsaved-fixture-key';editor.ui.draft.value.enabled=true;
  await http.request('/search/settings',{operation:'search',action:'update',provider:'tavily',apiKey:'other-local-fixture-key',enabled:false,expectedVersion:1},'PATCH');
  assert.equal(await editor.ui.saveSearch(),false);assert.equal(editor.ui.draft.value.apiKey,'retained-unsaved-fixture-key');assert.equal(editor.ui.draft.value.enabled,true);assert.equal(editor.ui.searchDirty.value,true);assert.ok(editor.ui.error.value);assert.equal(editor.ui.error.value.includes('retained-unsaved-fixture-key'),false);
  assert.ok(http.requests.some(request=>request.path==='/api/search/settings'&&request.status===409));
  const stored=await http.request('/search/status');assert.equal(stored.operations.search.providers[0].enabled,false);assert.equal(stored.operations.search.providers[0].hasApiKey,true);
  await editor.ui.loadSearch();assert.equal(editor.ui.draft.value.apiKey,'retained-unsaved-fixture-key');assert.equal(editor.ui.draft.value.enabled,true);assert.equal(editor.ui.versionChanged.value,true);
  editor.ui.discardDraft();assert.equal(editor.ui.draft.value.apiKey,'');assert.equal(editor.ui.draft.value.enabled,false);assert.equal(editor.ui.searchDirty.value,false);assert.equal(editor.ui.error.value,'');
  editor.ui.draft.value.enabled=true;assert.equal(await editor.ui.saveSearch(),true);assert.equal((await http.request('/search/status')).available,true);
});

test('the general runtime settings page opens the current Harness GUI through the runtime API',async t=>{
  const http=await fixture(t),opened=[];
  const editor=await componentFixture(t,'views/SettingsView.vue',{state:http.snapshot,runtime:{},active:true,navigationTab:'runtime'},{request:http.request,window:{open:(...args)=>opened.push(args)}});
  await editor.ui.gui();
  assert.equal(editor.ui.settingsTab.value,'runtime');
  assert.deepEqual(opened,[['http://127.0.0.1:43210/','_blank','noopener,noreferrer']]);
  assert(http.requests.some(entry=>entry.path==='/api/runtime/gui'&&entry.status===200));
  assert(!http.requests.some(entry=>entry.path.startsWith('/api/search/')));
});

test('image input declarations round-trip through ModelSettings and the provider registry over HTTP without starting a model',async t=>{
  const http=await fixture(t,{realRuntime:true}),editor=await componentFixture(t,'components/ModelSettings.vue',{active:false},{request:http.request,window:{crypto:{randomUUID:()=> 'image-declarations'}}});
  await editor.ui.load();editor.ui.addProvider();editor.ui.editor.value.name='Image declarations';editor.ui.editor.value.baseURL='https://example.invalid/v1';editor.ui.editor.value.apiKey='local-ui-image-model-fixture';editor.ui.editor.value.models=[{id:'primary',imageInput:true},{id:'vision',imageInput:true},{id:'text',imageInput:false}];
  assert.equal(await editor.ui.saveProvider(),true);let saved=(await http.request('/model-providers')).providers.find(provider=>provider.id==='provider-image-declarations');assert.deepEqual(saved.models.map(model=>model.id),['primary','vision','text']);assert.deepEqual(saved.models.filter(model=>model.imageInput).map(model=>model.id),['primary','vision']);assert.equal(saved.apiKey,undefined);assert.equal(saved.hasApiKey,true);assert.equal(editor.ui.editor.value.apiKey,'');assert.equal(editor.ui.editorDirty.value,false);
  editor.ui.editor.value.models.push({id:'primary',imageInput:false});assert.equal(await editor.ui.saveProvider(),false);assert.equal(editor.ui.editor.value.models.length,4);assert.equal(editor.ui.editorDirty.value,true);assert.match(editor.ui.error.value,/重复/);saved=(await http.request('/model-providers')).providers.find(provider=>provider.id==='provider-image-declarations');assert.equal(saved.models.length,3);
  assert.ok(http.requests.some(request=>request.path==='/api/model-providers/save'&&request.method==='POST'&&request.status>=400));editor.ui.editor.value.models.pop();editor.ui.editor.value.models.forEach(model=>model.imageInput=false);assert.equal(await editor.ui.saveProvider(),true);saved=(await http.request('/model-providers')).providers.find(provider=>provider.id==='provider-image-declarations');assert.equal(saved.models.some(model=>model.imageInput),false);assert.equal(editor.ui.editorDirty.value,false);assert.equal(editor.ui.editor.value.apiKey,'');
  const runtime=await http.request('/runtime/status');assert.equal(runtime.status,'stopped');
});

test('every Worker override from ModelSettings persists through HTTP and resolves in the single-call Client',async t=>{
  const http=await fixture(t);
  for(const id of ['default','override'])await http.request('/model-providers/save',{id,kind:'api-key',name:id,api:'openai-completions',baseURL:`https://${id}.invalid/v1`,apiKey:`fixture-${id}-key`,models:[{id:`${id}-model`,reasoningEfforts:['low','high']}]});
  const editor=await componentFixture(t,'components/ModelSettings.vue',{active:false},{request:http.request});await editor.ui.load();editor.ui.changeProvider('worker','default');editor.ui.changeEffort('worker','low');editor.ui.changeProvider('tone','default');editor.ui.changeEffort('tone','low');
  const engineSource=await readFile(new URL('../src/core/worker-engine.mjs',import.meta.url),'utf8');const writers=[...engineSource.match(/const WRITERS = new Set\(\[([^\]]+)\]/)[1].matchAll(/'([^']+)'/g)].map(match=>match[1]);const extras=[...engineSource.match(/const WORKERS = new Set\(\[\.\.\.WRITERS,([^\]]+)\]/)[1].matchAll(/'([^']+)'/g)].map(match=>match[1]);
  assert.deepEqual([...editor.ui.workers.map(worker=>worker.id)].sort(),[...writers,...extras.filter(id=>id!=='tone'),'person_profile_compression'].sort());
  for(const worker of editor.ui.workers){editor.ui.enableOverride(worker.id);editor.ui.changeProvider(worker.id,'override');editor.ui.changeEffort(worker.id,'high');}assert.equal(await editor.ui.saveAssignments(),true);
  const calls=[],registry=createProviderRegistry({dataDir:http.runtimeDataDir});
  const streamSimple=(model,context,options)=>{
    calls.push({model,context,options});
    return {result:async()=>({content:[{type:'text',text:'fixture-result'}],stopReason:'stop'})};
  };
  const client=createWorkerClientRequest({dataDir:http.runtimeDataDir,registry,getDependencies:async()=>({loadApi:async()=>({streamSimple})})});
  for(const worker of editor.ui.workers){await client.request({name:worker.id,messages:[{role:'user',content:'fixture'}]});assert.equal(calls.at(-1).model.id,'override-model',worker.id);assert.equal(calls.at(-1).options.apiKey,'fixture-override-key',worker.id);assert.equal(calls.at(-1).options.reasoning,'high',worker.id);}
  await client.request({name:'tone',messages:[{role:'user',content:'fixture'}]});assert.equal(calls.at(-1).model.id,'default-model');assert.equal(calls.at(-1).options.reasoning,'low');assert.equal(calls.length,editor.ui.workers.length+1);
  for(const worker of editor.ui.workers)editor.ui.setSelection(worker.id,null);assert.equal(await editor.ui.saveAssignments(),true);assert.deepEqual((await http.request('/model-providers')).assignments.workerOverrides,{});
  for(const worker of editor.ui.workers){await client.request({name:worker.id,messages:[{role:'user',content:'fixture'}]});assert.equal(calls.at(-1).model.id,'default-model',worker.id);assert.equal(calls.at(-1).options.reasoning,'low',worker.id);}
});
