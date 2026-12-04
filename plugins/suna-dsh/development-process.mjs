import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {trackProcessSession} from './process-session.mjs';

export const DEVELOPMENT_PROCESS_CAPABILITY='development-process-stream-v1';
export const DEVELOPMENT_PROCESS_POLICY_CAPABILITY='development-process-policy-v1';
const fail=(code,message,status=403)=>{throw Object.assign(new Error(message),{code,status});};
const text=value=>typeof value==='string'&&!value.includes('\0');

// The launched program receives its original argv and never inherits the proof descriptor.
export const confinedProcessCommand=argv=>['/bin/sh','-c','printf 1 >&3 || exit; exec 3>&-; exec "$@"','suna-dsh-process',...argv];

export function createDevelopmentProcessService({pending,body,json}){
  const active=new Map();
  const available=(run,call)=>call?.claimed&&call.runId===run.id&&run.developmentProcessTools?.has(call.name)&&run.status==='running'&&
    !run.authorityRestricted&&!run.nativeRevoked&&!run.canceled&&!run.settling;
  async function launch({run,req,res}){
    const {callId,executable,argv,cwd,env,sandbox_permissions,justification,requireOuterSandbox,requireRuntimePolicy}=await body(req),call=pending.get(callId);
    if(!available(run,call)||typeof run.prepareDevelopmentProcess!=='function')
      fail('RUNTIME_PERMISSION_UNAVAILABLE','当前 DSH 不允许此调用启动本机进程。');
    if(!text(executable)||!executable||!Array.isArray(argv)||!argv.every(text)||!text(cwd)||!cwd||
      (requireOuterSandbox!==undefined&&typeof requireOuterSandbox!=='boolean')||
      (requireRuntimePolicy!==undefined&&typeof requireRuntimePolicy!=='boolean')||!env||typeof env!=='object'||Array.isArray(env)||Object.entries(env).some(([key,value])=>!key||key.includes('=')||!text(key)||!text(value)))
      fail('TASK_ARGUMENTS_INVALID','本机进程参数无效。',400);
    const lifetime=new AbortController(),signal=AbortSignal.any([run.nativeController.signal,lifetime.signal]);
    const spec=await run.prepareDevelopmentProcess({executable,argv,cwd,env,sandbox_permissions,justification,requireOuterSandbox,requireRuntimePolicy},signal,call);
    signal.throwIfAborted();
    if(!available(run,call))fail('RUNTIME_PERMISSION_UNAVAILABLE','当前 DSH 执行权限已失效。');
    const child=spawn(spec.argv[0],spec.argv.slice(1),{cwd,env:{PATH:process.env.SUNA_NATIVE_COMMAND_PATH??process.env.PATH,...env},stdio:spec.outerSandbox?['pipe','pipe','pipe','pipe']:['pipe','pipe','pipe'],detached:true});
    const observed=once(child,'close').catch(error=>[null,null,error]);
    const exited=once(child,'exit').catch(()=>{});
    try{await once(child,'spawn');}catch(error){await observed;throw error;}
    const id=randomUUID(),range=trackProcessSession(child.pid);
    const cancel=()=>{lifetime.abort();return range.stop({freeze:true});};
    const onAbort=()=>{void cancel().catch(()=>{});};
    const owned={runId:run.id,callId,child,cancel,range,pid:child.pid};
    child.stdin.on('error',()=>{});
    signal.addEventListener('abort',onAbort,{once:true});res.once('close',onAbort);
    if(signal.aborted)onAbort();
    if(spec.outerSandbox){
      const proof=child.stdio[3];
      const ready=await Promise.race([once(proof,'data').then(([chunk])=>chunk.length===1&&chunk[0]===49).catch(()=>false),
        once(proof,'end').then(()=>false).catch(()=>false),exited.then(()=>false)]);
      proof.destroy();
      if(!ready||signal.aborted||!available(run,call)){
        signal.removeEventListener('abort',onAbort);res.removeListener('close',onAbort);
        await cancel();
        fail('SANDBOX_UNAVAILABLE','DSH 未确认本机进程已经在原生沙箱中启动。');
      }
    }
    active.set(id,owned);
    res.writeHead(200,{'content-type':'application/x-ndjson','cache-control':'no-store'});
    const frame=value=>res.write(JSON.stringify(value)+'\n');
    frame({type:'spawn',id,pid:child.pid,...(spec.outerSandbox?{outerSandbox:spec.outerSandbox}:{}),...(spec.runtimePolicy?{runtimePolicy:spec.runtimePolicy}:{})});
    for(const [type,stream] of [['stdout',child.stdout],['stderr',child.stderr]])stream.on('data',chunk=>{
      if(!res.destroyed&&!frame({type,data:chunk.toString('base64')})){
        stream.pause();res.once('drain',()=>stream.resume());
      }
    });
    // Cleanup starts at process exit, even if descendants retained its pipes.
    const drained=exited.then(()=>range.stop({freeze:true}));
    void drained.catch(()=>{});
    try{
      const [code,processSignal,error]=await observed;
      await drained;
      if(!res.destroyed)frame(error?{type:'error',code:error.code??'DEVELOPMENT_PROCESS_FAILED'}:{type:'exit',code,signal:processSignal});
    }catch{
      if(!res.destroyed)frame({type:'error',code:'DEVELOPMENT_PROCESS_CLEANUP_UNCERTAIN'});
    }finally{
      active.delete(id);signal.removeEventListener('abort',onAbort);res.removeListener('close',onAbort);res.end();
    }
  }
  async function control({run,id,action,req,res}){
    const process=active.get(id);
    if(!process||process.runId!==run.id)return json(res,404,{error:'本机进程已结束。'});
    const input=await body(req),call=pending.get(input.callId);
    if(input.callId!==process.callId)return json(res,403,{error:'本机进程不属于此调用。'});
    if(action==='cancel'){await process.cancel();return json(res,200,{ok:true});}
    if(!available(run,call))return json(res,403,{code:'RUNTIME_PERMISSION_UNAVAILABLE',error:'当前 DSH 执行权限已失效。'});
    if(action==='identify')return json(res,200,{owned:Number.isSafeInteger(input.pid)&&Boolean(await process.range.identify(input.pid))});
    if(action==='stdin'&&typeof input.data==='string'&&/^[A-Za-z0-9+/=]*$/u.test(input.data)){
      const chunk=Buffer.from(input.data,'base64');
      await new Promise((resolve,reject)=>{
        const callback=error=>error?reject(error):resolve();
        if(input.end===true)process.child.stdin.end(chunk,callback);
        else process.child.stdin.write(chunk,callback);
      });
      return json(res,200,{ok:true});
    }
    return json(res,400,{error:'本机进程控制请求无效。'});
  }
  return {launch,control};
}
