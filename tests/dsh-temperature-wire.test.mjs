import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveRuntimeModelDependencies} from '../src/runtime/runtime-dependencies.mjs';
import {registryApiProfiles,registryProviderRoute,registryProviderEnv,installRegistryAdapters} from '../plugins/suna-dsh/registry-providers.mjs';
import {validateRunTemperature,installRunTemperature} from '../plugins/suna-dsh/run-temperature.mjs';

test('scoped waterfall reaches the real bundled Pi adapter and final OpenAI wire on every step, with no default leakage',async t=>{
 const dependencies=await resolveRuntimeModelDependencies('runtime/dsh');
 const provider={kind:'api-key',id:'temperature-wire-fixture',name:'Fixture',api:'openai-completions',baseURL:'https://temperature-fixture.invalid/v1',models:[{id:'fixture'}]};
 const route=registryProviderRoute(provider),key=registryProviderEnv(provider),previous=process.env[key],originalFetch=globalThis.fetch,wires=[];
 process.env[key]='fixture-only-not-a-real-key';
 globalThis.fetch=async(url,options)=>{
  assert.ok(String(url).startsWith(provider.baseURL+'/'),'no real provider endpoint may be used');
  wires.push(JSON.parse(options.body));
  const frame=(delta,finish_reason=null)=>`data: ${JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta,finish_reason}]})}\n\n`;
  return new Response(frame({role:'assistant',content:'synthetic'})+frame({},'stop')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
 };
 t.after(()=>{globalThis.fetch=originalFetch;if(previous===undefined)delete process.env[key];else process.env[key]=previous;});
 let adapter;const config={...dependencies,providers:registryApiProfiles([provider])};
 await installRegistryAdapters({llm:{registerAdapter(_ids,value){adapter=value;}}},config);
 const proposal=Object.freeze({provider:route,model:'fixture',maxTokens:10});
 for(const temperature of [0,0.7,undefined]){
  let hook;const request={...proposal,...(temperature!==undefined?{temperature}:{})};
  validateRunTemperature(request,{registryProviders:config});
  const dispose=installRunTemperature({on(name,fn){assert.equal(name,'agent/request');hook=fn;return()=>{hook=undefined;};}},request);
  for(let step=0;step<2;step++){
   const selected=hook?await hook({step},async()=>proposal):proposal;
   const prepared=await adapter.prepareCall(route,'fixture');
   const chunks=[];for await(const item of prepared.stream({...selected,messages:[{role:'user',content:[{type:'text',text:'fixture only'}]}],tools:[]}))chunks.push(item);
   assert.ok(!chunks.some(chunk=>chunk.type==='finish'&&chunk.reason?.kind==='error'),JSON.stringify(chunks));
   assert.equal(wires.at(-1).temperature,temperature);
   assert.equal(Object.hasOwn(wires.at(-1),'temperature'),temperature!==undefined);
  }
  dispose?.();assert.equal(hook,undefined);
 }
 assert.equal(wires.length,6);
});
