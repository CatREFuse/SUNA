import {normalizeSnapshotCapabilities} from './snapshot-capabilities.mjs';
let nativeHidden=false;
export const isWindowHidden=()=>nativeHidden||globalThis.document?.hidden===true;

/** Read-only application refresh. Mutation/inference requests never pass here. */
export function createAppRefreshController({request,snapshotPath=()=>'/snapshot',onSnapshot,onRuntime,onError,onSnapshotError=(_error,_path)=>{},onSuccess=()=>{},onSettled=()=>{},onBusy=(_busy)=>{},isHidden=isWindowHidden,timeoutMs=15000}) {
  let closed=false,bootstrapped=false,active=null,queued=null;
  const superseded=()=>Object.assign(new Error('会话已切换'),{code:'APP_REFRESH_SUPERSEDED'});
  const cancelled=()=>Object.assign(new Error('应用窗口已关闭'),{code:'APP_REFRESH_CLOSED'});
  function start() {
    const current={abort:new AbortController(),promise:null};
    active=current;onBusy(true);
    current.promise=Promise.resolve().then(async()=>{
      if(closed||active!==current)return false;
      const signal=current.abort.signal;
      let rejectAbort;
      const aborted=new Promise((_,reject)=>{rejectAbort=()=>reject(signal.reason??cancelled());signal.addEventListener('abort',rejectAbort,{once:true});});
      const timeout=setTimeout(()=>current.abort.abort(Object.assign(new Error('应用数据读取超时，请重试。'),{code:'APP_READ_TIMEOUT'})),timeoutMs);
      const read=(path,commit)=>Promise.race([
        Promise.resolve().then(()=>{signal.throwIfAborted();return request(path,undefined,'GET',false,signal);}),aborted,
      ]).then(value=>{if(!closed&&!signal.aborted)commit(value);});
      try {
        const path=snapshotPath();
        const snapshotRead=read(path,value=>{if(path===snapshotPath())onSnapshot(normalizeSnapshotCapabilities(value),path);}).catch(error=>{
          if(!closed&&active===current&&path===snapshotPath())onSnapshotError(error,path);
          throw error;
        });
        const reads=[snapshotRead,read('/runtime/status',onRuntime)];
        if(!bootstrapped)reads.push(read('/bootstrap',()=>{bootstrapped=true;}));
        const results=await Promise.allSettled(reads);
        if(closed||active!==current)return false;
        const failed=results.find(result=>result.status==='rejected');
        if(failed){onError(failed.reason);return false;}
        onSuccess();return true;
      } finally {
        clearTimeout(timeout);signal.removeEventListener('abort',rejectAbort);
        if(!closed&&active===current)onSettled();
      }
    }).finally(()=>{
      if(active!==current)return;
      active=null;
      if(closed)return;
      if(queued){
        const waiting=queued;queued=null;
        if(waiting.visibleOnly&&isHidden()){waiting.resolve(false);onBusy(false);}
        else start().then(waiting.resolve,waiting.reject);
      }
      else onBusy(false);
    });
    return current.promise;
  }
  function refresh({queue=true,visibleOnly=false,supersede=false}={}) {
    if(closed||(visibleOnly&&isHidden()))return Promise.resolve(false);
    if(!active)return start();
    if(supersede){active.abort.abort(superseded());return start();}
    // A poll can share the current read; an event after that read began needs
    // one trailing read. Each caller waits for only its wave, never an endless
    // chain when SSE events continue to arrive.
    if(!queue)return active.promise;
    if(!queued){queued={visibleOnly};queued.promise=new Promise((resolve,reject)=>{queued.resolve=resolve;queued.reject=reject;});}
    if(!visibleOnly)queued.visibleOnly=false;
    return queued.promise;
  }
  function close() {
    if(closed)return;
    closed=true;active?.abort.abort(cancelled());queued?.resolve(false);queued=null;
  }
  return {refresh,close};
}

/** Bind automatic window reads only after leaving the design-preview startup path. */
export function bindWindowRefresh(refresh,onManagementChange=()=>{}) {
  let timer,managementChanged=false,restored=false,hidden=isWindowHidden();
  function invalidate(management=false) {
    managementChanged ||= management;
    if(isWindowHidden()||timer!==undefined)return;
    timer=setTimeout(()=>{
      timer=undefined;
      if(isWindowHidden())return;
      if(managementChanged)onManagementChange();
      managementChanged=false;
      void refresh({visibleOnly:true});
    },80);
  }
  function visibility() {
    const next=isWindowHidden();
    if(hidden===next)return;
    hidden=next;
    if(hidden){
      clearTimeout(timer);
      timer=undefined;
    }else{
      restored=true;
      invalidate(true);
    }
  }
  function focus(){
    if(!isWindowHidden()&&!restored)invalidate(true);
    restored=false;
  }
  function blur(){restored=false;}
  const poll=setInterval(()=>{
    if(!isWindowHidden()&&timer===undefined)void refresh({queue:false,visibleOnly:true});
  },10000);
  const stopNative=window.sandbook?.onWindowVisibility?.(visible=>{
    nativeHidden=visible===false;
    visibility();
  });
  document.addEventListener('visibilitychange',visibility);
  window.addEventListener('focus',focus);
  window.addEventListener('blur',blur);
  return {invalidate,close(){
    clearInterval(poll);clearTimeout(timer);stopNative?.();nativeHidden=false;
    document.removeEventListener('visibilitychange',visibility);
    window.removeEventListener('focus',focus);
    window.removeEventListener('blur',blur);
  }};
}
