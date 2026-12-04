import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,realpath} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
import {registryProviderRoute,registryProviderEnv,registryApiProfiles,registrySelectionRoute,installRegistryAdapters} from '../plugins/suna-dsh/registry-providers.mjs';
import {resolveRuntimeModelDependencies} from '../src/runtime/runtime-dependencies.mjs';

const providers=[{id:'api-a',kind:'api-key',name:'A',api:'openai-completions',baseURL:'https://a.invalid/v1',apiKey:'fixture-A',models:[{id:'shared',reasoningEfforts:['low','high'],imageInput:true}]},{id:'api-b',kind:'api-key',name:'B',api:'openai-completions',baseURL:'https://b.invalid/v1',apiKey:'fixture-B',models:[{id:'shared',imageInput:true}]},{id:'oauth',kind:'openai-auth',models:[{id:'oauth-a'},{id:'oauth-b'}]},{id:'dsh',kind:'dsh',models:[{id:'official::actual',upstreamProvider:'official',upstreamModel:'actual'}]}];
async function fixture(t,{temperatureFeature=true,networkBridge=null}={}){
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-provider-runtime-')),runtimeDir=path.join(root,'runtime'),dataDir=path.join(root,'data');
 async function file(name,value){const target=path.join(runtimeDir,name);await mkdir(path.dirname(target),{recursive:true});await writeFile(target,value);}
 await file('manifest.json',JSON.stringify({version:'fixture'}));
 const actualLock=createRequire(await realpath(new URL('../runtime/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js',import.meta.url))).resolve('@deepseek-ai/dsh-atomic-write');
 await file('node_modules/@deepseek-ai/dsh-atomic-write/package.json',JSON.stringify({name:'@deepseek-ai/dsh-atomic-write',type:'module',main:'index.mjs'}));
 await file('node_modules/@deepseek-ai/dsh-atomic-write/index.mjs',`export {withFileLock} from ${JSON.stringify(pathToFileURL(actualLock).href)};`);
 await file('node_modules/@deepseek-ai/dsh-base/package.json',JSON.stringify({name:'@deepseek-ai/dsh-base'}));
 await file('node_modules/@deepseek-ai/dsh-llm-pi-ai/package.json',JSON.stringify({name:'@deepseek-ai/dsh-llm-pi-ai',main:'index.js'}));
 await file('node_modules/@deepseek-ai/dsh-llm-pi-ai/index.js','');
 await file('node_modules/@deepseek-ai/dsh-llm/package.json',JSON.stringify({name:'@deepseek-ai/dsh-llm',main:'index.js'}));
 await file('node_modules/@deepseek-ai/dsh-llm/index.js','exports.isAgentLoopRequest=()=>false;');
 await file('node_modules/@earendil-works/pi-ai/package.json',JSON.stringify({name:'@earendil-works/pi-ai'}));
 await file('node_modules/@earendil-works/pi-ai/dist/providers/openai.js','');
 await file('node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js','');
 const capabilities=[...(temperatureFeature?['temperature-v1']:[]),...(networkBridge!==null?[
  'delegated-task-v1','task-model-step-limit-v1','delegated-workspace-tools-v1','harness-web-files-v1',
  'dsh-native-policy-v1','runtime-native-permissions-v2','scoped-development-v1','hook-owner-v1',
  ...(networkBridge?['development-network-v1']:[]),
 ]:[])];
 await file('node_modules/@deepseek-ai/dsh/lib/bin.js',`
 const http=require('node:http'),fs=require('node:fs'),path=require('node:path');let runs=0;
 const server=http.createServer(async(req,res)=>{res.setHeader('content-type','application/json');
 if(req.url==='/health')return res.end(JSON.stringify({ok:true,pluginVersion:'0.3.3',apiVersion:1,capabilities:${JSON.stringify(capabilities)} }));
 if(req.url==='/native-tools')return res.end(JSON.stringify({protocolVersion:1,catalogRevision:'fixture-catalog',tools:[{name:'bash',description:'Bash',schemaDigest:'fixture-schema',registered:true,available:true,enableAllowed:true}]}));
 if(req.url==='/openai-models')return res.end(JSON.stringify({providers:[{id:'openai',models:[{id:'oauth-a'}]}]}));
 if(req.url==='/openai-auth')return res.end(JSON.stringify({authorized:false}));
 if(req.url.startsWith('/model-info')){fs.writeFileSync(path.join(process.env.DSH_HOME,'last-capability.json'),JSON.stringify(Object.fromEntries(new URL(req.url,'http://localhost').searchParams)));return res.end(JSON.stringify({known:true,imageInput:true,inputModalities:['text','image']}));}
 if(req.url==='/runs'){let body='';for await(const data of req)body+=data;fs.writeFileSync(path.join(process.env.DSH_HOME,'last-request.json'),body);return res.end(JSON.stringify({id:'r'+(++runs)}));}
 if(req.url.startsWith('/runs/'))return res.end(JSON.stringify({status:'completed',events:[],sessionId:'fixture',text:'ok'}));
 res.end('{}');});server.listen(0,'127.0.0.1',()=>{fs.mkdirSync(path.dirname(process.env.SUNA_DSH_DISCOVERY),{recursive:true});
 fs.writeFileSync(path.join(process.env.DSH_HOME,'env-fixture.json'),JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([key])=>key.startsWith('SUNA_PROVIDER_')))));
 fs.writeFileSync(process.env.SUNA_DSH_DISCOVERY,JSON.stringify({endpoint:'http://127.0.0.1:'+server.address().port,token:'fixture-provider-token',pid:process.pid}));});
 `);
 let selected=0,effort='low',block,temperature;
 const registry={internalState:async()=>({providers,version:1}),resolve:async()=>{if(block)await block;return {provider:providers[selected],selection:{providerId:providers[selected].id,modelId:providers[selected].models[0].id,reasoningEffort:effort,...(temperature!==undefined?{temperature}:{})}};}};
 const runtime=createDshRuntime({dataDir,runtimeDir,nodePath:process.execPath,registry});
 t.after(async()=>{await runtime.close();await rm(root,{recursive:true,force:true});});
 return {runtime,registry,dataDir,select(index){selected=index;},setTemperature(value){temperature=value;},setBlock(value){block=value;},read:async name=>JSON.parse(await readFile(path.join(dataDir,'dsh-home',name),'utf8'))};
}

