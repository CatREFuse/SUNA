import test from 'node:test';
import assert from 'node:assert/strict';
import {installNativeExecution,nativeArgsDigest} from '../plugins/suna-dsh/native-execution.mjs';

function harness(options={}){
  const hooks=new Map();let guard;
  const ctx={on(name,fn){hooks.set(name,fn);return()=>hooks.delete(name);},tools:{guard(fn){guard=fn;return()=>{guard=undefined;};}}};
  const agent={id:'test-agent'},run={contextId:'role:conv',sessionId:'test-session'},requests=[];
  const permit=spec=>({allowed:true,leaseId:spec.leaseId??'lease-1',permissionRevision:1,expiresAt:Date.now()+3000});
  const installed=installNativeExecution(ctx,{run,agent,enabledNames:['read'],clientNames:['send_message'],authorize:async spec=>{requests.push(spec);return permit(spec);},...options});
  const exec=(name='read')=>Object.freeze({name,agent,arguments:{path:'private-test.txt',nested:{b:2,a:1}},token:Symbol(),callId:'call-1',rootCallId:'call-1',signal:new AbortController().signal});
  async function execute(value,body=async()=>({isError:false,value:{secret:'output'},content:[{type:'text',text:'output'}]})){
    const pre=await hooks.get('tools/pre-execute')(value,async()=>({kind:'allow'}));
    if(pre.kind!=='allow')return {pre};
    const reason=guard(value);if(reason)return {reason};
    const dispatch={...value};const outcome=await hooks.get('tools/execute')(dispatch,()=>body(dispatch));
    const post=await hooks.get('tools/post-execute')(value,outcome,async()=>({kind:'accept'}));return {pre,outcome,post,dispatch};
  }
  return {ctx,hooks,run,agent,requests,installed,exec,execute,guard:value=>guard(value),permit};
}

test('native calls require authorization; only digests and immutable call identity reach the gate',async t=>{
  const h=harness();t.after(h.installed.close);const value=h.exec(),r=await h.execute(value);assert.equal(r.post.kind,'accept');assert.deepEqual(h.requests.map(x=>x.stage),['before','after']);
  assert.equal(h.requests[0].argsDigest,nativeArgsDigest({nested:{a:1,b:2},path:'private-test.txt'}));assert.deepEqual(Object.keys(h.requests[0]).sort(),['argsDigest','callId','rootCallId','stage','toolId']);assert(!JSON.stringify(h.requests).includes('private-test.txt'));assert.equal(r.dispatch.signal,value.signal);
});

test('missing authorization, disabled names, or another Agent never enter the native body',async t=>{
  for(const options of [{authorize:undefined},{authorize:async()=>({allowed:false})},{enabledNames:[]}]){const h=harness(options);t.after(h.installed.close);let calls=0;const r=await h.execute(h.exec(),async()=>{calls++;});assert.equal(r.pre.kind,'deny');assert.equal(calls,0);}
  const h=harness();t.after(h.installed.close);const r=await h.execute({...h.exec(),agent:{id:h.agent.id}});assert.equal(r.pre.kind,'deny');assert.equal(h.requests.length,0);
});

test('post denial or mismatched lease suppresses native values, content and additional contexts',async t=>{
  for(const bad of [{allowed:false},{allowed:true,leaseId:'different',permissionRevision:1,expiresAt:Date.now()+3000},{allowed:true,leaseId:'lease-1',permissionRevision:2,expiresAt:Date.now()+3000}]){
    const h=harness({authorize:async s=>s.stage==='before'?{allowed:true,leaseId:'lease-1',permissionRevision:1,expiresAt:Date.now()+3000}:bad});t.after(h.installed.close);const r=await h.execute(h.exec());assert.equal(r.post.kind,'block');assert(!JSON.stringify(r.post).includes('output'));assert.equal(r.post.additionalContexts,undefined);
  }
});

test('revocation aborts only native execution and prevents a late result from entering the log',async t=>{
  const h=harness();t.after(h.installed.close);const r=await h.execute(h.exec(),async dispatch=>{h.installed.revoke();assert.equal(dispatch.signal.aborted,true);return {isError:false,value:'late-private-value',content:[{type:'text',text:'late-private-value'}]};});assert.equal(r.post.kind,'block');assert(!JSON.stringify(r.post).includes('late-private-value'));
  let sent=false;const send=await h.execute(h.exec('send_message'),async()=>{sent=true;return {isError:false,value:'sent',content:[]};});assert.equal(send.post.kind,'accept');assert.equal(sent,true);
});

test('a restriction during another pre gate cannot reuse a previously granted lease',async t=>{
  const h=harness();t.after(h.installed.close);const value=h.exec();const pre=await h.hooks.get('tools/pre-execute')(value,async()=>{h.run.authorityRestricted=true;return {kind:'allow'};});assert.equal(pre.kind,'deny');assert.equal(typeof h.guard(value),'string');
});

test('heartbeat rechecks the same lease and aborts on lost permission before post',async t=>{
  const stages=[];const h=harness({heartbeatMs:5,authorize:async s=>{stages.push(s.stage);return s.stage==='recheck'?{allowed:false}:{allowed:true,leaseId:'l',permissionRevision:1,expiresAt:Date.now()+3000};}});t.after(h.installed.close);
  const r=await h.execute(h.exec(),async dispatch=>{await new Promise(resolve=>dispatch.signal.addEventListener('abort',resolve,{once:true}));return {isError:false,value:'late',content:[]};});assert(stages.includes('recheck'));assert.equal(r.post.kind,'block');
});

test('expired or overlong leases are denied before tool dispatch',async t=>{
  for(const expiresAt of [Date.now()-1,Date.now()+60000]){const h=harness({authorize:async()=>({allowed:true,leaseId:'l',permissionRevision:1,expiresAt})});t.after(h.installed.close);const r=await h.execute(h.exec());assert.equal(r.pre.kind,'deny');}
});
