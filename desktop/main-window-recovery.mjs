import {setWindowVisible} from './window-visibility.mjs';
const aborted=error=>error?.code==='ERR_ABORTED'||error?.errno===-3;

// Main-panel recovery never depends on role settings, models or backend calls.
export function createMainWindowRecovery({app,getWindow,createWindow,rendererUrl,onError=()=>{},record=()=>{}}){
  const windows=new WeakMap();let showing=false;
  const emit=(window,phase,extra={})=>record({phase,windowId:window?.id??null,...extra});
  for(const event of ['hide','show'])app.on?.(event,()=>emit(getWindow(),'app-'+event));
  function observe(window){
    if(windows.has(window))return windows.get(window);
    const state={gone:false,loadFailed:false,recovering:false,unresponsive:false};windows.set(window,state);
    for(const event of ['show','hide','minimize','restore','close','closed'])window.on(event,()=>emit(window,event));
    window.on('unresponsive',()=>{state.unresponsive=true;emit(window,'unresponsive');});
    window.on('responsive',()=>{state.unresponsive=false;emit(window,'responsive');});
    window.webContents.on('render-process-gone',(_event,details)=>{
      state.gone=true;emit(window,'renderer-gone',{reason:details.reason,exitCode:details.exitCode});
    });
    window.webContents.on('did-finish-load',()=>{state.gone=false;state.loadFailed=false;state.recovering=false;state.unresponsive=false;emit(window,'renderer-ready');});
    window.webContents.on('did-fail-load',(_event,errorCode,_description,_url,isMainFrame)=>{
      if(isMainFrame&&errorCode!==-3){state.loadFailed=true;state.recovering=false;emit(window,'renderer-load-failed',{errorCode});}
    });
    emit(window,'observed');return state;
  }
  function loadRejected(window,error){
    if(aborted(error)||window.isDestroyed())return;
    const state=observe(window);state.loadFailed=true;state.recovering=false;
    emit(window,'renderer-load-rejected',{errorCode:error.errno??null});onError(error);
  }
  function recover(window,state,force=false){
    state.recovering=true;emit(window,force?'unresponsive-recovery-start':'renderer-recovery-start');
    if(force)window.webContents.forcefullyCrashRenderer();
    void Promise.resolve().then(()=>{if(!window.isDestroyed())return window.loadURL(rendererUrl());})
      .catch(error=>loadRejected(window,error));
  }
  function show(){
    if(showing)return getWindow();showing=true;
    try{
      app.show?.();
      let window=getWindow();
      if(!window||window.isDestroyed()){window=createWindow();emit(window,'created-on-open');}
      const state=observe(window);
      if(window.isMinimized())window.restore();
      if(!state.recovering&&(state.gone||state.loadFailed||window.webContents.isCrashed()))recover(window,state);
      setWindowVisible(window,true);app.focus?.({steal:true});window.moveTop?.();window.focus();
      emit(window,'open',{unresponsive:state.unresponsive,recovering:state.recovering});return window;
    }finally{showing=false;}
  }
  function isUnresponsive(){const window=getWindow();return !!window&&!window.isDestroyed()&&windows.get(window)?.unresponsive===true&&!windows.get(window)?.recovering;}
  function reloadUnresponsive(){
    if(!isUnresponsive())return false;
    const window=getWindow();recover(window,windows.get(window),true);show();return true;
  }
  return {show,observe,loadRejected,isUnresponsive,reloadUnresponsive};
}
