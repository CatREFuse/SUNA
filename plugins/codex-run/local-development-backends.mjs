import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir,homedir} from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {agyProjectBash,openAgyProjectTools,prepareAgyDevelopment} from './agy-development.mjs';
import {runtimeProcessResult} from './runtime-process-handle.mjs';

const failure=code=>Object.assign(new Error(code),{code});
function protocolFailure(message){
  const details=String(message?.message??'');
  if(/not (?:logged|signed) in|auth(?:entication)?[ _-]required|unauthenticated|no credentials/iu.test(details))
    return failure('AGY_AUTH_REQUIRED');
  if(/language server.*(?:listen|bind)|listen tcp.*lookup localhost|bind: operation not permitted/iu.test(details))
    return failure('DEVELOPMENT_BACKEND_LOCAL_SERVICE_REQUIRED');
  return failure('DEVELOPMENT_PROTOCOL_FAILED');
}
const inline=(executable,args)=>({executable,args});
const definitions={
  'agy-acp':{program:'agy',build:({binary})=>inline(binary,['acp','--stdio','--disable-telemetry','--process-per-session']),protocol:'acp'},
  agy:{program:'agy',build:({binary,prompt,agy})=>inline(binary,['--disable-slash-commands','--output-format','json','--settings',JSON.stringify(agy.settings),'--model',agy.model,'--print',prompt])},
  dsh:{program:'dsh',build:({binary,prompt})=>inline(binary,['--profile','headless','--',prompt])},
  'claude-code':{program:'claude',build:({binary,prompt,session})=>inline(binary,['--print','--output-format','json','--model',session.model,'--',prompt])},
  opencode:{program:'opencode',build:({binary,prompt})=>inline(binary,['run','--format','json','--model','suna/scoped','--',prompt])},
  gemini:{program:'gemini',build:({binary,prompt})=>inline(binary,['--output-format','json','--prompt',prompt])},
};
export const localDevelopmentBackends=Object.freeze(Object.keys(definitions));

function providerEnvironment(backend,session){
  if(!session)return {};
  const endpoint=new URL(session.origin);
  if(endpoint.href!==`http://127.0.0.1:${session.port}/`||!Number.isInteger(session.port)||session.port<1||session.port>65535||
    !/^[a-zA-Z0-9_-]{24,100}$/u.test(session.apiKey??'')||!session.model)
    throw failure('DEVELOPMENT_BACKEND_PROVIDER_REQUIRED');
  if(backend==='claude-code')return {ANTHROPIC_BASE_URL:session.origin,ANTHROPIC_AUTH_TOKEN:session.apiKey};
  if(backend==='dsh')return {DEEPSEEK_BASE_URL:session.origin,DEEPSEEK_API_KEY:session.apiKey,NARB_DISABLE_NATIVE_CACHE:'1'};
  const responses=session.api==='openai-responses';
  return {
    SUNA_DEVELOPMENT_RELAY_TOKEN:session.apiKey,
    OPENCODE_CONFIG_CONTENT:JSON.stringify({
      model:'suna/scoped',enabled_providers:['suna'],provider:{
        suna:{name:'SUNA',env:['SUNA_DEVELOPMENT_RELAY_TOKEN'],
          npm:responses?'@ai-sdk/openai':'@ai-sdk/openai-compatible',
          options:{baseURL:session.origin+'/v1',apiKey:'{env:SUNA_DEVELOPMENT_RELAY_TOKEN}'},
          models:{scoped:{name:'SUNA',id:session.model}}},
      },
    }),
  };
}

