import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {realpath} from 'node:fs/promises';
import {installNativeExecution} from '../plugins/suna-dsh/native-execution.mjs';

function fixture(t,{mode='workspace-write',authorize,policyAvailable=true}={}){
 const hooks=new Map(),requests=[],approvals=[],shellCalls=[];let guard,sequence=0,currentMode=mode,tool;
 const agent={id:'isolated-native-agent',session:{header:{cwd:'/fixture-workspace'}}};
 const policy={resolve:()=>({mode:currentMode,workspaceRoot:'/fixture-workspace'})};
 const ctx={
  on(name,fn){hooks.set(name,fn);return()=>hooks.delete(name);},
  get(name){return name==='sandboxPolicy'?(policyAvailable?policy:undefined):name==='approval'?{request:async spec=>{approvals.push(spec);return 'allowed-once';}}:undefined;},
  tools:{guard(fn){guard=fn;return()=>{guard=undefined;};},register(value){tool=value;return()=>{};}},
  systemPrompt:{section(){},getSectionOrder:()=>1},shellEnv:{collect:()=>({})},workingDirectory:{ensure:async()=>'/fixture-workspace'},
  shell:{sandboxMode:'workspace-write',resolve:request=>({...request,workdir:'/fixture-workspace',timeoutMs:1000}),execute:async request=>{
   shellCalls.push(request);return {result:async()=>({exitCode:0,signal:null,aborted:false,timedOut:false,timeoutMs:1000,stdout:{text:'fixture result',truncated:false},stderr:{text:'',truncated:false},sandbox:{mode:request.sandboxPolicy.mode,enforcement:'full',denied:false}})};
  }},
 };
 const installed=installNativeExecution(ctx,{run:{},agent,enabledNames:['bash','write','edit','read'],clientNames:['send_message'],authorize:async spec=>{
  requests.push(spec);return authorize?authorize(spec):{allowed:true,leaseId:spec.leaseId||'fixture-lease-'+spec.callId,permissionRevision:1,expiresAt:Date.now()+1000};
 }});t.after(installed.close);
 async function invoke(args,{name='bash',beforeGuard,body}={}){
  const callId='call-'+(++sequence),exec=Object.freeze({name,arguments:args,agent,token:Symbol(),callId,rootCallId:callId,signal:new AbortController().signal});
  let nextCalls=0;const pre=await hooks.get('tools/pre-execute')(exec,async()=>{nextCalls++;return {kind:'allow'};});
  let outcome={isError:true,content:[{type:'text',text:pre.reason}]},reason;
  if(pre.kind==='allow'){
   beforeGuard?.();reason=guard(exec);
   if(!reason){const dispatch={...exec};outcome=await hooks.get('tools/execute')(dispatch,()=>body?body(dispatch):tool.execute(args,dispatch));}
  }
  // Official ToolRuntime sends pre denials through post-execute as well.
  const post=await hooks.get('tools/post-execute')(exec,outcome,async()=>({kind:'accept'}));hooks.get('tools/result')(exec,outcome);
  return {pre,post,outcome,reason,nextCalls};
 }
 return {ctx,requests,approvals,shellCalls,invoke,setMode:value=>{currentMode=value;}};
}
const args={description:'Read fixture command output',command:'printf fixture'};
const assertUnsupported=result=>{
 assert.equal(result.pre.kind,'deny');assert.equal(result.nextCalls,0);assert.match(result.pre.reason,/不支持 sandbox_permissions 权限变更/);assert.match(result.pre.reason,/未进入审批/);
 assert.equal(result.post.kind,'block');assert.match(JSON.stringify(result.post),/不支持 sandbox_permissions 权限变更/);assert.doesNotMatch(JSON.stringify(result.post),/未获授权|授权已失效/);
};
async function officialBash(h){
 const root=path.resolve(process.env.SUNA_TEST_RUNTIME_DIR||'runtime/dsh');
 const cli=createRequire(await realpath(path.join(root,'node_modules/@deepseek-ai/dsh/lib/bin.js')));
 const require=createRequire(cli.resolve('@deepseek-ai/dsh-base/package.json'));
 const module=await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-tool-bash')).href);
 module.apply(h.ctx,{enableRunInBackground:false,promoteOnTimeout:false});
}