test('registry provider identity separates keys, keeps secrets out of patches, routes DSH compound model IDs',()=>{
 const profiles=registryApiProfiles(providers),a=registryProviderRoute(providers[0]),b=registryProviderRoute(providers[1]);
 assert.notEqual(a,b);assert.notEqual(registryProviderEnv(providers[0]),registryProviderEnv(providers[1]));
 assert.equal(JSON.stringify(profiles).includes('fixture-A'),false);assert.deepEqual(profiles[a].models[0].reasoningEfforts,{low:'low',high:'high'});
 assert.ok(profiles[a].retryPolicy.retryableCodes.includes('RATE_LIMIT'));
 assert.equal(registryApiProfiles([{...providers[0],baseURL:''}])[a].baseURL,'https://api.deepseek.com/v1');
 assert.equal(registrySelectionRoute({provider:{...providers[0],models:[{id:'shared',upstreamModel:'not-registered'}]},selection:{modelId:'shared'}}).model,'shared');
 assert.deepEqual(registrySelectionRoute({provider:providers[3],selection:{modelId:'official::actual',reasoningEffort:'high'}}),{provider:'official',model:'actual',reasoningEffort:'high'});
});
test('all API and OAuth models are registered once, independent image relays and keys survive switching selection',async t=>{
 const f=await fixture(t);await f.runtime.start();
 const patch=await f.read('profiles/suna/suna-base.patch.json'),env=await f.read('env-fixture.json');
 assert.equal(patch.some(p=>p.id==='llm-pi-ai'),false);assert.equal(patch.filter(p=>p.id==='suna-bridge').length,1);
 assert.ok(patch.some(p=>p.id==='compaction-basic'&&p.disabled===false));assert.equal(JSON.stringify(patch).includes('fixture-A'),false);assert.equal(JSON.stringify(patch).includes('fixture-B'),false);
 assert.equal(env[registryProviderEnv(providers[0])],'fixture-A');assert.equal(env[registryProviderEnv(providers[1])],'fixture-B');
 const oauth=patch.find(p=>p.config?.modelProviders).config.modelProviders;assert.deepEqual(oauth.models,['oauth-a','oauth-b']);assert.match(oauth.ephemeral.endpoint,/^http:\/\/127\.0\.0\.1:/);assert.equal(oauth.ephemeral.tokenEnv,'SUNA_OPENAI_IMAGE_TOKEN');assert.equal(JSON.stringify(oauth).includes('token\"'),false);
 const relays=patch.find(p=>p.config?.ephemeralProviders).config.ephemeralProviders;assert.equal(relays.length,2);assert.notEqual(relays[0].endpoint,relays[1].endpoint);assert.notEqual(env[relays[0].tokenEnv],env[relays[1].tokenEnv]);
 await f.runtime.getModelCapabilities({provider:'old-prompt-provider',model:'old-prompt-model'});assert.deepEqual(await f.read('last-capability.json'),{provider:registryProviderRoute(providers[0]),model:'shared'});
 const connection=await f.read('suna-bridge/connection.json');
 await f.runtime.run({contextId:'first',input:'hello',provider:'stale-provider',model:'stale-model',reasoningEffort:'high'});assert.equal((await f.read('last-request.json')).provider,relays[0].provider);assert.equal((await f.read('last-request.json')).reasoningEffort,'low');
 f.select(1);await f.runtime.run({contextId:'second',input:'hello'});assert.equal((await f.read('last-request.json')).provider,relays[1].provider);
 assert.equal((await f.read('suna-bridge/connection.json')).pid,connection.pid);
 assert.equal((await f.runtime.modelCatalog('openai-auth')).providers[0].models[0].id,'oauth-a');
 assert.equal((await f.runtime.getModelConfig()).providerId,'api-b');assert.equal((await f.runtime.health()).modelConfigured,true);
 f.select(2);assert.equal((await f.runtime.getModelCapabilities()).ephemeralTransport,true);await f.runtime.run({contextId:'oauth',input:'hello'});const nativeRequest=await f.read('last-request.json');assert.equal(nativeRequest.provider,'suna-openai');assert.equal(nativeRequest.model,'oauth-a');assert.match(nativeRequest.imageLeaseId,/^[a-f0-9]{64}$/);
 f.select(3);await f.runtime.run({contextId:'dsh',input:'hello'});const request=await f.read('last-request.json');assert.equal(request.provider,'official');assert.equal(request.model,'actual');
});
test('independent registry adapter resolves all custom models through actual SDK and exposes declared thinking efforts',async()=>{
 const dependencies=await resolveRuntimeModelDependencies(path.resolve('runtime/dsh'));let adapter,routes;
 await installRegistryAdapters({llm:{registerAdapter(ids,value){routes=ids;adapter=value;}}},{...dependencies,providers:registryApiProfiles(providers)});
 assert.deepEqual(routes,providers.slice(0,2).map(registryProviderRoute));
 const info=await adapter.resolveModel(routes[0],'shared');assert.equal(info.id,'shared');assert.deepEqual(info.inputModalities,['text','image']);
 assert.deepEqual(info.reasoning.efforts.map(e=>e.id),['low','high']);
});
test('managed local runtime forwards only a guarded scoped development network bit to an updated bridge',async t=>{
  const f=await fixture(t,{networkBridge:true});
  await f.runtime.start();
  const initial=await f.runtime.getNativeTools();
  await f.runtime.setNativeTools({expectedVersion:initial.version,targetId:initial.targetId,generation:initial.generation,
    catalogRevision:initial.catalogRevision,changes:[{id:'native:bash',enabled:true}]});
  const signal=new AbortController();
  const request={contextId:'controlled-project',input:'fixture',testMode:true,delegatedTask:true,scopedDevelopment:true,
    workspace:f.dataDir,runtimeNative:{confirmed:true,signal:signal.signal}};
  await f.runtime.run({...request,developmentNetwork:true,assertDevelopmentNetwork:()=>true});
  const sent=await f.read('last-request.json');
  assert.equal(sent.scopedDevelopment,true);
  assert.equal(sent.developmentNetwork,true);
  assert.equal(sent.assertDevelopmentNetwork,undefined);
  assert.equal(sent.hostFilesystemAuthority,undefined);
  assert.equal(await f.runtime.developmentNetworkAvailable(),true);
  assert.ok(sent.nativeTools.allow.includes('bash'));
  for(const extra of [
    {developmentNetwork:true},
    {developmentNetwork:true,assertDevelopmentNetwork:()=>true,workspaceOnly:true},
    {developmentNetwork:true,assertDevelopmentNetwork:()=>true,scopedDevelopment:false},
    {developmentNetwork:true,assertDevelopmentNetwork:()=>true,inputSource:{kind:'suna-event-message',subKind:'hook-message'}},
  ]){
    await assert.rejects(f.runtime.run({...request,...extra}),{code:'RUNTIME_PERMISSION_UNAVAILABLE'});
  }
  await assert.rejects(f.runtime.run({...request,developmentNetwork:true,assertDevelopmentNetwork:()=>false}),
    {code:'TASK_PROJECT_DENIED'});
  await assert.rejects(f.runtime.run({...request,developmentNetwork:true,assertDevelopmentNetwork:async()=>true}),
    {code:'TASK_PROJECT_DENIED'});
  await f.runtime.run(request);
  const local=await f.read('last-request.json');
  assert.equal(local.scopedDevelopment,true);
  assert.equal(local.developmentNetwork,undefined);
});
test('older managed local bridge downgrades a valid network claim while keeping its local scope',async t=>{
  const f=await fixture(t,{networkBridge:false});
  await f.runtime.start();
  const initial=await f.runtime.getNativeTools();
  await f.runtime.setNativeTools({expectedVersion:initial.version,targetId:initial.targetId,generation:initial.generation,
    catalogRevision:initial.catalogRevision,changes:[{id:'native:bash',enabled:true}]});
  const request={contextId:'old-local-bridge',input:'fixture',testMode:true,delegatedTask:true,scopedDevelopment:true,
    workspace:f.dataDir,runtimeNative:{confirmed:true,signal:new AbortController().signal}};
  assert.equal(await f.runtime.developmentNetworkAvailable(),false);
  await f.runtime.run({...request,developmentNetwork:true,assertDevelopmentNetwork:()=>true});
  const sent=await f.read('last-request.json');
  assert.equal(sent.scopedDevelopment,true);
  assert.equal(sent.developmentNetwork,undefined);
  await assert.rejects(f.runtime.run({...request,developmentNetwork:true,assertDevelopmentNetwork:()=>false}),
    {code:'TASK_PROJECT_DENIED'});
});
test('provider configuration enters its guard before awaiting and rejects already-starting runs without saving',async t=>{
 const f=await fixture(t);await f.runtime.start();let release,entered;
 const gate=new Promise(resolve=>{release=resolve;});const began=new Promise(resolve=>{entered=resolve;});
 const save=f.runtime.configureModelProviders(async()=>{entered();await gate;return 'saved';});await began;
 await assert.rejects(f.runtime.run({contextId:'during-save',input:'hello'}),{code:'MODEL_PROVIDERS_BUSY'});
 await assert.rejects(f.runtime.refreshModelProviders(),{code:'MODEL_PROVIDERS_BUSY'});release();assert.equal(await save,'saved');
 let unblock;f.setBlock(new Promise(resolve=>{unblock=resolve;}));
 const run=f.runtime.run({contextId:'starting',input:'hello'});let saves=0;
 await assert.rejects(f.runtime.configureModelProviders(async()=>{saves++;}),{code:'MODEL_PROVIDERS_BUSY'});assert.equal(saves,0);
 unblock();f.setBlock(null);await run;
});