function receiveAcp(child,{project,prompt,signal,agy,workspace,runtimeProcess}){
  const lines=createInterface({input:child.stdout});
  const calls=new Map();
  let sequence=0,complete=false,collected='',total=0,knownSessionId;
  const write=packet=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...packet})+'\n');
  const abort=()=>{for(const call of calls.values())call.reject(signal.reason??failure('DEVELOPMENT_CANCELLED'));calls.clear();};
  const close=()=>{for(const call of calls.values())call.reject(failure('DEVELOPMENT_PROTOCOL_CLOSED'));calls.clear();};
  const request=(method,params)=>new Promise((resolve,reject)=>{
    signal.throwIfAborted();
    const id=++sequence;
    calls.set(id,{resolve,reject});
    write({id,method,params});
  });
  lines.on('line',line=>{
    total+=line.length;
    if(total>1024*1024){close();return;}
    let message;
    try{message=JSON.parse(line);}catch{close();return;}
    if(Object.hasOwn(message,'id')&&!message.method){
      const call=calls.get(message.id);
      if(!call)return;
      calls.delete(message.id);
      if(message.error)call.reject(protocolFailure(message.error));
      else call.resolve(message.result);
      return;
    }
    if(message.method==='session/update'&&message.params?.update?.sessionUpdate==='agent_message_chunk'){
      const content=message.params.update.content;
      if(content?.type==='text'&&typeof content.text==='string')collected+=content.text;
    }else if(Object.hasOwn(message,'id')){
      if(message.method==='session/request_permission'){
        const request=message.params;
        const decide=async()=>{
          const cancelled={outcome:'cancelled'};
          if(typeof knownSessionId!=='string'||!knownSessionId.trim()||
            request?.sessionId!==knownSessionId||!Array.isArray(request.options)||!request.options.length)
            return cancelled;
          const options=request.options;
          if(options.some(option=>!option||typeof option!=='object'||Array.isArray(option)||
            typeof option.optionId!=='string'||!option.optionId.trim())||
            new Set(options.map(option=>option.optionId)).size!==options.length)
            return cancelled;
          let optionId;
          if(typeof runtimeProcess.approve==='function'){
            // An explicit runtime approval decision, including rejection, wins.
            optionId=await runtimeProcess.approve(request);
          }else if(workspace&&request.toolCall?.name===agyProjectBash){
            // This only admits our mounted MCP. Its command still enters the
            // unchanged runtimeProcess.launch and the current DSH policy.
            const once=options.filter(option=>option.kind==='allow_once');
            if(once.length===1)optionId=once[0].optionId;
          }
          if(typeof optionId!=='string'||!optionId.trim()||
            !options.some(option=>option.optionId===optionId))return cancelled;
          return {outcome:'selected',optionId};
        };
        void decide().then(outcome=>write({id:message.id,result:{outcome}}),
          ()=>write({id:message.id,result:{outcome:{outcome:'cancelled'}}}));
      }else write({id:message.id,error:{code:-32601,message:'Unsupported host capability'}});
    }
  });
  child.once('close',close);
  child.stdin.on('error',close);
  signal.addEventListener('abort',abort,{once:true});
  return (async()=>{
    try{
      const hello=await request('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'suna-development',version:'1'}});
      if(hello?.protocolVersion!==1)throw failure('DEVELOPMENT_PROTOCOL_FAILED');
      const session=await request('session/new',{cwd:project,mcpServers:workspace?[{type:'http',name:'suna_workspace',url:workspace.url,headers:[]}]:[]});
      if(typeof session?.sessionId!=='string'||!session.sessionId.trim())throw failure('DEVELOPMENT_PROTOCOL_FAILED');
      knownSessionId=session.sessionId;
      if(agy){
        const model=session.configOptions?.find(entry=>entry.category==='model'||entry.id==='model');
        const choices=model?.options??session.models?.availableModels??[];
        const selected=choices.flatMap(entry=>entry.options??[entry]).find(entry=>[entry.value,entry.name,entry.modelId].includes(agy.model));
        const value=selected?.value??selected?.modelId;
        if(value&&model&&model.currentValue!==value)await request('session/set_config_option',{sessionId:session.sessionId,configId:model.id,value});
        if(value&&!model&&session.models?.currentModelId!==value)await request('session/set_model',{sessionId:session.sessionId,modelId:value});
      }
      const result=await request('session/prompt',{sessionId:session.sessionId,prompt:[{type:'text',text:prompt}]});
      if(result?.stopReason!=='end_turn')throw failure('DEVELOPMENT_PROTOCOL_FAILED');
      complete=true;
      return collected;
    }finally{
      signal.removeEventListener('abort',abort);
      lines.close();
      if(complete)child.stdin.end();
    }
  })();
}

