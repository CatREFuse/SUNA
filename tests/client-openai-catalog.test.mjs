import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,stat} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createModelProviders} from '../plugins/suna-dsh/model-providers.mjs';

async function fixture(t,{expires=Date.now()+3600000,authorized=true}={}){
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-openai-catalog-'));
 await mkdir(path.join(root,'providers'));
 await writeFile(path.join(root,'providers/openai.js'),`export const openaiProvider=()=>({auth:{oauth:{toAuth:async grant=>({apiKey:grant.access}),refresh:async grant=>({...grant,access:'refreshed-private-token',expires:Date.now()+3600000})}}});`);
 await writeFile(path.join(root,'adapter.mjs'),`export const recordKeyFor=()=> 'dsh-openai';`);
 const file=path.join(root,'client-openai.json');
 if(authorized)await writeFile(file,JSON.stringify({kind:'grant',payload:{access:'private-token',refresh:'private-refresh',expires}}),{mode:0o600});
 const service=createModelProviders({}, {piDist:root,adapterPath:path.join(root,'adapter.mjs'),credentialDir:root},root);
 t.after(async()=>{service.close();await rm(root,{recursive:true,force:true});});
 return {service,file};
}
test('authorized live catalog uses the Client grant and OAuth server choices',async t=>{
 const {service}=await fixture(t);let calls=0;
 t.mock.method(globalThis,'fetch',async(url,options)=>{calls++;assert.equal(url,'https://api.openai.com/v1/models');assert.equal(options.headers.authorization,'Bearer private-token');return new Response(JSON.stringify({models:[{slug:'gpt-6.1-sol',display_name:'GPT-6.1-Sol',visibility:'list'},{slug:'private-model',visibility:'hide'}]}));});
 const catalog=await service.liveModels();assert.equal(calls,1);
 assert.deepEqual(catalog,{providers:[{id:'openai',name:'OpenAI',models:[{id:'gpt-6.1-sol',name:'GPT-6.1-Sol'}]}],source:'live'});
 assert.ok(!JSON.stringify(catalog).includes('private'));
});
test('expired Client grant refreshes in its own credential file before loading models',async t=>{
 const {service,file}=await fixture(t,{expires:0});
 t.mock.method(globalThis,'fetch',async(_url,options)=>{assert.equal(options.headers.authorization,'Bearer refreshed-private-token');return new Response('{"models":[]}');});
 await service.liveModels();const record=JSON.parse(await readFile(file,'utf8'));
 assert.equal(record.payload.access,'refreshed-private-token');assert.equal((await stat(file)).mode&0o777,0o600);
});
test('missing authorization never makes a model catalog request',async t=>{
 const {service}=await fixture(t,{authorized:false});let calls=0;t.mock.method(globalThis,'fetch',async()=>{calls++;throw Error('unexpected network');});
 await assert.rejects(service.liveModels(),/请先授权/);assert.equal(calls,0);
});
test('HTTP and invalid JSON errors do not expose upstream bodies or fabricate models',async t=>{
 const {service}=await fixture(t);let response;
 t.mock.method(globalThis,'fetch',async()=>response);
 response=new Response('private upstream body',{status:401});await assert.rejects(service.liveModels(),/^Error: OpenAI 授权已失效，请重新授权$/);
 response=new Response('private upstream body',{status:503});await assert.rejects(service.liveModels(),/^Error: 无法读取 OpenAI 模型列表，请检查授权后重试$/);
 response=new Response('private non-json body');await assert.rejects(service.liveModels(),/^Error: OpenAI 模型列表格式无效$/);
});
