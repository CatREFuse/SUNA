import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {createDelegatedCodexRunner} from '../plugins/codex-run/delegated-codex-runner.mjs';
import {createLocalDevelopmentRunner} from '../plugins/codex-run/local-development-backends.mjs';

function runtimeChild(run){
  const stdout=new PassThrough(),stderr=new PassThrough(),stdin=new PassThrough();
  const exited=new Promise((resolve,reject)=>setImmediate(async()=>{
    try{resolve(await run(stdout,stderr));}
    catch(error){reject(error);}
    finally{stdout.end();stderr.end();stdin.end();}
  }));
  return {stdout,stderr,stdin,exited,once(...args){return stdout.once(...args);},async stop(){await exited;}};
}

for(const fullAccess of [false,true])test(`Codex mirrors runtime policy and preserves arguments, cwd, and structured exit (full access: ${fullAccess})`,async t=>{
  const state=await mkdtemp(path.join(tmpdir(),'suna-runtime-caller-test-'));
  t.after(()=>rm(state,{recursive:true,force:true}));
  const cwd='/not-a-client-path/中文 Project';
  const prompt="inspect 'x'; preserve \n quoted content";
  const signal=new AbortController().signal;
  let calls=0,closed=0;
  const run=createDelegatedCodexRunner({
    executable:'configured-codex',jobRoot:state,
    openModelSession:async()=>({baseURL:'http://127.0.0.1:12345/v1',model:'fixture',apiKey:'mock_local_relay_token_098765',close:async()=>{closed++;}}),
  });
  const receipt=await run({taskId:'fixture',revision:1,projectRoot:cwd,prompt,signal,assertCurrent:()=>true,
    runtimeProcess:{launch:async spec=>{
      calls++;
      assert.equal(spec.executable,'configured-codex');
      assert.equal(spec.cwd,cwd);
      assert.equal(spec.requireRuntimePolicy,true);
      assert(spec.argv.includes('app-server'));
      assert(!spec.argv.includes('danger-full-access'));
      assert(!spec.argv.includes(prompt));
      assert.deepEqual(Object.keys(spec.env).sort(),['CODEX_HOME','HOME','SUNA_CODEX_RELAY_TOKEN','TMPDIR']);
      const stdout=new PassThrough(),stderr=new PassThrough(),stdin=new PassThrough();
      let resolveExit;
      const exited=new Promise(resolve=>{resolveExit=resolve;});
      const emit=value=>stdout.write(JSON.stringify(value)+'\n');
      stdin.on('data',chunk=>{
        const event=JSON.parse(chunk);
        if(event.method==='initialize'){
          stderr.write(Buffer.alloc(600*1024));
          emit({id:event.id,result:{}});
        }
        if(event.method==='thread/start'){
          assert.equal(event.params.cwd,cwd);
          emit({id:event.id,result:{thread:{id:'thread-fixture'}}});
        }
        if(event.method==='turn/start'){
          assert.equal(event.params.cwd,cwd);
          assert.equal(event.params.input[0].text,prompt);
          assert.equal(event.params.approvalPolicy,'never');
          assert.deepEqual(event.params.sandboxPolicy,fullAccess?{type:'dangerFullAccess'}:{type:'externalSandbox',networkAccess:'restricted'});
          emit({id:event.id,result:{turn:{id:'turn-fixture'}}});
          for(const [method,item] of [
            ['item/completed',{type:'commandExecution',id:'item_1',command:'fixture arg',exitCode:23}],
            ['item/completed',{type:'agentMessage',id:'item_2',text:'fixture summary'}],
            ['turn/completed',undefined],
          ])emit({method,params:{threadId:'thread-fixture',turnId:'turn-fixture',item,turn:{id:'turn-fixture',status:'completed'}}});
        }
      });
      stdin.on('end',()=>{stdout.end();stderr.end();resolveExit({code:0,signal:null});});
      return {stdout,stderr,stdin,exited,async stop(){stdin.end();await exited;},
        ...(fullAccess?{runtimePolicy:{mode:'danger-full-access'}}:{outerSandbox:{mode:'workspace-write',networkAccess:'restricted'}})};

    }},
  });
  assert.equal(receipt.processExitCode,0);
  assert.deepEqual(receipt.commandExitCodes,[23]);
  assert.equal(receipt.output,'fixture summary');
  assert.equal(calls,1);
  assert.equal(closed,1);
});

