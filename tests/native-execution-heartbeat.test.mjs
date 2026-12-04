import test from 'node:test';
import assert from 'node:assert/strict';
import {installNativeExecution} from '../plugins/suna-dsh/native-execution.mjs';
import {createNativeToolAccess} from '../src/core/native-tool-access.mjs';

const deferred=()=>{let resolve;const promise=new Promise(yes=>resolve=yes);return {promise,resolve};};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function within(promise,label){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' timed out')),1500);})]);}finally{clearTimeout(timer);}}

function harness(t,{recheck='allow',signal}={}){
  const hooks=new Map(),requests=[],enteredRecheck=deferred(),releaseRecheck=deferred(),bodyReturned=deferred(),releaseBody=deferred();
  let guard,sequence=0;
  const ctx={on(name,callback){hooks.set(name,callback);return()=>hooks.delete(name);},tools:{guard(callback){guard=callback;return()=>{guard=undefined;};}}};
  const agent={id:'heartbeat-agent'},run={};
  const access=createNativeToolAccess({isToolEnabled:async()=>true,checkPermission:()=>({allowed:true,revision:7})});
  const installed=installNativeExecution(ctx,{run,agent,enabledNames:['read'],clientNames:['send_message'],heartbeatMs:5,signal,
    authorize:async(spec,options)=>{
      requests.push({...spec});
      if(spec.stage==='recheck'){
        enteredRecheck.resolve();await releaseRecheck.promise;
        if(recheck==='deny')return {allowed:false};
        if(recheck==='throw')throw Error('private authorization transport detail');
      }
      return access.authorize(spec,options);
    },
  });
  t.after(async()=>{releaseBody.resolve();releaseRecheck.resolve();await installed.close();access.close();});
  async function invoke(name,body){
    const callId='call-'+(++sequence),exec=Object.freeze({name,arguments:{},agent,token:Symbol(),callId,rootCallId:callId,signal:new AbortController().signal});
    const pre=await hooks.get('tools/pre-execute')(exec,async()=>({kind:'allow'}));
    if(pre.kind!=='allow')return {pre};
    const reason=guard(exec);if(reason)return {pre,reason};
    const dispatch={...exec},outcome=await hooks.get('tools/execute')(dispatch,()=>body(dispatch));
    const post=await hooks.get('tools/post-execute')(exec,outcome,async()=>({kind:'accept'}));
    hooks.get('tools/result')?.(exec,outcome);
    return {pre,outcome,post,exec,dispatch};
  }
  function begin(){return invoke('read',async()=>{await releaseBody.promise;bodyReturned.resolve();return {isError:false,value:'private native result',content:[{type:'text',text:'private native result'}]};});}
  async function finishBodyWhileRecheckWaits(){await within(enteredRecheck.promise,'recheck entry');releaseBody.resolve();await within(bodyReturned.promise,'body completion');await tick();await tick();}
  async function assertClientSend(){let sent=false;const response=await invoke('send_message',async()=>{sent=true;return {isError:false,value:{ok:true},content:[]};});assert.equal(sent,true);assert.equal(response.post.kind,'accept');}
  return {installed,access,requests,enteredRecheck,releaseRecheck,begin,finishBodyWhileRecheckWaits,assertClientSend};
}

test('a completed native body waits for its in-flight heartbeat before issuing exactly one after',async t=>{
  const h=harness(t);let settled=false;
  const pending=h.begin().then(value=>{settled=true;return value;});
  await h.finishBodyWhileRecheckWaits();
  assert.deepEqual(h.requests.map(request=>request.stage),['before','recheck'],'after cannot consume a lease while renewal is in flight');
  assert.equal(settled,false);
  h.releaseRecheck.resolve();const result=await within(pending,'ordered native completion');
  assert.equal(result.post.kind,'accept');assert.equal(result.dispatch.signal,result.exec.signal);
  assert.deepEqual(h.requests.map(request=>request.stage),['before','recheck','after']);
  const [,renewal,after]=h.requests;assert.equal(after.leaseId,renewal.leaseId);assert.equal(after.permissionRevision,renewal.permissionRevision);assert.equal(after.callId,renewal.callId);
  await tick();assert.equal(h.requests.filter(request=>request.stage==='after').length,1);assert.equal(h.access.signal.aborted,false);
  await h.assertClientSend();
});

test('a denied or failed in-flight heartbeat blocks the completed result without issuing after',async t=>{
  for(const recheck of ['deny','throw']){
    const h=harness(t,{recheck}),pending=h.begin();await h.finishBodyWhileRecheckWaits();
    assert.deepEqual(h.requests.map(request=>request.stage),['before','recheck']);h.releaseRecheck.resolve();
    const result=await within(pending,'denied heartbeat completion');assert.equal(result.post.kind,'block');
    assert.equal(JSON.stringify(result.post).includes('private'),false);assert.equal(h.requests.some(request=>request.stage==='after'),false);
    await h.assertClientSend();
  }
});

test('revocation quiesces a pending heartbeat even when its authorization transport ignores cancellation',async t=>{
  const h=harness(t),pending=h.begin();await h.finishBodyWhileRecheckWaits();h.installed.revoke();
  // releaseRecheck intentionally remains unresolved: cancellation must settle
  // the middleware's wait without requiring an uncooperative transport reply.
  const result=await within(pending,'revoked heartbeat completion');assert.equal(result.post.kind,'block');
  assert.equal(h.requests.some(request=>request.stage==='after'),false);assert.equal(JSON.stringify(result.post).includes('private'),false);
  await h.assertClientSend();h.releaseRecheck.resolve();await tick();
  assert.deepEqual(h.requests.map(request=>request.stage),['before','recheck']);
});

test('run authority signal cancellation blocks a completed native result and leaves Client send operational',async t=>{
  const abort=new AbortController(),h=harness(t,{signal:abort.signal}),pending=h.begin();
  await h.finishBodyWhileRecheckWaits();abort.abort();
  const result=await within(pending,'authority cancellation completion');assert.equal(result.post.kind,'block');
  assert.equal(h.requests.some(request=>request.stage==='after'),false);await h.assertClientSend();h.releaseRecheck.resolve();
});
