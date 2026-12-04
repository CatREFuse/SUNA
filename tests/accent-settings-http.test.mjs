import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import {DatabaseSync} from 'node:sqlite';
import {createBookServer} from '../src/server.mjs';
import {createBookService} from '../src/core/book-service.mjs';
import {componentFixture} from './vue-setup-fixture.mjs';

async function fixture(t,{legacyMode='missing'}={}){
 const directory=await mkdtemp(path.join(tmpdir(),'suna-accent-http-')),dataDir=path.join(directory,'data');
 let server,modelCalls=0;
 t.after(async()=>{await server?.close();await rm(directory,{recursive:true,force:true});});
 // Prepare actual old persisted data, not a handcrafted HTTP response.
 const bookDir=path.join(dataDir,'book');
 const seed=createBookService({dataDir:bookDir,testMode:true});seed.setSettings({theme:'light',appearance:{transparency:23,blur:'off'}});await seed.close();
 const db=new DatabaseSync(path.join(bookDir,'book.sqlite'));
 try{const row=db.prepare("SELECT payload FROM entities WHERE kind='settings' AND id='app'").get(),payload=JSON.parse(row.payload);delete payload.accentColor;if(legacyMode==='missing')delete payload.accentTextMode;else payload.accentTextMode=legacyMode;db.prepare("UPDATE entities SET payload=? WHERE kind='settings' AND id='app'").run(JSON.stringify(payload));}finally{db.close();}
 const runtime={async health(){return {ok:false,status:'stopped',mode:'bundled',modelConfigured:false};},async stop(){},async run(){modelCalls++;throw new Error('Accent HTTP tests must never invoke a model');}};
 server=await createBookServer({projectRoot:directory,dataDir,port:0,runtime});
 const source=await readFile(new URL('../src/ui/api.ts',import.meta.url),'utf8');
 const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const requests=[];
 function client(){
  const module={exports:{}};
  vm.runInNewContext(compiled,{module,exports:module.exports,fetch:async(url,options)=>{const response=await fetch(new URL(url,server.url),options);requests.push({path:url,method:options.method,status:response.status});return response;},Blob,URL,JSON,setTimeout,btoa},{filename:'actual-accent-ui-api.cjs'});
  return module.exports.request;
 }
 return {request:client(),client,requests,modelCalls:()=>modelCalls,storedSettings:()=>{const db=new DatabaseSync(path.join(bookDir,'book.sqlite'),{readOnly:true});try{return db.prepare("SELECT payload,version FROM entities WHERE kind='settings' AND id='app'").get();}finally{db.close();}}};
}

