import test from 'node:test';
import assert from 'node:assert/strict';
import {parse} from 'sh-syntax';
import {inspectShellCommand} from '../plugins/suna-dsh/destructive-shell-command.mjs';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {snapshotPushGrant,installDirectCommandPolicy} from '../plugins/suna-dsh/native-push-scope.mjs';
import {installRuntimeNativeExecution} from '../plugins/suna-dsh/runtime-native-permissions.mjs';

function fixture(t){
 const hooks=new Map(),agent={},signal=new AbortController(),scope={workspace:'/isolated/project',signal:signal.signal},seen=[],guards=[];
 const shell={resolve(request){seen.push(request);return request}};
 const ctx={get:name=>name==='shell'?shell:undefined,on(name,fn,{prepend}={}){const list=hooks.get(name)??[];prepend?list.unshift(fn):list.push(fn);hooks.set(name,list);return()=>{const i=list.indexOf(fn);if(i>=0)list.splice(i,1)}},tools:{guard(fn){guards.push(fn);return()=>{}}}};
 const bind=installDirectCommandPolicy(ctx,{inspect:command=>inspectShellCommand(parse,command),isClient:exec=>exec.name==='send_message'});bind(agent,scope);
 const runtime=installRuntimeNativeExecution(ctx,{run:{},agent,enabledNames:['bash'],clientNames:['send_message'],signal:signal.signal});t.after(()=>runtime.close());
 const invoke=(name,exec,last)=>{const list=hooks.get(name)??[];const next=i=>i<list.length?list[i](exec,()=>next(i+1)):last();return next(0)};
 return {agent,shell,seen,scope,exec:command=>({agent,name:'bash',arguments:Object.freeze({command,workdir:'.'}),signal:signal.signal,token:{},callId:'call',rootCallId:'root'}),pre:(exec,last)=>invoke('tools/pre-execute',exec,last),execute:exec=>invoke('tools/execute',exec,()=>shell.resolve(exec.arguments)),guard:exec=>guards.map(fn=>fn(exec)).find(Boolean)};
}
test('split and quoted-equals diagnostic syntax retain identical downstream decisions and exact source',async t=>{
 const f=fixture(t);
 for(const command of ['git --git-dir "$GIT_DIR" status --short','git --git-dir="$GIT_DIR" status --short','git --work-tree "$ROOT" status --short','git --work-tree="$ROOT" status --short']){
  for(const kind of ['allow','deny','ask']){
   const exec=f.exec(command),decision={kind,reason:'Original DSH directory and approval decision',info:{source:'DSH'}};let reached=0;
   assert.equal(await f.pre(exec,async()=>{reached++;return decision}),decision);assert.equal(reached,1);assert.equal(exec.arguments.command,command);
   if(kind==='allow'){assert.equal(f.guard(exec),undefined);await f.execute(exec);assert.equal(f.seen.at(-1).command,command)}
   else if(kind==='deny'){await assert.rejects(f.execute(exec));assert.ok(f.guard(exec)===undefined)}
  }
 }
});
test('quotes remain data, unknown stays unexecuted, and no unavailable approval UI is advertised',async t=>{
 const f=fixture(t),decision={kind:'allow'};
 assert.equal(await f.pre(f.exec('printf "%s" \'git push --force\''),async()=>decision),decision);
 for(const command of ['git "$subcommand"','git --git-dir=$GIT_DIR status','git --git-dir="$@" status','git --git-dir="$GIT_DIR" push origin HEAD','bash -lc "git push origin HEAD"','printf ok; echo "unterminated']){
  let reached=0;const result=await f.pre(f.exec(command),async()=>{reached++;return decision});assert.equal(reached,0,command);assert.equal(result.info.code,'SUNA_SHELL_UNVERIFIED');assert.match(result.reason,/不提供确认放行入口/);assert.match(result.reason,/保留引号和操作数/);assert.doesNotMatch(result.reason,/请将 Git 推送/);
 }
});
test('real push still requires its own grant and destructive commands never become diagnostics',async t=>{
 const f=fixture(t);
 for(const [command,code] of [['git push origin HEAD','SUNA_PUSH_SCOPE'],['git push --force origin HEAD','SUNA_DESTRUCTIVE_COMMAND'],['rm -rf target','SUNA_DESTRUCTIVE_COMMAND'],['git reset --hard','SUNA_DESTRUCTIVE_COMMAND'],['git --git-dir="$(rm -rf target)" status','SUNA_DESTRUCTIVE_COMMAND']]){
  const result=await f.pre(f.exec(command),async()=>assert.fail('must not reach DSH execution'));assert.equal(result.kind,'deny');assert.equal(result.info.code,code,command);
 }
 assert.equal(f.seen.length,0);
});

test('quoted reported push does not become a canonical push grant',async()=>{
 const signal=new AbortController().signal;
 assert.equal(await snapshotPushGrant({id:'quoted',text:'他说“把刚才的提交推上去”'},'/isolated/project','workspace-write',signal),undefined);
});

test('known status forms execute identically in a new local-only fixture, without any remote',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'suna-status-syntax-'));t.after(()=>rm(dir,{recursive:true,force:true}));const run=promisify(execFile);
 await run('git',['init',dir],{env:{PATH:process.env.PATH,HOME:dir,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}});await writeFile(path.join(dir,'marker.txt'),'fixture only');
 const env={PATH:process.env.PATH,HOME:dir,ROOT:dir,GIT_DIR:path.join(dir,'.git'),GIT_OPTIONAL_LOCKS:'0',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',LC_ALL:'C'};
 const outputs=[];
 for(const command of ['git --no-optional-locks --git-dir "$GIT_DIR" status --porcelain=v1','git --no-optional-locks --git-dir="$GIT_DIR" status --porcelain=v1']){
  assert.equal((await inspectShellCommand(parse,command)).operation,undefined);
  outputs.push((await run('/bin/bash',['--noprofile','--norc','-c',command],{cwd:dir,env})).stdout);
 }
 assert.deepEqual(outputs,['?? marker.txt\n','?? marker.txt\n']);
});