export function createLocalDevelopmentRunner({jobRoot=tmpdir(),executables={},openModelSession,onDiagnostic}={}){
  if(!path.isAbsolute(jobRoot))throw new TypeError('An isolated development job root is required');
  const active=new Set();
  return async function run({backend,prompt,projectRoot:project,taskId,revision,signal,assertCurrent,modelSelection,auth,runtimeProcess}){
    const definition=Object.hasOwn(definitions,backend)?definitions[backend]:null;
    if(!definition||typeof prompt!=='string'||!prompt.trim()||prompt.length>20000)throw failure('TASK_ARGUMENTS_INVALID');
    if(typeof runtimeProcess?.launch!=='function')throw failure('RUNTIME_PERMISSION_UNAVAILABLE');
    if(auth!==undefined&&(!['native','client'].includes(auth)||backend!=='agy-acp'))throw failure('TASK_ARGUMENTS_INVALID');
    if(auth==='native'&&modelSelection)throw failure('TASK_ARGUMENTS_INVALID');
    const nativeAgy=backend==='agy-acp'&&auth!=='client'&&!modelSelection;
    const key=JSON.stringify([taskId,revision]);
    if(active.has(key))throw failure('DEVELOPMENT_BACKEND_BUSY');
    active.add(key);
    const limit=new AbortController(),life=AbortSignal.any([signal,limit.signal]);
    let state,session,child,processResult,primaryError,settled=false,agyWorkspace,agy,agyHandshake;
    const check=()=>{life.throwIfAborted();if(assertCurrent()===false)throw failure('TASK_PROJECT_DENIED');};
    try{
      check();
      // An explicit installation selector belongs to the adapter; executable
      // admission and PATH lookup belong to the runtime.
      const binary=executables[backend]??definition.program;
      await mkdir(jobRoot,{mode:0o700,recursive:true});
      state=await mkdtemp(path.join(jobRoot,'suna-development-job-'));
      const home=path.join(state,'home'),tmp=path.join(state,'tmp');
      await Promise.all([mkdir(home,{mode:0o700}),mkdir(tmp,{mode:0o700})]);
      session=nativeAgy?undefined:await openModelSession?.({backend,signal:life,assertCurrent:check,modelSelection});
      check();
      let env={HOME:home,TMPDIR:tmp,XDG_CONFIG_HOME:home,XDG_DATA_HOME:home,XDG_CACHE_HOME:tmp,XDG_STATE_HOME:home,
        DSH_HOME:path.join(home,'.dsh'),CLAUDE_CONFIG_DIR:path.join(home,'.claude'),CLAUDE_CODE_TMPDIR:tmp,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',OPENCODE_DISABLE_AUTOUPDATE:'true',OPENCODE_DISABLE_PROJECT_CONFIG:'true'};
      if(['agy','agy-acp'].includes(backend)){
        if(!nativeAgy&&!session)throw failure('AGY_AUTH_REQUIRED');
        agyWorkspace=await openAgyProjectTools({project,signal:life,assertCurrent:check,runtimeProcess});
        if(nativeAgy){
          // Reuse this local OS user's native config; runtime still owns PATH and execution.
          // No account files are inspected/copied and no provider fallback occurs.
          env={HOME:homedir(),TMPDIR:tmp,GODEBUG:'netdns=go'};
        }else{
          agy=await prepareAgyDevelopment({state,home,session,workspace:agyWorkspace});
          Object.assign(env,agy.env);
        }
        prompt+='\nUse the SUNA workspace MCP Bash tool for project operations. Check its actual exit code and stdout/stderr before reporting completion.';
      }else{
        if(['claude-code','opencode','dsh'].includes(backend)&&!session)throw failure('DEVELOPMENT_BACKEND_PROVIDER_REQUIRED');
        Object.assign(env,providerEnvironment(backend,session));
      }
      const spec=definition.build({binary,state,prompt,project,session,agy});
      check();
      child=await runtimeProcess.launch({executable:spec.executable,argv:spec.args,
        cwd:project,env,signal:life});
      processResult=runtimeProcessResult(child);
      if(agyWorkspace){
        agyHandshake=setTimeout(()=>limit.abort(failure('DEVELOPMENT_PROTOCOL_FAILED')),15000);
        void agyWorkspace.ready.then(()=>clearTimeout(agyHandshake));
      }
      const stop=()=>{limit.abort();};
      let raw='',stderr='',seen=0;
      child.stderr.on('data',bytes=>{
        seen+=bytes.length;
        if(stderr.length<12000)stderr+=String(bytes).slice(0,12000-stderr.length);
        if(seen>1024*1024)limit.abort(failure('DEVELOPMENT_OUTPUT_LIMIT'));
      });
      const conversation=definition.protocol==='acp'?receiveAcp(child,{project,prompt,signal:life,agy,workspace:nativeAgy?agyWorkspace:undefined,runtimeProcess}):null;
      if(!conversation)child.stdout.on('data',bytes=>{
        seen+=bytes.length;
        if(seen>1024*1024)limit.abort(failure('DEVELOPMENT_OUTPUT_LIMIT'));
        else raw+=bytes;
      });
      if(!conversation)child.stdin.end();
      let protocolResult,protocolError;
      try{protocolResult=await conversation;}catch(error){protocolError=error;stop();}
      const result=await processResult.exited;
      settled=true;
      if(onDiagnostic)try { onDiagnostic({backend,exitCode:result.code,signal:result.signal,
        stderr:session?stderr.replaceAll(session.apiKey,'[REDACTED]'):stderr}); } catch { /* Test diagnostic observers do not change results. */ }
      if(protocolError)throw protocolError;
      check();
      const output=(protocolResult??raw).trim();
      if((session&&output.includes(session.apiKey)))throw failure('DEVELOPMENT_OUTPUT_INVALID');
      let reportedError=false;
      if(backend==='agy')try{reportedError=JSON.parse(output).status!=='SUCCESS';}catch{reportedError=true;}
      const commandExitCodes=agyWorkspace?.exitCodes;
      const commandFailed=commandExitCodes?.length&&!Object.is(commandExitCodes.at(-1),0);
      if(backend==='claude-code')try{reportedError=JSON.parse(output).is_error!==false;}catch{reportedError=true;}
      if(backend==='opencode'){
        const events=output.split('\n').flatMap(line=>{try{return [JSON.parse(line)];}catch{return [];}});
        reportedError=!events.some(event=>event?.type==='step_finish')||events.some(event=>
          event?.type==='error'||event?.type==='tool_use'&&event.part?.state?.status==='error');
      }
      const ok=result.code===0&&!reportedError&&output.length>0&&!commandFailed&&(!agyWorkspace||commandExitCodes.length>0);
      return {ok,status:ok?'completed':'failed',backend,...(backend==='agy-acp'?{authentication:nativeAgy?'native':'client'}:{}),processExitCode:result.code,
        ...(!ok?{failure:commandFailed?'DEVELOPMENT_COMMAND_FAILED':protocolFailure({message:stderr}).code}:{}),
        ...(commandExitCodes?{commandExitCodes:[...commandExitCodes]}:{}),
        ...(result.signal?{processSignal:result.signal}:{}),output:output.slice(0,24000)};
    }catch(error){
      primaryError=error;
      throw error;
    }finally{
      clearTimeout(agyHandshake);
      limit.abort();
      try{
        const [cleanup,workspace,relay]=await Promise.allSettled([
          processResult&&!settled?processResult.stop():undefined,agyWorkspace?.close(),session?.close?.(),
        ]);
        if(cleanup.status==='rejected')throw cleanup.reason;
        if(state)await rm(state,{recursive:true,force:true});
        if(workspace.status==='rejected')throw workspace.reason;
        if(!primaryError&&relay.status==='rejected')throw relay.reason;
      }finally{active.delete(key);}
    }
  };
}
