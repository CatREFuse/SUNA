import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import {createWorkerClientRequest} from '../src/client/worker-request.mjs';
import {resolveRuntimeModelDependencies} from '../src/runtime/runtime-dependencies.mjs';

test('Client OAuth selected reasoning reaches the real Responses serializer; default remains unset',async t=>{
 const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-reasoning-wire-'));
 t.after(()=>rm(dataDir,{recursive:true,force:true}));
 const dependencies=await resolveRuntimeModelDependencies(path.resolve(process.env.SUNA_REASONING_TEST_RUNTIME||'runtime/dsh'));
 const {openaiProvider}=await import(pathToFileURL(path.join(dependencies.piDist,'providers/openai.js')).href);
 const native=openaiProvider();
 const known=(await native.getModels()).find(model=>model.id==='gpt-6.1-sol');
 assert.ok(known?.reasoning,'Expected the bundled reasoning model');
 const provider={id:'openai-auth',kind:'openai-auth',models:[{id:known.id,reasoningEfforts:['low','high']}]};
 let effort='';const bodies=[];
 await mkdir(path.join(dataDir,'client-auth'));
 await writeFile(path.join(dataDir,'client-auth/client-openai.json'),JSON.stringify({kind:'grant',payload:{access:'fixture-oauth-token',expires:Date.now()+3600000}}));
 const client=createWorkerClientRequest({dataDir,
  registry:{resolve:async()=>({provider,selection:{providerId:provider.id,modelId:known.id,reasoningEffort:effort}})},
  // Only authentication is replaced. Model metadata, streamSimple, protocol
  // serialization and response parsing are the actual shipped implementation.
  getDependencies:async()=>({...dependencies,openaiProvider:()=>({...native,auth:{oauth:{toAuth:async()=>({apiKey:'fixture-oauth-token'}),refresh:async()=>{throw Error('Unexpected refresh');}}}})}),
  fetch:async(_url,init)=>{
   bodies.push(JSON.parse(init.body));
   const event={type:'response.completed',response:{id:'fixture-response',status:'completed',output:[{id:'fixture-message',type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'ok',annotations:[]}]}],usage:{input_tokens:1,output_tokens:1,total_tokens:2}}};
   const events=[{type:'response.created',response:{id:'fixture-response'}},{type:'response.output_item.added',output_index:0,item:{id:'fixture-message',type:'message',role:'assistant',content:[]}},{type:'response.content_part.added',output_index:0,content_index:0,part:{type:'output_text',text:'',annotations:[]}},{type:'response.output_text.delta',output_index:0,content_index:0,delta:'ok'},{type:'response.output_item.done',output_index:0,item:event.response.output[0]},event];
   return new Response(events.map(item=>'event: '+item.type+'\ndata: '+JSON.stringify(item)+'\n\n').join(''),{status:200,headers:{'content-type':'text/event-stream'}});
  }
 });
 for(const selected of ['', 'low', 'high']){
  effort=selected;
  assert.equal((await client.request({name:'tone',messages:[{role:'user',content:'Fixture request'}]})).text,'ok');
 }
 assert.equal(bodies.length,3);
 assert.equal(bodies[0].reasoning?.effort,undefined);
 assert.equal(bodies[1].reasoning.effort,'low');
 assert.equal(bodies[2].reasoning.effort,'high');
 assert.ok(bodies.every(body=>!body.input.some(item=>item.type==='configuration_update')),'ChatGPT authorization uses reasoning.effort');
});
