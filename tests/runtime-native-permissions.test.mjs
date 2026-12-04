import test from 'node:test';
import assert from 'node:assert/strict';
import {installRuntimeNativeExecution} from '../plugins/suna-dsh/runtime-native-permissions.mjs';
function fixture(t,onDenied){const hooks=new Map(),run={},agent={},controller=new AbortController();let guard;const ctx={on:(event,fn)=>{hooks.set(event,fn);return()=>hooks.delete(event);},tools:{guard:fn=>{guard=fn;return()=>{guard=undefined;};}}};const installed=installRuntimeNativeExecution(ctx,{run,agent,onDenied,enabledNames:['read','bash'],clientNames:['send_message'],signal:controller.signal,authorize:()=>assert.fail('Client must never approve native runtime calls')});t.after(installed.close);const exec=(patch={})=>({name:'bash',token:Symbol(),callId:'call',rootCallId:'call',agent,arguments:{sandbox_permissions:'workspace-write'},signal:new AbortController().signal,...patch});return{hooks,run,agent,controller,installed,exec,guard:value=>guard(value)};}
for(const kind of ['allow','ask','deny'])test(`official DSH ${kind} decision passes through unchanged without a Client lease`,async t=>{
 const f=fixture(t),exec=f.exec(),decision={kind,reason:'official reason',info:{source:'DSH'}};assert.equal(await f.hooks.get('tools/pre-execute')(exec,async()=>decision),decision);
 const post={kind:kind==='deny'?'block':'allow',feedback:[{type:'text',text:'official output'}]};assert.equal(await f.hooks.get('tools/post-execute')(exec,{},async()=>post),post);
 if(kind!=='deny'){const output={bytes:'actual result'};assert.equal(await f.hooks.get('tools/execute')(exec,async()=>output),output);}else await assert.rejects(f.hooks.get('tools/execute')(exec,async()=>assert.fail('denied call cannot execute')));
});
for(const flag of ['canceled','settling','nativeRevoked','authorityRestricted'])test(`run lifecycle ${flag} blocks owned native execution without changing Client send`,async t=>{
 const f=fixture(t),exec=f.exec();await f.hooks.get('tools/pre-execute')(exec,async()=>({kind:'allow'}));f.run[flag]=true;
 assert.equal(typeof f.guard(exec),'string');await assert.rejects(f.hooks.get('tools/execute')(exec,async()=>assert.fail()));assert.equal((await f.hooks.get('tools/post-execute')(exec,{},async()=>assert.fail())).kind,'block');const result={kind:'allow'};assert.equal(await f.hooks.get('tools/pre-execute')(f.exec({name:'send_message'}),async()=>result),result);
});
test('abort reaches an in-flight official operation and prevents a late result',async t=>{
 const f=fixture(t),exec=f.exec();await f.hooks.get('tools/pre-execute')(exec,async()=>({kind:'allow'}));let entered,release;const ready=new Promise(r=>entered=r),held=new Promise(r=>release=r);const pending=f.hooks.get('tools/execute')(exec,async()=>{entered();await held;assert.equal(exec.signal.aborted,true);return 'late';});await ready;f.controller.abort();release();await assert.rejects(pending);assert.equal((await f.hooks.get('tools/post-execute')(exec,{},async()=>assert.fail())).kind,'block');
});
test('foreign Agent, unavailable tool and token replay cannot borrow this run binding',async t=>{
 const f=fixture(t);for(const patch of [{agent:{}},{name:'unmounted'},{signal:AbortSignal.abort()}])assert.equal((await f.hooks.get('tools/pre-execute')(f.exec(patch),async()=>assert.fail())).kind,'deny');const exec=f.exec();await f.hooks.get('tools/pre-execute')(exec,async()=>({kind:'allow'}));f.hooks.get('tools/result')(exec);assert.equal((await f.hooks.get('tools/pre-execute')(exec,async()=>assert.fail())).kind,'deny');
});
test('revocation during DSH approval prevents dispatch without replacing ordinary DSH decisions',async t=>{
 const f=fixture(t),exec=f.exec();assert.equal((await f.hooks.get('tools/pre-execute')(exec,async()=>{f.installed.revoke();return{kind:'allow'};})).kind,'deny');await assert.rejects(f.hooks.get('tools/execute')(exec,async()=>assert.fail()));
});

import {createRuntimeNativeLifecycle} from '../plugins/suna-dsh/runtime-native-permissions.mjs';
test('missing Client heartbeat expires native lifecycle permanently without a per-tool permission decision',()=>{
 let at=1000,callback,expired=0,cleared=0;const life=createRuntimeNativeLifecycle({onExpired:()=>expired++,now:()=>at,ttlMs:1000,setTimer:fn=>{callback=fn;return 1;},clearTimer:()=>cleared++});at=1999;assert.equal(life.alive(),true);assert.equal(life.heartbeat().expiresAt,2999);at=2999;assert.equal(life.alive(),false);assert.equal(expired,1);assert.equal(life.heartbeat().active,false);callback();assert.equal(expired,1);assert(cleared>0);
});
test('normal lifecycle close clears its timer without reporting expiration',()=>{let expired=0;const life=createRuntimeNativeLifecycle({onExpired:()=>expired++});life.close();assert.equal(life.alive(),false);assert.equal(life.heartbeat().active,false);assert.equal(expired,0);});

test('only the first native denial records a fixed reason without call arguments or tool text',async t=>{
 const reasons=[],f=fixture(t,reason=>reasons.push(reason));
 for(const name of ['private-sentinel','another-unmounted-tool']){
  const result=await f.hooks.get('tools/pre-execute')(f.exec({name}),async()=>assert.fail());
  assert.equal(result.kind,'deny');
 }
 assert.deepEqual(reasons,['tool-not-mounted']);
});
