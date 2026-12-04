import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,access,rm} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import os from 'node:os';
import {createModelProviders} from '../plugins/suna-dsh/model-providers.mjs';
import {createClientRetryPolicy} from '../plugins/suna-dsh/retry-policy.mjs';
import {resolveRuntimeModelDependencies} from '../src/runtime/runtime-dependencies.mjs';

async function sdk(){
  let runtimeDir=process.env.SUNA_TEST_RUNTIME_DIR;
  if(!runtimeDir){try{runtimeDir=JSON.parse(await readFile('.suna-dev/runtime/dsh-selected.json','utf8')).path;}catch(error){if(error.code!=='ENOENT')throw error;}}
  runtimeDir=path.resolve(runtimeDir||'runtime/dsh');
  const dependencies=await resolveRuntimeModelDependencies(runtimeDir);
  async function locate(name){
    const direct=path.join(runtimeDir,'node_modules/@deepseek-ai',name,'lib/index.js');
    try{await access(direct);return direct;}catch(error){if(error.code!=='ENOENT')throw error;}
    const store=path.join(runtimeDir,'node_modules/.pnpm');
    const entry=(await readdir(store)).find(item=>item.startsWith('@deepseek-ai+'+name+'@'));
    assert.ok(entry,'Bundled SDK must include '+name);
    return path.join(store,entry,'node_modules/@deepseek-ai',name,'lib/index.js');
  }
  return {runtimeDir,...dependencies,retry:await import(pathToFileURL(await locate('dsh-llm-retry')).href),llm:await import(pathToFileURL(await locate('dsh-llm')).href)};
}
async function recoveryHarness(apply,t){
  let listener,dispose;const events=[],state={};
  const stateOf=()=>state;
  const ctx={fiber:{uid:1},sessionProjections:{register(){return {stateOf};},stateOf},on(name,fn){assert.equal(name,'agent/request-error');listener=fn;return ()=>{};},effect(fn){dispose=fn();}};
  await apply(ctx,{}, {random:()=>0.5});t.after(()=>dispose?.());
  const agent={session:{append(type,data){events.push({type,data});}}};
  return {events,run:(policy,code,signal=new AbortController().signal,next=async()=>({kind:'compaction'}))=>listener({agent,turn:1,step:1,provider:'suna-openai',failure:{code},retryPolicy:policy,signal},next)};
}

test('actual Client OpenAI profile supplies full SDK retry policy and leaves overflow to compaction',async t=>{
  const dependencies=await sdk(),root=await mkdtemp(path.join(os.tmpdir(),'suna-provider-retry-'));t.after(()=>rm(root,{recursive:true,force:true}));
  let adapter;const providers=createModelProviders({llm:{registerAdapter(_ids,value){adapter=value;}}},{...dependencies,model:'gpt-fixture',credentialDir:root},root);t.after(()=>providers.close());await providers.ready();
  const policy=adapter.providerRetryPolicy('suna-openai');
  assert.deepEqual(policy,dependencies.llm.resolveRetryPolicy({mode:'normal',maxRetries:1},'client fixture'));
  assert.deepEqual(policy,createClientRetryPolicy());assert.ok(Object.isFrozen(policy));assert.ok(Object.isFrozen(policy.retryableCodes));
  const harness=await recoveryHarness(dependencies.retry.apply,t);
  await assert.rejects(harness.run({mode:'normal',maxRetries:1},'CONTEXT_WINDOW_EXCEEDED'),error=>error instanceof TypeError&&error.stack.includes('dsh-llm-retry')&&error.message.includes('includes'));
  let compactions=0;assert.deepEqual(await harness.run(policy,'CONTEXT_WINDOW_EXCEEDED',undefined,async()=>{compactions++;return {kind:'compaction'};}),{kind:'compaction'});
  assert.equal(compactions,1);assert.equal(harness.events.length,0);
  assert.deepEqual(await harness.run(policy,'SERVER'),{kind:'retry'});assert.deepEqual(harness.events.map(event=>event.type),['llm/retry','llm/retry-started']);assert.equal(harness.events[0].data.delayMs,500);
  const controller=new AbortController();controller.abort();const before=harness.events.length;
  assert.equal(await harness.run(policy,'SERVER',controller.signal),undefined);assert.equal(harness.events.length,before);
  let downstream=0;await harness.run(policy,'CANCELLED',undefined,async()=>{downstream++;});assert.equal(downstream,1);assert.equal(harness.events.length,before);
});

