import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createProviderRegistry} from '../src/models/provider-registry.mjs';

const selected=temperature=>({providerId:'fixture',modelId:'fixture-model',reasoningEffort:'',...(temperature===undefined?{}:{temperature})});
async function fixture(t){
 const dataDir=await mkdtemp(path.join(tmpdir(),'suna-temperature-registry-')),registry=createProviderRegistry({dataDir}),file=path.join(dataDir,'model-providers.json');
 t.after(()=>rm(dataDir,{recursive:true,force:true}));
 await registry.saveProvider({id:'fixture',name:'Fixture API',kind:'api-key',api:'openai-completions',baseURL:'https://example.invalid/v1',apiKey:'fixture-only',models:[{id:'fixture-model'}]});
 return {dataDir,registry,file};
}
test('optional assignment temperature persists independently for all model uses, resolves zero, and survives reopen',async t=>{
 const f=await fixture(t),before=await f.registry.publicState();
 const state=await f.registry.saveAssignments({expectedVersion:before.version,assignments:{conversation:selected(0),tone:selected(0.25),worker:selected(2),groupScheduler:selected(1.5),workerOverrides:{diary:selected(0.75)}}});
 assert.equal(state.capabilities.temperatureV1,true);assert.equal(state.version,before.version+1);
 const reopened=createProviderRegistry({dataDir:f.dataDir});
 for(const [use,name,value] of [['conversation',undefined,0],['tone',undefined,0.25],['worker',undefined,2],['groupScheduler',undefined,1.5],['worker','diary',0.75],['worker','dream',2]])assert.equal((await reopened.resolve(use,name)).selection.temperature,value);
 assert.equal((await reopened.publicState()).assignments.conversation.temperature,0);assert.ok(!JSON.stringify(state).includes('fixture-only'));
});
test('null clears only the temperature override; absence retains provider defaults and normal assignment inheritance',async t=>{
 const f=await fixture(t);await f.registry.saveAssignments({worker:selected(0),groupScheduler:selected(1),workerOverrides:{diary:selected(1.5)}});
 const state=await f.registry.saveAssignments({assignments:{groupScheduler:null,workerOverrides:{diary:selected(null)}}});
 assert.equal((await f.registry.resolve('groupScheduler')).selection.temperature,0);assert.equal(Object.hasOwn(state.assignments.workerOverrides.diary,'temperature'),false);assert.equal(Object.hasOwn((await f.registry.resolve('worker','diary')).selection,'temperature'),false);
 await f.registry.saveAssignments({worker:selected(null),workerOverrides:{diary:null}});
 assert.equal(Object.hasOwn((await f.registry.resolve('worker','diary')).selection,'temperature'),false);assert.equal(Object.hasOwn(JSON.parse(await readFile(f.file,'utf8')).assignments.worker,'temperature'),false);
});
test('invalid temperatures reject every assignment scope atomically including nonfinite numbers without corrupting saved configuration',async t=>{
 const f=await fixture(t);await f.registry.saveAssignments({worker:selected(0.5)});const before=await readFile(f.file,'utf8'),version=(await f.registry.publicState()).version;
 for(const temperature of [-0.01,2.01,NaN,Infinity,-Infinity,'0','',false,[],{},2n])for(const use of ['conversation','tone','worker','groupScheduler','diary']){
  const assignments=use==='diary'?{workerOverrides:{diary:selected(temperature)}}:{[use]:selected(temperature)};
  await assert.rejects(f.registry.saveAssignments({expectedVersion:version,assignments}),{code:'PROVIDER_CONFIG_INVALID'});assert.equal(await readFile(f.file,'utf8'),before);
 }
});
test('temperature mutations honor cross-instance CAS and stale drafts cannot overwrite accepted values',async t=>{
 const f=await fixture(t),other=createProviderRegistry({dataDir:f.dataDir}),version=(await f.registry.publicState()).version;
 const outcomes=await Promise.allSettled([f.registry.saveAssignments({expectedVersion:version,worker:selected(0)}),other.saveAssignments({expectedVersion:version,worker:selected(2)})]);
 assert.equal(outcomes.filter(r=>r.status==='fulfilled').length,1);assert.equal(outcomes.find(r=>r.status==='rejected').reason.code,'PROVIDER_VERSION_CONFLICT');
 const before=await readFile(f.file,'utf8');await assert.rejects(f.registry.saveAssignments({expectedVersion:version,worker:selected(1)}),{code:'PROVIDER_VERSION_CONFLICT'});assert.equal(await readFile(f.file,'utf8'),before);
});
test('old selection fields remain readable without temperature, stored illegal temperature fails closed without rewrite',async t=>{
 const f=await fixture(t);await f.registry.saveAssignments({worker:{...selected(),unknownOldField:'ignored'}});let bytes=await readFile(f.file,'utf8'),state=JSON.parse(bytes);state.assignments.worker.legacyUnknown={kept:'on disk'};await writeFile(f.file,JSON.stringify(state));bytes=await readFile(f.file,'utf8');
 assert.equal(Object.hasOwn((await f.registry.publicState()).assignments.worker,'temperature'),false);assert.equal(await readFile(f.file,'utf8'),bytes);
 state.assignments.worker.temperature='bad';await writeFile(f.file,JSON.stringify(state));bytes=await readFile(f.file,'utf8');await assert.rejects(f.registry.publicState(),{code:'PROVIDER_CONFIG_INVALID'});assert.equal(await readFile(f.file,'utf8'),bytes);
});