test('registry temperature is authoritative, preserves zero in bridge requests and default omits it',async t=>{
 const f=await fixture(t);
 for(const temperature of [0,0.7,undefined]){
  f.setTemperature(temperature);await f.runtime.run({contextId:'temperature-'+String(temperature),input:'synthetic input',temperature:1.9});
  const payload=await f.read('last-request.json');assert.equal(payload.temperature,temperature);assert.equal(Object.hasOwn(payload,'temperature'),temperature!==undefined);
  const deployed=await f.read('profiles/suna/node_modules/@suna/dsh-bridge/package.json');assert.equal(deployed.version,JSON.parse(await readFile(new URL('../plugins/suna-dsh/package.json',import.meta.url),'utf8')).version);for(const file of ['model-temperature.mjs','run-temperature.mjs'])assert.ok(deployed.files.includes(file));
 }
});
test('explicit temperature rejects an old bridge and unsupported native/OAuth without creating a run',async t=>{
 const f=await fixture(t,{temperatureFeature:false});f.setTemperature(0);
 await assert.rejects(f.runtime.run({contextId:'old-bridge-temp',input:'synthetic'}),{code:'MODEL_TEMPERATURE_BRIDGE_UNSUPPORTED'});
 await assert.rejects(f.read('last-request.json'),{code:'ENOENT'});
 for(const provider of [2,3]){f.select(provider);await assert.rejects(f.runtime.run({contextId:'unsupported-'+provider,input:'synthetic'}),{code:'MODEL_TEMPERATURE_UNSUPPORTED'});}
 f.setTemperature(undefined);await f.runtime.run({contextId:'default-old-bridge',input:'synthetic'});assert.equal(Object.hasOwn(await f.read('last-request.json'),'temperature'),false);
});

