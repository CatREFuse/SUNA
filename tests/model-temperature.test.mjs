import test from 'node:test';
import assert from 'node:assert/strict';
import {temperatureCapability,assertTemperatureSupported} from '../src/models/model-temperature.mjs';
import {validateRunTemperature,installRunTemperature} from '../plugins/suna-dsh/run-temperature.mjs';

const provider={kind:'api-key',api:'openai-completions'},route='suna-api-'+'a'.repeat(24),request={provider:route,model:'fixture',temperature:0};
const config={registryProviders:{providers:{[route]:{api:'openai-completions',models:[{id:'fixture'}]}}}};
test('shared capability is exact, finite, credential-free and uses protocol/descriptor instead of guessing names',()=>{
 for(const api of ['openai-completions','openai-responses','google-generative-ai','anthropic-messages']){
  const p={...provider,api},max=api==='anthropic-messages'?1:2;
  assert.deepEqual(temperatureCapability(p,{},{}),{supported:true,min:0,max});
  for(const temperature of [0,0.7,max])assert.doesNotThrow(()=>assertTemperatureSupported(p,{}, {temperature}));
  for(const temperature of [-1,NaN,Infinity,max+0.1,'0',false,{}])assert.throws(()=>assertTemperatureSupported(p,{}, {temperature}),{code:'MODEL_TEMPERATURE_INVALID'});
 }
 for(const p of [{kind:'dsh'},{kind:'openai-auth'},{kind:'api-key',api:'unknown'}]){
  assert.equal(temperatureCapability(p,{},{}).supported,false);
  for(const temperature of [undefined,null])assert.doesNotThrow(()=>assertTemperatureSupported(p,{}, {temperature}));
  assert.throws(()=>assertTemperatureSupported(p,{}, {temperature:0}),{code:'MODEL_TEMPERATURE_UNSUPPORTED'});
 }
 for(const model of [{temperatureSupported:false},{compat:{supportsTemperature:false}},{compat:{supportsMidConvoEffort:true}}])assert.equal(temperatureCapability({...provider,api:'anthropic-messages'},model).supported,false);
 for(const effort of ['low','high'])assert.equal(temperatureCapability({...provider,api:'anthropic-messages'},{},{reasoningEffort:effort}).supported,false);
 for(const reasoningEffort of ['',undefined,'off'])assert.equal(temperatureCapability({...provider,api:'anthropic-messages'},{},{reasoningEffort}).supported,true);
});
function scope(){const hooks=new Map();return {hooks,on(name,fn){hooks.set(name,fn);return()=>hooks.delete(name);}};}
test('run waterfall injects zero and fractional temperature on every step without mutating proposals; disposal prevents reuse',async()=>{
 for(const temperature of [0,0.7]){
  const ctx=scope(),body={...request,temperature};validateRunTemperature(body,config);const dispose=installRunTemperature(ctx,body);
  for(let step=0;step<3;step++){
   const proposal=Object.freeze({provider:route,model:'fixture',maxTokens:10});
   const result=await ctx.hooks.get('agent/request')({step},async()=>proposal);
   assert.equal(result.temperature,temperature);assert.equal(proposal.temperature,undefined);assert.equal(result.maxTokens,10);
  }
  const error=Error('original failure');await assert.rejects(ctx.hooks.get('agent/request')({},async()=>{throw error;}),e=>e===error);
  await assert.rejects(ctx.hooks.get('agent/request')({},async()=>({provider:'other',model:'fixture'})),{code:'MODEL_TEMPERATURE_ROUTE_CHANGED'});
  assert.equal(ctx.hooks.has('llm/stream'),false,'auxiliary streams are not changed');assert.equal(scope().hooks.size,0,'another run has an independent scope');
  dispose();assert.equal(ctx.hooks.size,0,'end/cancel disposal removes the scoped listener');
 }
 const ctx=scope();assert.equal(installRunTemperature(ctx,{provider:route,model:'fixture'}),undefined);assert.equal(ctx.hooks.size,0);
});
test('bridge validates actual configured route and forbids forged native/OAuth/unsupported bodies',()=>{
 validateRunTemperature(request,config);
 for(const temperature of [null,'0',NaN,Infinity,-1,3])assert.throws(()=>validateRunTemperature({...request,temperature},config));
 for(const provider of ['deepseek-official','suna-openai','unregistered'])assert.throws(()=>validateRunTemperature({...request,provider},config),{code:'MODEL_TEMPERATURE_UNSUPPORTED'});
 assert.throws(()=>validateRunTemperature({...request,model:'other'},config),{code:'MODEL_TEMPERATURE_UNSUPPORTED'});
 const anthropic={registryProviders:{providers:{[route]:{api:'anthropic-messages',models:[{id:'fixture'}]}}}};
 assert.throws(()=>validateRunTemperature({...request,temperature:1.1},anthropic),{code:'MODEL_TEMPERATURE_INVALID'});
 assert.throws(()=>validateRunTemperature({...request,reasoningEffort:'high'},anthropic),{code:'MODEL_TEMPERATURE_UNSUPPORTED'});
 validateRunTemperature({provider:'suna-openai',model:'fixture'},{});
});