test('registry rejects explicit unsupported transport or reasoning temperatures but permits default and null corrections',async t=>{
 const f=await fixture(t);
 for(const kind of ['openai-auth','dsh']){
  await f.registry.saveProvider({id:kind,kind,name:kind,models:[{id:'fixture-model',temperatureSupported:true,...(kind==='dsh'?{upstreamProvider:'native',upstreamModel:'fixture-model'}:{})}]});
  const selection={...selected(0),providerId:kind};
  const before=await readFile(f.file,'utf8');await assert.rejects(f.registry.saveAssignments({worker:selection}),{code:'MODEL_TEMPERATURE_UNSUPPORTED'});assert.equal(await readFile(f.file,'utf8'),before);
  await f.registry.saveAssignments({worker:{...selection,temperature:null}});assert.equal(Object.hasOwn((await f.registry.resolve('worker')).selection,'temperature'),false);
 }
 await f.registry.saveProvider({id:'fixture',api:'anthropic-messages',models:[{id:'fixture-model',reasoningEfforts:['','off','high']}]});
 for(const selection of [selected(1.01),{...selected(0),reasoningEffort:'high'}]){const before=await readFile(f.file,'utf8');await assert.rejects(f.registry.saveAssignments({worker:selection}),{code:'MODEL_TEMPERATURE_UNSUPPORTED'});assert.equal(await readFile(f.file,'utf8'),before);}
 assert.equal((await f.registry.saveAssignments({worker:{...selected(1),reasoningEffort:'off'}})).assignments.worker.temperature,1);
});
test('temperature capability metadata is safely projected and catalog revocation blocks execution without erasing saved assignments',async t=>{
 const f=await fixture(t);await f.registry.saveAssignments({worker:selected(0)});
 const state=await f.registry.updateCatalog('fixture',[{id:'fixture-model',temperatureSupported:false,compat:{supportsTemperature:false,supportsMidConvoEffort:true,untrustedHeader:'must-not-leak'}}]);
 const model=state.providers.find(p=>p.id==='fixture').models[0];assert.equal(model.temperatureSupported,false);assert.deepEqual(model.compat,{supportsTemperature:false,supportsMidConvoEffort:true});assert.equal(state.assignments.worker.temperature,0);
 await assert.rejects(f.registry.resolve('worker'),{code:'MODEL_TEMPERATURE_UNSUPPORTED'});let before=await readFile(f.file,'utf8');await assert.rejects(f.registry.saveAssignments({worker:selected(0)}),{code:'MODEL_TEMPERATURE_UNSUPPORTED'});assert.equal(await readFile(f.file,'utf8'),before);
 await f.registry.saveAssignments({worker:selected(null)});assert.equal(Object.hasOwn((await f.registry.resolve('worker')).selection,'temperature'),false);
 before=await readFile(f.file,'utf8');
 for(const metadata of [{temperatureSupported:'yes'},{compat:null},{compat:{supportsTemperature:0}},{compat:{supportsMidConvoEffort:'true'}}]){await assert.rejects(f.registry.saveProvider({id:'fixture',models:[{id:'fixture-model',...metadata}]}),{code:'PROVIDER_CONFIG_INVALID'});assert.equal(await readFile(f.file,'utf8'),before);}
});