test('managed Runtime rebuild keeps official profile dependencies/config and supplies its separate base CLI overlay',async t=>{
 const f=await fixture(t);await f.runtime.start();const directory=path.join(f.dataDir,'dsh-home/profiles/suna');const metadata=JSON.parse(await readFile(path.join(directory,'package.json'),'utf8'));metadata.dependencies['fixture-user-plugin']='1.0.0';metadata.dsh.profile.bundles.push('fixture-user-plugin');await writeFile(path.join(directory,'package.json'),JSON.stringify(metadata));const raw='# latest official editor configuration\n- id: fixture-user-plugin\n  config:\n    token: synthetic-private-token\n';await writeFile(path.join(directory,'cordis.patch.yml'),raw);await f.runtime.stop();await f.runtime.start();assert.equal(await readFile(path.join(directory,'cordis.patch.yml'),'utf8'),raw);const saved=JSON.parse(await readFile(path.join(directory,'package.json'),'utf8'));assert.equal(saved.dependencies['fixture-user-plugin'],'1.0.0');assert(saved.dsh.profile.bundles.includes('fixture-user-plugin'));assert.equal(saved.sunaManagedProfile,1);const base=await f.read('profiles/suna/suna-base.patch.json');assert(base.some(row=>row.id==='hmr'&&row.disabled===true));assert(base.some(row=>row.id==='suna-bridge'));
});