test('Runtime rejection is propagated without fallback, and missing runtime fails before relay setup',async t=>{
  const state=await mkdtemp(path.join(tmpdir(),'suna-runtime-denied-'));
  t.after(()=>rm(state,{recursive:true,force:true}));
  const denied=Object.assign(new Error('runtime rejected launch'),{code:'RUNTIME_NATIVE_DENIED'});
  let sessions=0,launches=0;
  const run=createDelegatedCodexRunner({executable:'/usr/bin/false',jobRoot:state,
    openModelSession:async()=>{sessions++;return {baseURL:'http://127.0.0.1:12345/v1',model:'fixture',apiKey:'mock_local_relay_token_098765'};}});
  const input={taskId:'fixture',revision:1,projectRoot:'/not-a-client-path',prompt:'test',signal:new AbortController().signal,assertCurrent:()=>true};
  await assert.rejects(run(input),{code:'RUNTIME_PERMISSION_UNAVAILABLE'});
  assert.equal(sessions,0);
  await assert.rejects(run({...input,runtimeProcess:{launch:async()=>{launches++;throw denied;}}}),error=>error===denied);
  assert.equal(sessions,1);
  assert.equal(launches,1);
});

test('Alternate CLI launches with a runtime-owned cwd and normal ordered argv',async t=>{
  const state=await mkdtemp(path.join(tmpdir(),'suna-runtime-cli-test-'));
  t.after(()=>rm(state,{recursive:true,force:true}));
  const cwd='/runtime-only workspace';
  const prompt='run npm test exactly';
  const run=createLocalDevelopmentRunner({jobRoot:state,executables:{gemini:'gemini-configured'}});
  const receipt=await run({backend:'gemini',taskId:'fixture',revision:1,projectRoot:cwd,prompt,signal:new AbortController().signal,assertCurrent:()=>true,
    runtimeProcess:{launch:async spec=>{
      assert.equal(spec.executable,'gemini-configured');
      assert.equal(spec.cwd,cwd);
      assert.deepEqual(spec.argv,['--output-format','json','--prompt',prompt]);
      assert(!Object.hasOwn(spec.env,'PATH'));
      return runtimeChild(async(stdout,stderr)=>{
        stderr.write('runtime failure');
        return {code:17,signal:null};
      });
    }},
  });
  assert.equal(receipt.ok,false);
  assert.equal(receipt.processExitCode,17);
});
for(const proof of [
  {},
  {outerSandbox:{mode:'danger-full-access',networkAccess:'enabled'}},
  {runtimePolicy:{mode:'danger-full-access'},outerSandbox:{mode:'workspace-write',networkAccess:'restricted'}},
])test('Codex never sends a turn with missing, invalid or contradictory runtime proof',async t=>{
  const state=await mkdtemp(path.join(tmpdir(),'suna-runtime-attestation-test-'));
  t.after(()=>rm(state,{recursive:true,force:true}));
  let rpcBytes=0,stopped=0;
  const stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough();
  stdin.on('data',chunk=>rpcBytes+=chunk.length);
  const run=createDelegatedCodexRunner({executable:'codex',jobRoot:state,
    openModelSession:async()=>({baseURL:'http://127.0.0.1:12345/v1',model:'fixture',apiKey:'mock_local_relay_token_098765'})});
  await assert.rejects(run({taskId:'fixture',revision:1,projectRoot:'/runtime-only',signal:new AbortController().signal,
    assertCurrent:()=>true,prompt:'fixture',runtimeProcess:{launch:async()=>({
      stdin,stdout,stderr,exited:Promise.resolve({code:0,signal:null}),
      ...proof,
      async stop(){stopped++;},
    })}}),{code:'CODEX_SANDBOX_UNAVAILABLE'});
  assert.equal(rpcBytes,0);
  assert.equal(stopped,1);
});
