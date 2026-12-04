import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {readDshClientModelConfig} from '../src/client/dsh-provider-config.mjs';
import {createWorkerClientRequest} from '../src/client/worker-request.mjs';

async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-dsh-client-config-')),home=path.join(root,'home'),cwd=path.join(root,'work'),profile=path.join(home,'profiles/suna');
 await mkdir(profile,{recursive:true});await mkdir(cwd);t.after(()=>rm(root,{recursive:true,force:true}));
 const settings={runtimeDir:path.resolve('runtime/dsh'),home,cwd};
 return {home,cwd,profile,settings,async write(relative,value){const target=path.join(root,relative);await mkdir(path.dirname(target),{recursive:true});await writeFile(target,typeof value==='string'?value:JSON.stringify(value));},read:options=>readDshClientModelConfig({...settings,...options})};
}
test('native DSH DeepSeek key is read without starting DSH or changing credentials, managed refs outrank env',async t=>{
 const f=await fixture(t);await f.write('home/.credentials.yaml',{version:1,refs:{DEEPSEEK_API_KEY:'managed-key'}});
 await f.write('work/.env','DEEPSEEK_API_KEY=work-key');await f.write('home/.env','DEEPSEEK_API_KEY=home-key');
 const before=await readFile(path.join(f.home,'.credentials.yaml'),'utf8');
 const config=await f.read({provider:'deepseek-official',model:'deepseek-flash',env:{DEEPSEEK_API_KEY:'env-key'}});
 assert.equal(config.apiKey,'managed-key');assert.equal(config.api,'anthropic-messages');assert.equal(config.baseURL,'https://api.deepseek.com/anthropic');assert.equal(config.nativeDeepSeek,true);
 assert.deepEqual(config.models[0].reasoningEfforts,['off','low','high','max']);assert.equal(await readFile(path.join(f.home,'.credentials.yaml'),'utf8'),before);
 await f.write('home/.credentials.yaml',{version:1});assert.equal((await f.read({provider:'deepseek-official',model:'deepseek-flash',env:{DEEPSEEK_API_KEY:'env-key'}})).apiKey,'env-key');
 assert.equal((await f.read({provider:'deepseek-official',model:'deepseek-flash'})).apiKey,'work-key');
});
test('DSH home provider row overrides profile row; custom pi-ai API keys never cross providers',async t=>{
 const f=await fixture(t);const definition={api:'openai-completions',baseURL:'https://chosen.invalid/v1',apiKeyEnv:'CHOSEN_KEY',models:[{id:'selected',reasoningEfforts:{off:null,low:'low',high:'high'}}]};
 await f.write('home/profiles/suna/cordis.patch.yml',[{id:'llm-pi-ai',config:{providers:{chosen:{...definition,baseURL:'https://old.invalid/v1'}}}}]);
 await f.write('home/cordis.patch.yml',[{id:'llm-pi-ai',config:{providers:{chosen:definition}}}]);
 await f.write('home/.credentials.yaml',{version:1,refs:{CHOSEN_KEY:'chosen-only',UNRELATED_KEY:'unrelated'}});
 const config=await f.read({provider:'chosen',model:'selected'});assert.equal(config.baseURL,definition.baseURL);assert.equal(config.apiKey,'chosen-only');assert.equal(config.modelDescriptor.thinkingLevelMap.high,'high');assert.equal(config.modelDescriptor.thinkingLevelMap.max,null);
 await assert.rejects(f.read({provider:'not-chosen',model:'selected'}),{code:'WORKER_CLIENT_DSH_CONFIG'});
 await assert.rejects(f.read({provider:'chosen',model:'not-selected'}),{code:'WORKER_CLIENT_DSH_CONFIG'});
});
test('DSH OAuth and account grants fail explicitly without refreshing, copying or treating tokens as keys',async t=>{
 const f=await fixture(t);await f.write('home/profiles/suna/cordis.patch.yml',[{id:'llm-pi-ai',config:{providers:{openai:{models:[{id:'fixture-model'}],api:'openai-responses',baseURL:'https://api.openai.com/v1'}}}}]);
 await f.write('home/.credentials.yaml',{version:1,records:{'llm-pi-ai/openai':{kind:'grant',payload:{access:'private-grant'}},'deepseek-account-platform/default':{kind:'grant',payload:{token:'account-token'}}}});
 const before=await readFile(path.join(f.home,'.credentials.yaml'),'utf8');
 await assert.rejects(f.read({provider:'openai',model:'fixture-model'}),{code:'WORKER_CLIENT_DSH_AUTH_UNSUPPORTED'});
 await assert.rejects(f.read({provider:'deepseek-account',model:'deepseek-flash'}),{code:'WORKER_CLIENT_DSH_AUTH_UNSUPPORTED'});
 assert.equal(await readFile(path.join(f.home,'.credentials.yaml'),'utf8'),before);
});
test('DSH configuration without native registration or unknown patch operations fails closed',async t=>{
 const f=await fixture(t);await f.write('home/.credentials.yaml',{version:1,refs:{DEEPSEEK_API_KEY:'must-not-use'}});
 await f.write('home/profiles/suna/package.json',{dsh:{profile:{bundles:[]}}});
 await assert.rejects(f.read({provider:'deepseek-official',model:'deepseek-flash'}),{code:'WORKER_CLIENT_DSH_CONFIG'});
 await f.write('home/profiles/suna/package.json',{dsh:{profile:{bundles:['@deepseek-ai/dsh-base']}}});
 await f.write('home/cordis.patch.yml',[{id:'llm-deepseek',remove:true}]);
 await assert.rejects(f.read({provider:'deepseek-official',model:'deepseek-flash'}),{code:'WORKER_CLIENT_DSH_CONFIG'});
});
test('Client uses DSH API settings directly for one inference and native DeepSeek effort reaches payload',async t=>{
 const f=await fixture(t);await f.write('home/.credentials.yaml',{version:1,refs:{DEEPSEEK_API_KEY:'dsh-only'}});let calls=0,wire;
 const provider={id:'dsh',kind:'dsh',models:[{id:'deepseek-official::deepseek-flash',upstreamProvider:'deepseek-official',upstreamModel:'deepseek-flash'}]};
 const client=createWorkerClientRequest({dataDir:f.home,registry:{resolve:async()=>({provider,selection:{modelId:provider.models[0].id,reasoningEffort:'max'}})},getDshProviderConfig:input=>f.read(input),getDependencies:async()=>({loadApi:async()=>({streamSimple:(model,context,options)=>{calls++;assert.equal(options.apiKey,'dsh-only');wire=options.onPayload({thinking:{type:'enabled',budget_tokens:1024}});return {result:async()=>({content:[{type:'text',text:'ok'}],stopReason:'stop'})};}})})});
 assert.equal((await client.request({name:'diary',messages:[{role:'user',content:'fixture'}]})).result,'ok');assert.equal(calls,1);assert.deepEqual(wire.thinking,{type:'enabled'});assert.equal(wire.output_config.effort,'max');
});

