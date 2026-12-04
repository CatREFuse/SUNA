export const RUNTIME_NATIVE_PROTOCOL='SUNA_RUNTIME_NATIVE_V2';
// Classify structured fetch/Undici failures without persisting URLs or error messages.
export function nativeConnectionFailure(error){
  if([401,403].includes(error?.status))return 'bridge-auth-rejected';
  if([502,503,504].includes(error?.status))return 'temporarily-unavailable';
  for(const detail of [error,error?.cause,error?.cause?.cause]){
    if(detail?.code==='ECONNREFUSED')return 'connection-refused';
    if(detail?.name==='TimeoutError'||['ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT'].includes(detail?.code))return 'request-timeout';
    if(['ECONNRESET','EPIPE','UND_ERR_SOCKET'].includes(detail?.code))return 'request-interrupted';
  }
}
// The bridge owns tool approval and enforces the same 10s run-liveness window.
// Count from dispatch, so delayed receipts never grant additional lease time.
const leaseMs=10000;
export function createRuntimeNativeToolsTransport({binding,allow=[],post,signals=[],readOverride=()=>false,heartbeatMs=1000,onRevoked,revalidate,now=()=>performance.now()}={}){
  if(!Number.isSafeInteger(heartbeatMs)||heartbeatMs<100||heartbeatMs>3000)throw new TypeError('Invalid lifecycle heartbeat');
  let closed=false,revoked=false,task,pulse,pulsing=false,deadline=now()+leaseMs;
  const listeners=[];
  function revoke(reason='client-revoked'){
    if(task)return task;
    revoked=true;clearInterval(pulse);
    task=Promise.resolve().then(()=>binding?post({action:'revoke'}):undefined).catch(()=>{});
    if(binding&&allow.length&&reason!=='run-finished')onRevoked?.(reason);
    return task;
  }
  async function heartbeat(){
    if(closed||revoked||pulsing)return;
    const sent=now();
    if(sent>=deadline){void revoke('heartbeat-expired');return;}
    pulsing=true;
    try{
      if(revalidate&&await revalidate()!==true){void revoke('host-filesystem-authority-revoked');return;}
      if(closed||revoked)return;
      const receipt=await post({action:'heartbeat'});
      if(receipt?.ok!==true||receipt.active!==true)void revoke('heartbeat-inactive');
      else if(now()>=deadline)void revoke('heartbeat-expired');
      else deadline=sent+leaseMs;
    }catch(error){
      const failure=nativeConnectionFailure(error);
      if(!['request-timeout','request-interrupted','temporarily-unavailable'].includes(failure))void revoke(failure??'heartbeat-failed');
      else if(now()>=deadline)void revoke('heartbeat-expired');
    }finally{pulsing=false;}
  }
  for(const [index,signal] of signals.entries()){
    if(!signal)continue;
    const abort=()=>{void revoke(['run-canceled','runtime-permission-revoked','runtime-closed'][index]??'signal-aborted');};
    signal.addEventListener('abort',abort,{once:true});listeners.push(()=>signal.removeEventListener('abort',abort));
    if(signal.aborted)abort();
  }
  if(binding&&allow.length&&!revoked){pulse=setInterval(heartbeat,heartbeatMs);pulse.unref?.();void heartbeat();}
  function policyChanged(state,reason){
    if(!binding)return;
    if(state?.probeUnconfirmed&&state.targetId===binding.targetId&&(!state.generation||state.generation===binding.generation)){
      // The watchdog still owns liveness. A saved withdrawal remains authoritative
      // even when the current availability probe has no answer.
      if(!allow.every(name=>state.tools?.some(tool=>tool.id===`native:${name}`&&(tool.configuredEnabled||readOverride(tool)))))return revoke('tool-disabled');
      return;
    }
    if(state?.status!=='connected')return revoke(reason??state?.connectionFailure??'catalog-disconnected');
    if(['targetId','generation'].some(key=>state[key]!==binding[key]))return revoke('connection-changed');
    if(['catalogRevision','bridgeCatalogRevision'].some(key=>state[key]!==binding[key]))return revoke('catalog-changed');
    if(!allow.every(name=>state.tools?.some(tool=>tool.id===`native:${name}`&&tool.available&&(tool.effectiveEnabled||readOverride(tool)))))return revoke('tool-disabled');
  }
  return {
    handle(event){if(event?.type!=='native-tool-authorization')return false;void revoke('unexpected-authorization');return true;},
    revoke,policyChanged,
    close(){if(closed)return task??Promise.resolve();closed=true;listeners.splice(0).forEach(dispose=>dispose());return revoke('run-finished');},
    get revoked(){return revoked;}
  };
}
