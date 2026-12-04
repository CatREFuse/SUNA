import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import {runCodexAppTurn} from './codex-app-turn.mjs';
import {observedCommand,completeCommand} from './command-evidence.mjs';
import {runtimeProcessResult} from './runtime-process-handle.mjs';

const fail=code=>{throw Object.assign(new Error(code),{code});};
const safeModel=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/u.test(value);
const quote=JSON.stringify;
export function createDelegatedCodexRunner({executable,jobRoot,openModelSession,onDiagnostic=()=>{}}={}){
  if(typeof openModelSession!=='function'||!path.isAbsolute(jobRoot??''))throw new TypeError('Host model session and job root required');
  const active=new Set();
  return async function run(input){
    const {taskId,revision,prompt,signal,runtimeProcess}=input;
    if(typeof runtimeProcess?.launch!=='function')fail('RUNTIME_PERMISSION_UNAVAILABLE');
    const key=JSON.stringify([taskId,revision]);
    if(active.has(key))fail('CODEX_TASK_BUSY');
    const life=new AbortController(),runSignal=AbortSignal.any([life.signal,signal]);
    const check=()=>{runSignal.throwIfAborted();if(input.assertCurrent()===false)fail('TASK_PROJECT_DENIED');};
    let state,session,child,processResult,primaryError,successful=false,settled=false;
    active.add(key);
    try{
      check();
      const binary=typeof executable==='function'?await executable():executable;
      const project=input.projectRoot;
      await mkdir(jobRoot,{recursive:true,mode:0o700});
      state=await mkdtemp(path.join(jobRoot,'suna-codex-task-'));
      const config=path.join(state,'codex'),home=path.join(state,'home'),tmp=path.join(state,'tmp');
      await Promise.all([config,home,tmp].map(directory=>mkdir(directory,{mode:0o700})));
      const verification=await runtimeProcess.prepareVerification?.({cwd:project,selectors:input.verification,signal:runSignal});
      session=await openModelSession({...input,signal:runSignal});
      check();
      const endpoint=new URL(session.baseURL);
      if(endpoint.protocol!=='http:'||endpoint.hostname!=='127.0.0.1'||!endpoint.port||endpoint.pathname!=='/v1'||
        endpoint.username||endpoint.password||endpoint.search||endpoint.hash||!safeModel(session.model)||
        typeof session.apiKey!=='string'||!/^[A-Za-z0-9_-]{24,200}$/u.test(session.apiKey))fail('CODEX_PROVIDER_UNAVAILABLE');
      const restrictions=[
        'model_provider="suna_local"','mcp_servers={}','plugins={}','web_search="disabled"','project_doc_max_bytes=0',
        'shell_environment_policy.exclude=["SUNA_CODEX_RELAY_TOKEN"]',
        `model_providers.suna_local={name="Suna",base_url=${quote(endpoint.href)},env_key="SUNA_CODEX_RELAY_TOKEN",wire_api="responses",request_max_retries=0,stream_max_retries=0,supports_websockets=false}`,
      ];
      const argv=[...restrictions.flatMap(value=>['-c',value]),'--disable','plugins','--disable','remote_plugin','--disable','hooks',
        '--disable','multi_agent','--disable','multi_agent_v2','app-server','--listen','stdio://'];
      // Only the active DSH runtime may launch this executable. The app-server
      // turn is started only after it attests to its effective execution mode.
      child=await runtimeProcess.launch({executable:binary,argv,cwd:project,requireRuntimePolicy:true,
        env:{CODEX_HOME:config,HOME:home,TMPDIR:tmp,SUNA_CODEX_RELAY_TOKEN:session.apiKey},signal:runSignal});
      processResult=runtimeProcessResult(child);
      let commandExitCodesTruncated=false;
      child.stderr.resume();
      const commandExitCodes=[],commands=new Map(),digestKey=randomBytes(32);
      let previousCommandEnd=Date.now();
      const onCommand=(completed,item)=>{
        let receipt=commands.get(item.id);
        if(!receipt&&commands.size<64){
          receipt=observedCommand(item,previousCommandEnd);
          receipt.commandId=createHmac('sha256',digestKey).update(receipt.command).digest('hex').slice(0,24);
          commands.set(item.id,receipt);
        }else if(!receipt)commandExitCodesTruncated=true;
        if(receipt&&!receipt.completedAt&&completed){
          completeCommand(receipt,item,Date.now());
          previousCommandEnd=receipt.completedAt;
          if(receipt.exitCode!==undefined)commandExitCodes.push(receipt.exitCode);
        }
      };
      const {output:text,threadId,turnId,turnCompleted}=await runCodexAppTurn(child,{
        cwd:project,model:session.model,prompt,signal:runSignal,exited:processResult.exited,onCommand,
      });
      const threadStarted=!!threadId;
      const {code:exitCode,signal:processSignal,receipts=[]}=await processResult.exited;
      settled=true;
      check();
      if(verification)await verification([...commands.values()]);
      const steps=[...commands.values()].map(step=>({
        id:step.id,phase:step.phase,commandId:step.commandId,
        ...(step.completedAt?{outcome:'completed'}:{}),
        ...(step.exitCode!==undefined?{exitCode:step.exitCode}:{}),
        ...(step.errorCode?{errorCode:step.errorCode}:{}),
        ...(step.tests?{tests:step.tests}:{}),
        ...(step.artifact?{artifact:step.artifact}:{}),
      }));
      const evidence={source:'codex-json',process:{exitCode,signal:processSignal,threadStarted,turnCompleted},
        commands:[...commands.values()].map(step=>({nativeItemId:step.id,phase:step.phase,
          status:step.completedAt?(step.exitCode===undefined?'exit-unreported':'completed'):'started',
          commandId:step.commandId,
          ...(step.exitCode!==undefined?{exitCode:step.exitCode}:{}),...(step.errorCode?{failure:step.errorCode}:{}),
          ...(step.testCoverage?{testCoverage:step.testCoverage}:{})})),
        commandsTruncated:commandExitCodesTruncated,...(receipts.length?{ssh:{source:'host-transport',receipts}}:{})};
      const executionEvidence={
        version:1,id:randomUUID(),backend:'codex',source:'host',
        process:{started:true,exitCode,signal:processSignal},
        session:{id:threadId,turnId,established:threadStarted,completed:turnCompleted},
        steps:[...steps,...receipts.map((receipt,index)=>({id:'ssh-'+index,phase:'remote',
          exitCode:receipt.exitCode,outcome:receipt.kind==='remote'?'completed':'transport-unknown',errorCode:receipt.failure}))],
        ...(commandExitCodesTruncated?{truncated:true}:{}),
      };
      if(exitCode!==0||!threadStarted||!turnCompleted)return {ok:false,status:'failed',error:{code:'CODEX_EXECUTION_FAILED'},processExitCode:exitCode,evidence,executionEvidence};
      if(Buffer.byteLength(text)>128*1024)fail('CODEX_OUTPUT_INVALID');
      if(!text.trim()||text.includes(session.apiKey))fail('CODEX_OUTPUT_INVALID');
      check();
      successful=true;
      return {ok:true,status:'completed',output:text.trim(),outputSource:'model',processExitCode:exitCode,evidence,executionEvidence,
        ...(commandExitCodes.length?{commandExitCodes}:{}),...(commandExitCodesTruncated?{commandExitCodesTruncated:true}:{})};
    }catch(error){
      primaryError=error;
      throw error;
    }finally{
      life.abort();
      try{
        // An abnormal exit must still be settled by the runtime. Keep the
        // private CLI state if it cannot confirm that its process has stopped.
        const [cleanup,relay]=await Promise.allSettled([
          processResult&&!settled?processResult.stop():undefined,
          session?.close?.(),
        ]);
        if(cleanup.status==='rejected')throw cleanup.reason;
        if(state)await rm(state,{recursive:true,force:true});
        if(!primaryError&&relay.status==='rejected')throw relay.reason;
        if(successful)try{onDiagnostic({taskId,revision,exitCode:0,isolatedState:true,threadStarted:true,turnCompleted:true,processGroupGone:true});}catch{}
      }finally{active.delete(key);}
    }
  };
}
