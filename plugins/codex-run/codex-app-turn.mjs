import {StringDecoder} from 'node:string_decoder';

const fail=(code='CODEX_EXECUTION_FAILED')=>Object.assign(new Error(code),{code});
const opaque=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,100}$/u.test(value);

export async function runCodexAppTurn(child,{cwd,model,prompt,signal,exited,onCommand}){
  const {mode,networkAccess}=child.outerSandbox??{};
  const fullAccess=child.runtimePolicy?.mode==='danger-full-access';
  let sandboxPolicy;
  if(fullAccess&&!child.outerSandbox)sandboxPolicy={type:'dangerFullAccess'};
  else if(!fullAccess&&['read-only','workspace-write'].includes(mode)&&['enabled','restricted'].includes(networkAccess))
    sandboxPolicy={type:'externalSandbox',networkAccess};
  else throw fail('CODEX_SANDBOX_UNAVAILABLE');

  const decoder=new StringDecoder('utf8'),pending=new Map();
  let buffered='',bytes=0,sequence=0,threadId,turnId,output='',failure,resolveTurn,rejectTurn;
  const finished=new Promise((resolve,reject)=>{resolveTurn=resolve;rejectTurn=reject;});
  void finished.catch(()=>{});
  const stop=error=>{
    failure??=error;
    for(const waiter of pending.values())waiter.reject(failure);
    pending.clear();
    rejectTurn(failure);
  };
  const checked=()=>{signal.throwIfAborted();if(failure)throw failure;};
  const write=packet=>{checked();child.stdin.write(JSON.stringify(packet)+'\n');};
  const request=(method,params)=>new Promise((resolve,reject)=>{
    const id=++sequence;
    pending.set(id,{resolve,reject});
    try{write({id,method,params});}catch(error){pending.delete(id);reject(error);}
  });
  const abort=()=>stop(signal.reason??fail());
  const onInputError=()=>stop(fail());
  const message=frame=>{
    if(frame.method&&frame.id!==undefined){
      write({id:frame.id,error:{code:-32601,message:'This turn has no nested approval channel'}});
      return;
    }
    if(frame.id!==undefined){
      const waiter=pending.get(frame.id);
      if(!waiter)return;
      pending.delete(frame.id);
      if(frame.error)waiter.reject(fail());
      else waiter.resolve(frame.result);
      return;
    }
    const params=frame.params;
    if(!threadId||params?.threadId!==threadId||turnId&&params.turnId&&params.turnId!==turnId)return;
    if(frame.method==='item/started'||frame.method==='item/completed'){
      const item=params.item;
      if(item?.type==='commandExecution'&&opaque(item.id))onCommand(frame.method==='item/completed',{
        id:item.id,command:item.command,exit_code:item.exitCode,aggregated_output:item.aggregatedOutput,
      });
      if(frame.method==='item/completed'&&item?.type==='agentMessage'&&typeof item.text==='string')output=item.text;
    }
    if(frame.method==='turn/completed'&&opaque(params.turn?.id)&&(!turnId||params.turn.id===turnId))
      resolveTurn(params.turn);
  };
  const onData=chunk=>{
    if(failure)return;
    bytes+=chunk.length;
    if(bytes>8*1024*1024){stop(fail());return;}
    buffered+=decoder.write(chunk);
    for(let index;(index=buffered.indexOf('\n'))>=0;){
      const line=buffered.slice(0,index);buffered=buffered.slice(index+1);
      try{if(line.trim())message(JSON.parse(line));}catch(error){stop(error);return;}
    }
  };
  child.stdout.on('data',onData);
  child.stdin.on('error',onInputError);
  signal.addEventListener('abort',abort,{once:true});
  void exited.then(()=>stop(fail()),stop);
  try{
    checked();
    await request('initialize',{clientInfo:{name:'suna',title:'SUNA',version:'1.0'}});
    write({method:'initialized',params:{}});
    const {thread}=await request('thread/start',{cwd,model,ephemeral:true});
    if(!opaque(thread?.id))throw fail();
    threadId=thread.id;
    const {turn}=await request('turn/start',{
      threadId,cwd,input:[{type:'text',text:prompt}],
      // DSH has already selected and enforced the authorized execution mode.
      approvalPolicy:'never',sandboxPolicy,
    });
    if(!opaque(turn?.id))throw fail();
    turnId=turn.id;
    const completed=await finished;
    if(completed.id!==turnId)throw fail();
    child.stdin.end();
    return {threadId,turnId,turnCompleted:completed.status==='completed',output};
  }finally{
    child.stdout.off('data',onData);
    child.stdin.off('error',onInputError);
    signal.removeEventListener('abort',abort);
  }
}