test('unsupported sandbox targets stop before SUNA authorization, downstream gates, official approval and body',async t=>{
 const h=fixture(t,{authorize:()=>{throw Error('unsupported call reached authorization');}});
 for(const sandbox_permissions of ['danger-full-access','read-only','require_escalated','unknown',null,{},1]){
  const result=await h.invoke({...args,sandbox_permissions,justification:'fixture justification'});assertUnsupported(result);
 }
 assert.equal(h.requests.length,0);assert.equal(h.approvals.length,0);assert.equal(h.shellCalls.length,0);
});

test('workspace-write is denied as widening when the standing session is read-only or unresolved',async t=>{
 for(const config of [{mode:'read-only'},{policyAvailable:false}]){
  const h=fixture(t,config);assertUnsupported(await h.invoke({...args,sandbox_permissions:'workspace-write',justification:'fixture justification'}));
  assert.equal(h.requests.length,0);assert.equal(h.approvals.length,0);assert.equal(h.shellCalls.length,0);
 }
});

test('native names without a supported mode seam cannot smuggle escalation fields',async t=>{
 const h=fixture(t);assertUnsupported(await h.invoke({...args,sandbox_permissions:'workspace-write',justification:'fixture justification'},{name:'read'}));assert.equal(h.requests.length,0);
});

test('official bash danger-full-access is promptly rejected without invoking its approval implementation',async t=>{
 const h=fixture(t);await officialBash(h);
 let timer;try{
  const result=await Promise.race([h.invoke({...args,sandbox_permissions:'danger-full-access',justification:'fixture justification'}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('unsupported mode did not fail promptly')),500);})]);
  assertUnsupported(result);assert.equal(h.approvals.length,0);assert.equal(h.shellCalls.length,0);assert.equal(h.requests.length,0);
 }finally{clearTimeout(timer);}
});

test('official bash ordinary calls and confirmed same-mode calls use original lease checks without approval',async t=>{
 const h=fixture(t);await officialBash(h);
 for(const extra of [{},{sandbox_permissions:'workspace-write'},{sandbox_permissions:'workspace-write',justification:'same standing mode'}]){
  const result=await h.invoke({...args,...extra});assert.equal(result.pre.kind,'allow');assert.equal(result.post.kind,'accept');assert.equal(result.nextCalls,1);
 }
 assert.equal(h.shellCalls.length,3);assert.equal(h.approvals.length,0);assert.deepEqual(h.requests.map(spec=>spec.stage),['before','after','before','after','before','after']);
});

test('ordinary official bash call preserves read-only standing policy and never claims downgrade by parameter',async t=>{
 const h=fixture(t,{mode:'read-only'});await officialBash(h);
 const normal=await h.invoke(args);assert.equal(normal.post.kind,'accept');assert.equal(h.shellCalls[0].sandboxPolicy.mode,'read-only');
 assertUnsupported(await h.invoke({...args,sandbox_permissions:'read-only',justification:'request read-only'}));assert.equal(h.shellCalls.length,1);assert.equal(h.approvals.length,0);
});

test('standing policy tightening between pre-execute and dispatch blocks before official approval',async t=>{
 const h=fixture(t);await officialBash(h);
 const result=await h.invoke({...args,sandbox_permissions:'workspace-write',justification:'same mode initially'},{beforeGuard:()=>h.setMode('read-only')});
 assert.equal(result.pre.kind,'allow');assert.match(result.reason,/不支持 sandbox_permissions/);assert.match(JSON.stringify(result.post),/未进入审批/);assert.doesNotMatch(JSON.stringify(result.post),/授权已失效/);
 assert.equal(h.shellCalls.length,0);assert.equal(h.approvals.length,0);assert.deepEqual(h.requests.map(spec=>spec.stage),['before']);
});

test('sandbox-policy rejection does not revoke a following ordinary call or the Client send tool',async t=>{
 const h=fixture(t);await officialBash(h);assertUnsupported(await h.invoke({...args,sandbox_permissions:'danger-full-access',justification:'fixture'}));
 assert.equal((await h.invoke(args)).post.kind,'accept');let sent=false;
 const client=await h.invoke({sandbox_permissions:'danger-full-access'},{name:'send_message',body:async()=>{sent=true;return {isError:false,value:'sent',content:[]};}});
 assert.equal(sent,true);assert.equal(client.post.kind,'accept');assert.equal(h.approvals.length,0);assert.equal(h.requests.length,2);
});
