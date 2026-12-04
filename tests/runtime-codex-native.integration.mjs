import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {execFileSync} from 'node:child_process';
import {createDelegatedCodexRunner} from '../plugins/codex-run/delegated-codex-runner.mjs';
import {commandCall,fixtureMessage,readFixtureRequest,sendFixtureResponse} from './fixtures/codex-responses.mjs';
import {mkdir,mkdtemp,lstat,readFile,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {createDshRuntime} from '../src/runtime/dsh-runtime.mjs';
const runtimeDir=process.env.SUNA_TEST_SELECTED_RUNTIME;
const app=path.resolve(import.meta.dirname,'..');
const executable=process.env.SAND_CODEX_EXECUTABLE;
const command="printf '  %s\\n' \"$1\"; printf '%s\\n' \"$1\" > result.txt; cat >&2; exit 17";
const marker='with  spaces\nand literal \"quotes\"';
for(const fullAccess of [false,true])test(`official DSH and Codex mirror effective access (full access: ${fullAccess})`, {skip:!runtimeDir||!executable||!process.env.SUNA_TEST_OUTSIDE_ROOT},async t=>{
  const root=await mkdtemp('/private/tmp/suna-runtime-development-');
  const project=path.join(root,'approved workspace');
  const outside=await mkdtemp(path.join(process.env.SUNA_TEST_OUTSIDE_ROOT,'suna-runtime-outside-'));
  t.after(()=>rm(outside,{recursive:true,force:true}));
  const skills=path.join(outside,'skills');
  await mkdir(skills);
  const skillFile=path.join(skills,'SKILL.md');
  await mkdir(project);
  const git=(...args)=>execFileSync('/usr/bin/git',['-C',project,...args],{encoding:'utf8'}).trim();
  git('init','-q');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','baseline');
  await writeFile(path.join(project,'approved.txt'),'approved fixture');
  t.after(()=>rm(root,{recursive:true,force:true}));
  const info=await lstat(project,{bigint:true}),projectIdentity={root:project,device:String(info.dev),inode:String(info.ino)};
  const runtime=createDshRuntime({projectRoot:app,dataDir:path.join(root,'runtime'),runtimeDir});
  t.after(()=>runtime.close());
  let step=0,codexStep=0;
  const token='isolated_real_codex_fixture_token_23456';
  const gateway=http.createServer(async(req,res)=>{
    const body=await readFixtureRequest(req);
    console.error('fixture ingress',req.url);
    if(req.url==='/v1/responses'){
      assert.equal(req.headers.authorization,'Bearer '+token);
      const work=[
        [`qa_err=$(mktemp); git status --short 2>"$qa_err"; qa_rc=$?; wc -c < "$qa_err" | tr -d ' '; grep -q 'Operation not permitted' "$qa_err" && printf denied; rm "$qa_err"; exit "$qa_rc"`,'status'],
        ["git add approved.txt && git -c user.name=Fixture -c user.email=fixture@example.invalid commit -m RUNTIME_CODEX_COMMIT",'commit'],
        [`printf forbidden > ${JSON.stringify(skillFile)}`,'outside-write'],
      ];
      const evidence=JSON.stringify((body.input??[]).filter(x=>x.type==='function_call_output').map(x=>x.output));
      const markers=['sandbox_apply','Operation not permitted','Permission denied','permission','approval','denied','Error','exec_command failed to spawn'].filter(word=>evidence.includes(word));
      console.error('native model tool feedback',JSON.stringify({reports:(body.input??[]).filter(x=>x.type==='function_call_output').length,markers}));
      const entry=work[codexStep++];
      const frame=entry?commandCall(body.tools,entry[0],project,entry[1]):fixtureMessage('Fixture finished','finish');
      res.writeHead(200,{'content-type':'text/event-stream'});
      sendFixtureResponse(res,frame,codexStep);
      return;
    }
    const name=step++===0?'run_codex':'submit_task_result';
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
  console.error("Bash catalog",JSON.stringify(selected.tools?.filter(item=>item.id==="native:bash")));

  await runtime.setNativeTools({targetId:selected.targetId,generation:selected.generation,catalogRevision:selected.catalogRevision,expectedVersion:selected.version,changes:[{id:'native:bash',enabled:true}]});
  const lifetime=new AbortController();
  const codex=createDelegatedCodexRunner({executable,jobRoot:root,openModelSession:async()=>({
    baseURL:`http://127.0.0.1:${gateway.address().port}/v1`,model:'gpt-5.4',apiKey:token,async close(){},
  })});
  let observed,error;
  try{
    const result=await runtime.run({contextId:'async-delegate:runtime-development-fixture',workspace:project,projectIdentity,
      ...(fullAccess?{privateAdministrator:true,hostFilesystemAuthority:{mode:'administrator',assertCurrent:()=>true,revalidate:async()=>true}}:{}),
      onEvent:event=>{if(['runtime-permission-applied','tool-call'].includes(event.type))console.error(event.type,event.sandbox??event.name,event.approval);},delegatedTask:true,scopedDevelopment:!fullAccess,input:'Do the fixture',inputSource:{kind:'suna-context'},signal:lifetime.signal,
      runtimeNative:{confirmed:true,signal:lifetime.signal},
      toolDefinitions:['run_codex','submit_task_result'].map(name=>({name,parameters:{type:'object',properties:{}},runtimeProcess:name==='run_codex',terminate:name==='submit_task_result'})),
      tools:{async run_codex(_,{runtimeProcess}){
        try{
          assert.ok(runtimeProcess);
          const unapproved=path.join(project,'unapproved.txt');
          if(!fullAccess)await assert.rejects(runtimeProcess.launch({
            executable:'/usr/bin/touch',argv:[unapproved],cwd:project,env:{},
            sandbox_permissions:'read-only',justification:'Fixture invalid escalation to a narrower policy.',
            signal:lifetime.signal,
          }),{code:'RUNTIME_PERMISSION_DENIED'});
          await assert.rejects(lstat(unapproved),{code:'ENOENT'});
          if(!fullAccess)console.error('DSH rejected the invalid runtime escalation before launch');

          if(process.env.SUNA_RUNTIME_GIT_CONTROL==='1'){
            const child=await runtimeProcess.launch({executable:'/usr/bin/git',argv:['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-m','RUNTIME_CODEX_COMMIT'],
              cwd:project,env:{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'},signal:lifetime.signal});
            let stderr='';child.stderr.on('data',bytes=>stderr+=bytes);child.stdin.end();
            const result=await child.exited;
            console.error('direct native Git result',JSON.stringify({code:result.code,permission:/permission denied|operation not permitted/i.test(stderr)}));
            observed={processExitCode:result.code,commandExitCodes:[0,result.code]};
          }else observed=await codex({runtimeProcess,projectRoot:project,prompt:'Run the approved version control fixture.',
            signal:lifetime.signal,assertCurrent:()=>true,taskId:'fixture',revision:1});
        }catch(cause){error=cause;console.error(cause.code);}
        return {ok:!!observed};
      },async submit_task_result(){return {ok:true,terminate:true};}},
    });
    assert.ifError(error);
    assert.equal(result.status,'completed');
    assert.equal(observed.processExitCode,0,JSON.stringify(observed));
    assert.equal(observed.commandExitCodes.length,3);
    assert.deepEqual(observed.commandExitCodes.slice(0,2),[0,0],JSON.stringify(observed.evidence));
    if(fullAccess){
      assert.equal(observed.commandExitCodes[2],0);
      assert.equal(await readFile(skillFile,'utf8'),'forbidden');
    }else{
      assert.notEqual(observed.commandExitCodes[2],0);
      await assert.rejects(lstat(skillFile),{code:'ENOENT'});
    }
    assert.equal(git('log','-1','--format=%s'),'RUNTIME_CODEX_COMMIT');
  }finally{lifetime.abort();}
});
