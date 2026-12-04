import {EventEmitter} from 'node:events';
import {PassThrough,Writable,Readable} from 'node:stream';
import {createInterface} from 'node:readline';

const issue=(code,message=code)=>Object.assign(new Error(message),{code});
export function createRuntimeProcessTransport({request,control,lifetime,assertCurrent}){
  return {async launch({executable,argv,cwd,env,signal,sandbox_permissions,justification,requireOuterSandbox,requireRuntimePolicy}){
    const active=AbortSignal.any([lifetime,...(signal?[signal]:[])]);
    active.throwIfAborted();assertCurrent();
    const response=await request({executable,argv,cwd,env,sandbox_permissions,justification,requireOuterSandbox,requireRuntimePolicy});
    const reader=createInterface({input:Readable.fromWeb(response.body),crlfDelay:Infinity})[Symbol.asyncIterator]();
    let initial;
    try{const row=await reader.next();initial=row.done?null:JSON.parse(row.value);}catch{throw issue('DEVELOPMENT_PROCESS_STREAM_FAILED');}
    if(initial?.type!=='spawn'||typeof initial.id!=='string'||!Number.isSafeInteger(initial.pid)||initial.pid<2)
      throw issue('DEVELOPMENT_PROCESS_STREAM_FAILED');
    const proof=initial.outerSandbox;
    const outerSandbox=proof&&['workspace-write','read-only'].includes(proof.mode)&&['enabled','restricted'].includes(proof.networkAccess)?
      Object.freeze({mode:proof.mode,networkAccess:proof.networkAccess}):null;
    const runtimePolicy=initial.runtimePolicy?.mode==='danger-full-access'?Object.freeze({mode:'danger-full-access'}):null;
    if(requireOuterSandbox&&!outerSandbox||requireRuntimePolicy&&!outerSandbox&&!runtimePolicy){
      await control(initial.id,'cancel',{}).catch(()=>{});
      await reader.return();
      throw issue('SANDBOX_UNAVAILABLE','DSH 未证明实际外层沙箱已启动。');
    }
    const child=new EventEmitter();
    let finished=false,cancelling=false;
    const remote=(action,input={})=>control(initial.id,action,input);
    const cancel=()=>{
      if(finished||cancelling)return false;
      cancelling=true;void remote('cancel').catch(()=>{});return true;
    };
    const input=(bytes,end,callback)=>void remote('stdin',{data:Buffer.from(bytes).toString('base64'),end}).then(()=>callback(),callback);
    let resolveExit,rejectExit;
    const exited=new Promise((resolve,reject)=>{resolveExit=resolve;rejectExit=reject;});void exited.catch(()=>{});
    const stdin=new Writable({write(chunk,_encoding,callback){input(chunk,false,callback);},final(callback){input('',true,callback);}});
    const stdout=new PassThrough(),stderr=new PassThrough();
    stdin.on('error',()=>{});
    Object.defineProperties(child,{outerSandbox:{value:outerSandbox,enumerable:true},runtimePolicy:{value:runtimePolicy,enumerable:true}});
    Object.assign(child,{pid:initial.pid,stdin,stdout,stderr,stdio:[stdin,stdout,stderr],exitCode:null,signalCode:null,
      kill:cancel,exited,stop:async()=>{cancel();return exited;},identifyProcess:pid=>remote('identify',{pid}).then(result=>result.owned)});
    child.on('error',()=>{});
    active.addEventListener('abort',cancel,{once:true});if(active.aborted)cancel();
    const publish=(code,processSignal,error)=>{
      finished=true;child.exitCode=code;child.signalCode=processSignal;
      setImmediate(()=>{if(error){child.emit('error',error);rejectExit(error);}else {child.emit('exit',code,processSignal);resolveExit({code,signal:processSignal});}
        stdout.end();stderr.end();child.emit('close',code,processSignal);});
    };
    void (async()=>{
      try{
        for await(const line of {[Symbol.asyncIterator]:()=>reader}){
          const event=JSON.parse(line);
          if(event.type==='stdout'||event.type==='stderr')child[event.type].write(Buffer.from(event.data,'base64'));
          else if(event.type==='exit'){publish(event.code,event.signal);return;}
          else if(event.type==='error')throw issue(event.code);
          else throw issue('DEVELOPMENT_PROCESS_STREAM_FAILED');
        }
        throw issue('DEVELOPMENT_PROCESS_STREAM_FAILED');
      }catch(error){cancel();publish(null,null,error);}
      finally{active.removeEventListener('abort',cancel);}
    })();
    return child;
  }};
}
