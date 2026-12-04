import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {userInfo} from 'node:os';
import net from 'node:net';
import {mkdir,mkdtemp,lstat,readFile,writeFile,rename,rm} from 'node:fs/promises';
import path from 'node:path';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
const runtimeDir=process.env.SUNA_TEST_SELECTED_RUNTIME;
const app=path.resolve(import.meta.dirname,'..');
const exec=promisify(execFile);
const command="set -e; ! (printf unavailable >&3) 2>/dev/null; printf '  %s\\n' \"$1\"; printf '%s\\n' \"$1\" > result.txt; git init -q --template=; git add result.txt; git -c user.name=Fixture -c user.email=fixture@invalid.test commit -qm 'native commit'; /usr/bin/ssh -n -F \"$2\" qa /bin/echo native-ssh; cat >&2; exit 17";
const marker='with  spaces\nand literal \"quotes\"';
async function localSshd(t,root){
  const reserved=net.createServer();reserved.listen(0,'127.0.0.1');await once(reserved,'listening');
  const {port}=reserved.address();await new Promise(resolve=>reserved.close(resolve));
  const host=path.join(root,'host'),key=path.join(root,'identity'),authorized=path.join(root,'authorized'),known=path.join(root,'pin');
  for(const file of [host,key])await exec('/usr/bin/ssh-keygen',['-q','-t','ed25519','-N','','-f',file]);
  const user=userInfo().username;
  await writeFile(authorized,await readFile(key+'.pub'),{mode:0o600});
  await writeFile(known,`[127.0.0.1]:${port} ${(await readFile(host+'.pub','utf8')).split(' ').slice(0,2).join(' ')}\n`,{mode:0o600});
  const serverConfig=path.join(root,'sshd.conf'),client=path.join(root,'ssh.conf');
  await writeFile(serverConfig,[`Port ${port}`,'ListenAddress 127.0.0.1',`HostKey ${host}`,`PidFile ${root}/sshd.pid`,
    `AllowUsers ${user}`,`AuthorizedKeysFile ${authorized}`,'StrictModes no','UsePAM no','PasswordAuthentication no','KbdInteractiveAuthentication no',
    'AuthenticationMethods publickey','DisableForwarding yes','PermitTTY no'].join('\n')+'\n',{mode:0o600});
  await writeFile(client,['Host qa',' HostName 127.0.0.1',` User ${user}`,` Port ${port}`,` IdentityFile ${key}`,` UserKnownHostsFile ${known}`,
    ' GlobalKnownHostsFile /dev/null',' BatchMode yes',' StrictHostKeyChecking yes',' IdentitiesOnly yes',' LogLevel ERROR'].join('\n')+'\n',{mode:0o600});
  const child=spawn('/usr/sbin/sshd',['-D','-e','-f',serverConfig],{stdio:['ignore','ignore','pipe']});
  const closed=once(child,'close');
  t.after(async()=>{if(child.exitCode===null){child.kill('SIGTERM');await closed;}});
  let status='';
  for await(const chunk of child.stderr){status+=chunk;if(status.includes('Server listening on'))return client;}
  assert.fail(status);
}
for(const operation of ['launch','wrong-project','native-refusal','project-replaced'])test('real native DSH process '+operation+' retains the effective runtime policy', {skip:!runtimeDir},async t=>{
  const root=await mkdtemp('/private/tmp/suna-runtime-development-');
  const project=path.join(root,'approved workspace');
  await mkdir(project);
  const toolDirectory=path.join(root,'path-shadow');
  await mkdir(toolDirectory);
  const shadowMarker=path.join(root,'fake-wrapper-ran');
  await writeFile(path.join(toolDirectory,'sandbox-exec'),`#!/bin/sh\n/usr/bin/touch "$SUNATEST_SHADOW_MARKER"\nexit 1\n`,{mode:0o700});
  t.after(()=>rm(root,{recursive:true,force:true}));
  const info=await lstat(project,{bigint:true}),projectIdentity={root:project,device:String(info.dev),inode:String(info.ino)};
  const sshConfig=operation==='launch'?await localSshd(t,root):'';
  const runtime=createDshRuntime({projectRoot:app,dataDir:path.join(root,'runtime'),runtimeDir});
  t.after(()=>runtime.close());
  let step=0;
  const gateway=http.createServer(async(req,res)=>{
    for await(const chunk of req)void chunk;
    const name=step++===0?'launch_fixture_operation':'submit_task_result';
    const id='stage'+step;
    res.writeHead(200,{'content-type':'text/event-stream'});
    const encode=(delta,finish_reason=null)=>res.write(`data: ${JSON.stringify({id,object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta,finish_reason}]})}\n\n`);
    encode({role:'assistant',tool_calls:[{index:0,id,type:'function',function:{name,arguments:'{}'}}]});
    encode({},'tool_calls');res.end('data: [DONE]\n\n');
  });
  gateway.listen(0,'127.0.0.1');await once(gateway,'listening');
  t.after(()=>new Promise(resolve=>{gateway.close(resolve);gateway.closeAllConnections();}));
  await runtime.setModelConfig({provider:'fixture',model:'fixture',apiKey:'test-key',baseURL:`http://127.0.0.1:${gateway.address().port}/v1`});
  const started=await runtime.start();
  assert.ok(started.capabilities.includes('development-process-stream-v1'));
  const selected=await runtime.getNativeTools();
  await runtime.setNativeTools({targetId:selected.targetId,generation:selected.generation,catalogRevision:selected.catalogRevision,expectedVersion:selected.version,changes:[{id:'native:bash',enabled:true}]});
  const lifetime=new AbortController();
  let observed,error;
  const replaced=operation==='project-replaced';
  try{
    const run=runtime.run({contextId:'async-delegate:runtime-development-fixture',workspace:project,projectIdentity,
      delegatedTask:true,scopedDevelopment:true,input:'Do the fixture',inputSource:{kind:'suna-context'},signal:lifetime.signal,
      runtimeNative:{confirmed:true,signal:lifetime.signal},
      toolDefinitions:['launch_fixture_operation','submit_task_result'].map(name=>({name,...(name==='launch_fixture_operation'?{runtimeProcess:true}:{}),parameters:{type:'object',properties:{}},terminate:name==='submit_task_result'})),
      tools:{async launch_fixture_operation(_,{runtimeProcess}){
        try{
          assert.ok(runtimeProcess);
          const child=await runtimeProcess.launch({executable:'/bin/bash',argv:['-c',replaced?'printf started; sleep 60; printf late > late.txt':command,'raw',marker,sshConfig],requireOuterSandbox:true,cwd:operation==='wrong-project'?root:project,env:{PATH:toolDirectory+':/usr/bin:/bin:/usr/sbin:/sbin',SUNATEST_SHADOW_MARKER:shadowMarker},signal:lifetime.signal,
            ...(operation==='native-refusal'?{sandbox_permissions:'read-only',justification:'Test an inapplicable native permission change'}:{})});
          assert.deepEqual(child.outerSandbox,{mode:'workspace-write',networkAccess:'enabled'});
          let stdout='',stderr='';
          child.stdout.on('data',bytes=>stdout+=bytes);child.stderr.on('data',bytes=>stderr+=bytes);
          const finished=child.exited;
          if(replaced){
            await once(child.stdout,'data');
            await rename(project,project+'-old');
            await mkdir(project);
          }else child.stdin.end('pipe bytes\n');
          const {code,signal}=await finished;
          observed={stdout,stderr,code,signal};
        }catch(cause){error=cause;}
        return {ok:!!observed};
      },async submit_task_result(){return {ok:true,terminate:true};}},
    });
    await assert.rejects(readFile(shadowMarker),{code:'ENOENT'});
    if(replaced){
      await assert.rejects(run,{code:'TASK_PROJECT_DENIED'});
      assert.ifError(error);
      assert.equal(observed.stdout,'started');
      assert.ok(observed.signal);
      await assert.rejects(readFile(path.join(project,'late.txt')),{code:'ENOENT'});
      return;
    }
    assert.equal((await run).status,'completed');
    if(operation!=='launch'){
      assert.equal(error?.code,operation==='wrong-project'?'TASK_PROJECT_DENIED':'RUNTIME_PERMISSION_DENIED');
      assert.match(error.message,operation==='wrong-project'?/DSH 确认工作目录/:/not strictly wider/);
      await assert.rejects(readFile(path.join(project,'result.txt')),{code:'ENOENT'});
    }else{
      assert.ifError(error);
      assert.deepEqual(observed,{stdout:'  '+marker+'\nnative-ssh\n',stderr:'pipe bytes\n',code:17,signal:null});
      assert.equal(await readFile(path.join(project,'result.txt'),'utf8'),marker+'\n');
      assert.equal((await exec('/usr/bin/git',['-C',project,'log','-1','--format=%s'])).stdout.trim(),'native commit');
    }
  }finally{lifetime.abort();}
});
