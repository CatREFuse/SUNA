import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {resolveRuntimeModelDependencies} from '../src/runtime/runtime-dependencies.mjs';
import {createMainCallClassifier} from '../plugins/suna-dsh/ephemeral-purpose.mjs';

const runtimeDir=process.env.SUNA_TEST_RUNTIME_DIR||'runtime/dsh';
const dependencies=await resolveRuntimeModelDependencies(runtimeDir);
const llm=await import(pathToFileURL(createRequire(dependencies.adapterPath).resolve('@deepseek-ai/dsh-llm')).href);
function fixture(marker=llm.isAgentLoopRequest){
  const bindings=new Map();let middleware;
  const ctx={on(name,fn){assert.equal(name,'llm/stream');middleware=fn;}};
  const classifier=createMainCallClassifier(ctx,{isAgentLoopRequest:marker,resolveBinding:request=>bindings.get(request.sessionId)});
  const bind=(sessionId='session-a',runId='run-a',model='model-a')=>{const binding=Object.freeze({sessionId,runId,model,provider:'image-provider'});bindings.set(sessionId,binding);return binding;};
  const request=(binding,extra={})=>({sessionId:binding.sessionId,provider:binding.provider,model:binding.model,...extra});
  const stream=(request,body)=>middleware(request,()=>({[Symbol.asyncIterator]:body}));
  const dispatch=async(request,binding)=>{let result;for await(const item of stream(request,async function*(){await Promise.resolve();const clone={...request};assert.equal(llm.isAgentLoopRequest(clone),false);result=classifier.purposeFor(clone,binding);yield result;}))assert.equal(item,result);return result;};
  return {bindings,classifier,bind,request,stream,dispatch};
}

test('only official marked primary requests classify through clones; ordinary or forged requests remain auxiliary',async()=>{
  const f=fixture(),binding=f.bind();
  const primary=llm.markAgentLoopRequest(Object.freeze(f.request(binding)));assert.equal(llm.isAgentLoopRequest(primary),true);assert.equal(await f.dispatch(primary,binding),'conversation');
  assert.equal(await f.dispatch(f.request(binding),binding),'auxiliary');assert.equal(await f.dispatch(f.request(binding,{purpose:'conversation'}),binding),'auxiliary');
  assert.equal(await f.dispatch(f.request(binding,{isAgentLoopRequest:true,main:true,purpose:undefined}),binding),'auxiliary');
  assert.equal(await f.dispatch(llm.markAgentLoopRequest(f.request(binding,{purpose:'conversation'})),binding),'conversation');
  assert.equal(f.classifier.purposeFor(f.request(binding),binding),'auxiliary');
});

test('marked unknown, missing-value and auxiliary purposes never gain images',async()=>{
  const f=fixture(),binding=f.bind();
  for(const purpose of [null,'','unknown','auxiliary','summary','session-title','title','worker','compaction'])assert.equal(await f.dispatch(llm.markAgentLoopRequest(f.request(binding,{purpose})),binding),'auxiliary',String(purpose));
});

test('session, provider, model and active binding object must all match',async()=>{
  const f=fixture(),binding=f.bind();
  for(const extra of [{sessionId:'other'},{sessionId:{toString:()=>binding.sessionId}},{provider:'other'},{model:'other'}])assert.equal(await f.dispatch(llm.markAgentLoopRequest(f.request(binding,extra)),binding),'auxiliary');
  assert.throws(()=>f.classifier.assertBinding(f.request(binding,{model:'other'}),binding),/binding changed/);
  f.bind(binding.sessionId,'run-resumed');assert.equal(await f.dispatch(llm.markAgentLoopRequest(f.request(binding)),binding),'auxiliary');assert.throws(()=>f.classifier.assertBinding(f.request(binding),binding),/binding changed/);
});

test('nested auxiliary iteration masks outer main and restores it after nested completion',async()=>{
  const f=fixture(),binding=f.bind(),request=llm.markAgentLoopRequest(f.request(binding)),observed=[];
  for await(const _ of f.stream(request,async function*(){observed.push(f.classifier.purposeFor({...request},binding));observed.push(await f.dispatch(f.request(binding),binding));await Promise.resolve();observed.push(f.classifier.purposeFor({...request},binding));yield true;})){}
  assert.deepEqual(observed,['conversation','auxiliary','conversation']);
});

test('interleaved concurrent sessions keep separate iterator scopes across async resume',async()=>{
  const f=fixture(),a=f.bind(),b=f.bind('session-b','run-b','model-b'),observed=[];
  const iterator=binding=>{const request=llm.markAgentLoopRequest(f.request(binding));return f.stream(request,async function*(){for(let i=0;i<2;i++){await Promise.resolve();f.classifier.assertBinding({...request},binding);observed.push([binding.runId,f.classifier.purposeFor({...request},binding),f.classifier.purposeFor(f.request(binding===a?b:a),binding===a?b:a)]);yield i;}})[Symbol.asyncIterator]();};
  const ai=iterator(a),bi=iterator(b);await Promise.all([ai.next(),bi.next()]);await bi.next();await ai.next();await Promise.all([ai.return(),bi.return()]);assert.equal(observed.length,4);assert(observed.every(row=>row[1]==='conversation'&&row[2]==='auxiliary'));assert.equal(f.classifier.purposeFor(f.request(a),a),'auxiliary');
});

test('iterator acquisition, return/finally and throw execute under the captured scope',async()=>{
  for(const action of ['return','throw']){
    const f=fixture(),binding=f.bind(),request=llm.markAgentLoopRequest(f.request(binding)),observed=[];
    const iterable=f.stream(request,function(){observed.push(['create',f.classifier.purposeFor({...request},binding)]);return (async function*(){try{yield true;}catch(error){assert.equal(error.message,'test');observed.push(['catch',f.classifier.purposeFor({...request},binding)]);}finally{await Promise.resolve();observed.push(['finally',f.classifier.purposeFor({...request},binding)]);}})();});
    const iterator=iterable[Symbol.asyncIterator]();await iterator.next();if(action==='return')await iterator.return();else await iterator.throw(Error('test'));assert(observed.every(row=>row[1]==='conversation'));assert(observed.some(row=>row[0]==='finally'));
  }
});

test('a previous run iterator cannot acquire a resumed run binding for the same session',async()=>{
  const f=fixture(),old=f.bind(),request=llm.markAgentLoopRequest(f.request(old));
  const iterator=f.stream(request,async function*(){yield 'started';const resumed=f.bindings.get(old.sessionId);f.classifier.assertBinding({...request},resumed);yield 'must not reach';})[Symbol.asyncIterator]();await iterator.next();const next=f.bind(old.sessionId,'run-resumed');await assert.rejects(iterator.next(),/binding changed/);assert.equal(await f.dispatch(llm.markAgentLoopRequest(f.request(next)),next),'conversation');
});

test('missing official marker support cannot enable image classification',()=>{
  const f=fixture(null),binding=f.bind();assert.equal(f.classifier.purposeFor(f.request(binding,{purpose:'conversation'}),binding),'auxiliary');
});