test('actual appearance editor persists accent through UI CSRF and HTTP; legacy projection, invalid values and stale CAS stay safe',async t=>{
 const http=await fixture(t),initial=await http.request('/snapshot'),initialSettings=await http.request('/settings');
 assert.equal(initial.settings.accentColor,'#38bdf8');assert.equal(initialSettings.accentColor,'#38bdf8');assert.deepEqual(initialSettings.appearance,{transparency:23,blur:'off'});assert.equal(initialSettings.theme,'light');
 const editor=await componentFixture(t,'views/SettingsView.vue',{state:initial,runtime:{mode:'bundled'},active:false},{request:http.request});
 editor.ui.appearanceForm.value={transparency:72,blur:'system',accentColor:'#A855F7',accentTextMode:'auto'};
 assert.equal(await editor.ui.saveAppearance(),true);
 assert.deepEqual(editor.calls.find(call=>call.method==='PATCH').body,{appearance:{transparency:72,blur:'system'},accentColor:'#a855f7',accentTextMode:'auto',expectedVersion:initialSettings.version});
 assert.equal(editor.ui.appearanceForm.value.accentColor,'#a855f7');assert.equal(editor.ui.appearanceDirty.value,false);
 // A separate client has no original module state or cached CSRF token.
 const independent=http.client(),saved=await independent('/settings'),snapshot=await independent('/snapshot');
 assert.equal(saved.accentColor,'#a855f7');assert.equal(snapshot.settings.accentColor,'#a855f7');assert.deepEqual(saved.appearance,{transparency:72,blur:'system'});assert.deepEqual(snapshot.settings,saved);assert.equal(saved.version,initialSettings.version+1);assert.equal(saved.theme,'light');
 assert.ok(http.requests.some(call=>call.path==='/api/settings'&&call.method==='PATCH'&&call.status===403),'first UI write negotiates CSRF');
 assert.ok(http.requests.some(call=>call.path==='/api/bootstrap'&&call.status===200));
 assert.ok(http.requests.some(call=>call.path==='/api/settings'&&call.method==='PATCH'&&call.status===200));
 editor.ui.appearanceForm.value.accentColor='#bad';editor.ui.appearanceForm.value.transparency=12;
 assert.equal(await editor.ui.saveAppearance(),false);assert.ok(editor.ui.appearanceError.value);assert.equal(editor.ui.appearanceForm.value.accentColor,'#bad');assert.equal(editor.ui.appearanceDirty.value,true);assert.equal(editor.ui.appearanceVersion.value,saved.version);
 await assert.rejects(independent('/settings',{appearance:{transparency:12,blur:'system'},accentColor:'#bad',expectedVersion:saved.version},'PATCH'),error=>error.status===400);
 assert.deepEqual(await independent('/settings'),saved);assert.deepEqual((await independent('/snapshot')).settings,saved);
 const stale=await componentFixture(t,'views/SettingsView.vue',{state:initial,runtime:{mode:'bundled'},active:false},{request:independent});
 stale.ui.appearanceForm.value.accentColor='#22c55e';stale.ui.appearanceForm.value.transparency=89;
 assert.equal(await stale.ui.saveAppearance(),false);assert.ok(stale.ui.appearanceError.value);assert.equal(stale.ui.appearanceForm.value.accentColor,'#22c55e');assert.equal(stale.ui.appearanceForm.value.transparency,89);assert.equal(stale.ui.appearanceVersion.value,initialSettings.version);assert.equal(stale.ui.appearanceDirty.value,true);
 assert.deepEqual(await http.request('/settings'),saved);assert.deepEqual((await http.request('/snapshot')).settings,saved);
 assert.ok(http.requests.some(call=>call.path==='/api/settings'&&call.status===400));assert.ok(http.requests.some(call=>call.path==='/api/settings'&&call.status===409));assert.equal(http.modelCalls(),0);
});

test('real HTTP conflict recovery requires a read, explicit field rebase, and a separate new-CAS save',async t=>{
 const http=await fixture(t),initial=await http.request('/snapshot'),peer=http.client();
 const editor=await componentFixture(t,'views/SettingsView.vue',{state:initial,runtime:{mode:'bundled'},active:false},{request:http.request});
 editor.ui.appearanceForm.value.accentColor='#22c55e';
 const baseline=editor.ui.appearanceBaseline.value,version=editor.ui.appearanceVersion.value;
 const changed=await peer('/settings',{theme:'dark',appearance:{transparency:61,blur:'system'},expectedVersion:initial.settings.version},'PATCH');
 assert.equal(changed.version,version+1);
 assert.equal(await editor.ui.saveAppearance(),false);assert.ok(editor.ui.appearanceError.value);assert.equal(editor.ui.appearanceForm.value.accentColor,'#22c55e');assert.equal(editor.ui.appearanceVersion.value,version);assert.equal(editor.ui.appearanceBaseline.value,baseline);
 assert.ok(http.requests.some(call=>call.path==='/api/settings'&&call.status===409));
 const beforeReadWrites=http.requests.filter(call=>call.path==='/api/settings'&&call.method==='PATCH').length;
 assert.equal(await editor.ui.reloadAppearance(),true);
 assert.equal(editor.calls.at(-1).url,'/settings');assert.equal(editor.calls.at(-1).body,undefined);
 assert.equal(editor.props.state.settings.version,version,'the test must not replace props to bypass the explicit GET');
 assert.equal(editor.ui.appearanceVersion.value,version);assert.equal(editor.ui.appearanceBaseline.value,baseline);
 assert.deepEqual(JSON.parse(JSON.stringify(editor.ui.appearanceForm.value)),{transparency:23,blur:'off',accentColor:'#22c55e',accentTextMode:'auto'});
 assert.equal(http.requests.filter(call=>call.path==='/api/settings'&&call.method==='PATCH').length,beforeReadWrites);
 assert.equal(editor.ui.keepAppearanceWithLatestVersion(),true);
 assert.deepEqual(JSON.parse(JSON.stringify(editor.ui.appearanceForm.value)),{transparency:61,blur:'system',accentColor:'#22c55e',accentTextMode:'auto'});assert.equal(editor.ui.appearanceVersion.value,changed.version);assert.equal(editor.ui.appearanceDirty.value,true);
 assert.equal(http.requests.filter(call=>call.path==='/api/settings'&&call.method==='PATCH').length,beforeReadWrites,'explicit rebase remains read-only');
 assert.equal(await editor.ui.saveAppearance(),true);
 const writes=editor.calls.filter(call=>call.method==='PATCH');assert.equal(writes.length,2);assert.equal(writes[0].body.expectedVersion,version);assert.deepEqual(writes[1].body,{appearance:{transparency:61,blur:'system'},accentColor:'#22c55e',accentTextMode:'auto',expectedVersion:changed.version});
 const independent=http.client(),stored=await independent('/settings'),snapshot=await independent('/snapshot');
 assert.equal(stored.version,changed.version+1);assert.equal(stored.theme,'dark');assert.equal(stored.accentColor,'#22c55e');assert.deepEqual(stored.appearance,{transparency:61,blur:'system'});assert.deepEqual(snapshot.settings,stored);assert.equal(editor.ui.appearanceDirty.value,false);assert.equal(http.modelCalls(),0);
});

