import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createWorkerClientRequest} from '../src/client/worker-request.mjs';
import {registryProviderRoute} from '../plugins/suna-dsh/registry-providers.mjs';
const messages=[{role:'user',content:'fixture'}];
const a={id:'a',kind:'api-key',name:'A',baseURL:'https://a.invalid/v1',apiKey:'A-PRIVATE',models:[{id:'same',reasoningEfforts:['low','high']}]};
const b={id:'b',kind:'api-key',name:'B',baseURL:'https://b.invalid/v1',apiKey:'B-PRIVATE',models:[{id:'same',reasoningEfforts:['low','high']},{id:'other',reasoningEfforts:['high']}]};
const oauth={id:'oauth',kind:'openai-auth',models:[{id:'oauth-default',reasoningEfforts:['low','high']},{id:'oauth-extra'}]};
async function setup(t,selection,nativeModels=[]){
 const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-registry-worker-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));const calls=[],routes=[];
 const streamSimple=(model,context,options)=>{calls.push({model,context,options});return {result:async()=>({content:[{type:'text',text:'ok'}],stopReason:'stop'})};};
 const registry={resolve:async(use,name)=>{routes.push([use,name]);return selection(use,name);}};
 const client=createWorkerClientRequest({dataDir,registry,getDependencies:async()=>({loadApi:async()=>({streamSimple}),openaiProvider:()=>({getModels:async()=>nativeModels,auth:{oauth:{toAuth:async payload=>({apiKey:payload.access}),refresh:async()=>{throw Error('unexpected refresh');}}},streamSimple})})});
 return {dataDir,client,calls,routes};
}
const select=(provider,effort='low',modelId=provider.models[0].id)=>({provider,selection:{providerId:provider.id,modelId,reasoningEffort:effort}});
test('Tone and worker assignments keep simultaneous matching model names on separate credentials and hosts',async t=>{
 const f=await setup(t,use=>select(use==='tone'?a:b));
 await Promise.all([f.client.request({name:'tone',messages}),f.client.request({name:'emotion_update',messages})]);
 assert.deepEqual(f.routes,[['tone',undefined],['worker','emotion_update']]);
 assert.deepEqual(f.calls.map(c=>c.options.apiKey),['A-PRIVATE','B-PRIVATE']);
 assert.deepEqual(f.calls.map(c=>c.model.baseUrl),['https://a.invalid/v1','https://b.invalid/v1']);
 assert.notEqual(f.calls[0].model.provider,f.calls[1].model.provider);
 assert.ok(f.calls.every(c=>c.options.reasoning==='low'&&c.options.maxRetries===0));
});
test('registry assignment overrides stale prompt model provider and reasoning metadata',async t=>{
 const f=await setup(t,()=>select(b,'high','other'));
 await f.client.request({name:'diary',provider:'deleted-provider',model:'missing',reasoningEffort:'low',messages});
 assert.equal(f.calls[0].model.id,'other');assert.equal(f.calls[0].options.reasoning,'high');assert.equal(f.calls[0].options.apiKey,'B-PRIVATE');
 assert.equal(f.calls[0].model.reasoning,true);
});
test('DSH worker source is rejected without borrowing credentials or invoking a model',async t=>{
 const f=await setup(t,()=>select({id:'dsh',kind:'dsh',models:[{id:'official::model'}]}));
 await assert.rejects(f.client.request({name:'tone',messages}),{code:'WORKER_CLIENT_CONFIG'});assert.equal(f.calls.length,0);
});
test('registered OAuth additional selection uses shared grant and ignores stale overrides',async t=>{
 const f=await setup(t,()=>select(oauth,'high','oauth-extra'));
 await mkdir(path.join(f.dataDir,'client-auth'));await writeFile(path.join(f.dataDir,'client-auth/client-openai.json'),JSON.stringify({kind:'grant',payload:{access:'OAUTH-PRIVATE',expires:Date.now()+3600000}}));
 await f.client.request({name:'tone',model:'not-enabled',provider:'old-provider',messages});assert.equal(f.calls[0].model.id,'oauth-extra');assert.equal(f.calls[0].options.apiKey,'OAUTH-PRIVATE');assert.equal(f.calls.length,1);
});
test('OAuth off uses the native disabled mapping and rejects an unsupported effort',async t=>{
 const provider={...oauth,models:[{id:'oauth-default',reasoningEfforts:['off','high']}]};
 const f=await setup(t,()=>select(provider,'off'),[{id:'oauth-default',reasoning:true,thinkingLevelMap:{off:'none',high:'high'}}]);
 await mkdir(path.join(f.dataDir,'client-auth'));await writeFile(path.join(f.dataDir,'client-auth/client-openai.json'),JSON.stringify({kind:'grant',payload:{access:'OAUTH-PRIVATE',expires:Date.now()+3600000}}));
 await f.client.request({name:'tone',messages});// The Codex Responses adapter emits the native off mapping when no reasoning option is passed.
 assert.equal(Object.hasOwn(f.calls[0].options,'reasoning'),false);assert.equal(f.calls[0].model.thinkingLevelMap.off,'none');
 const g=await setup(t,()=>select(provider,'off'),[{id:'oauth-default',reasoning:true,thinkingLevelMap:{off:null,high:'high'}}]);
 await mkdir(path.join(g.dataDir,'client-auth'));await writeFile(path.join(g.dataDir,'client-auth/client-openai.json'),JSON.stringify({kind:'grant',payload:{access:'OAUTH-PRIVATE',expires:Date.now()+3600000}}));
 await assert.rejects(g.client.request({name:'tone',messages}),{code:'WORKER_CLIENT_CONFIG'});assert.equal(g.calls.length,0);
});