test('Client Worker reads the managed CLI base overlay last while ordinary profiles retain home precedence',async t=>{
 const f=await fixture(t),definition={api:'openai-completions',apiKeyEnv:'CHOSEN_KEY',models:[{id:'selected'}]};await f.write('home/.credentials.yaml',{version:1,refs:{CHOSEN_KEY:'synthetic-chosen-key'}});await f.write('home/profiles/suna/cordis.patch.yml',[{id:'llm-pi-ai',config:{providers:{chosen:{...definition,baseURL:'https://profile.invalid/v1'}}}}]);await f.write('home/cordis.patch.yml',[{id:'llm-pi-ai',config:{providers:{chosen:{...definition,baseURL:'https://home.invalid/v1'}}}}]);await f.write('home/profiles/suna/suna-base.patch.json',[{id:'llm-pi-ai',config:{providers:{chosen:{...definition,baseURL:'https://managed-base.invalid/v1'}}}}]);await f.write('home/profiles/suna/package.json',{sunaManagedProfile:1,dsh:{profile:{bundles:['@deepseek-ai/dsh-base']}}});assert.equal((await f.read({provider:'chosen',model:'selected'})).baseURL,'https://managed-base.invalid/v1');await f.write('home/profiles/suna/package.json',{dsh:{profile:{bundles:['@deepseek-ai/dsh-base']}}});assert.equal((await f.read({provider:'chosen',model:'selected'})).baseURL,'https://home.invalid/v1');
});