test('accent text mode seeds auto and old missing or invalid stored values project auto without migration writes',async t=>{
 const directory=await mkdtemp(path.join(tmpdir(),'suna-accent-mode-seed-'));let seed;
 try{seed=createBookService({dataDir:directory,testMode:true});assert.equal(seed.snapshot().settings.accentTextMode,'auto');const db=new DatabaseSync(path.join(directory,'book.sqlite'),{readOnly:true});try{assert.equal(JSON.parse(db.prepare("SELECT payload FROM entities WHERE kind='settings' AND id='app'").get().payload).accentTextMode,'auto');}finally{db.close();}}finally{await seed?.close();await rm(directory,{recursive:true,force:true});}
 for(const legacyMode of ['missing','unexpected',null,42]){
  const http=await fixture(t,{legacyMode}),before=http.storedSettings();
  assert.equal((await http.request('/settings')).accentTextMode,'auto');assert.equal((await http.request('/snapshot')).settings.accentTextMode,'auto');
  assert.deepEqual(http.storedSettings(),before,'GET must not migrate or rewrite the old settings payload/version');assert.equal(http.modelCalls(),0);
 }
});

test('accent text mode HTTP accepts exactly auto dark light and rejects invalid or stale CAS without changing other settings',async t=>{
 const http=await fixture(t),initial=await http.request('/settings');let current=initial;
 for(const accentTextMode of ['dark','light','auto']){
  const saved=await http.request('/settings',{accentTextMode,expectedVersion:current.version},'PATCH');
  assert.equal(saved.accentTextMode,accentTextMode);assert.equal(saved.version,current.version+1);assert.deepEqual(saved.appearance,initial.appearance);assert.equal(saved.accentColor,initial.accentColor);assert.equal(saved.theme,initial.theme);
  assert.deepEqual((await http.request('/snapshot')).settings,saved);assert.equal(JSON.parse(http.storedSettings().payload).accentTextMode,accentTextMode);current=saved;
 }
 const before=http.storedSettings();
 for(const accentTextMode of [null,'','AUTO','Dark',' dark','light ',false,0,[],{}]){
  await assert.rejects(http.request('/settings',{accentTextMode,theme:'dark',appearance:{transparency:99,blur:'system'},expectedVersion:current.version},'PATCH'),error=>error.status===400);
  assert.deepEqual(http.storedSettings(),before);assert.deepEqual(await http.request('/settings'),current);
 }
 await assert.rejects(http.request('/settings',{accentTextMode:'dark',appearance:{transparency:99,blur:'system'},expectedVersion:initial.version},'PATCH'),error=>error.status===409);
 assert.deepEqual(http.storedSettings(),before);assert.deepEqual((await http.request('/snapshot')).settings,current);assert.equal(http.modelCalls(),0);
});
