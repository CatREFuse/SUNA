import {DEVELOPMENT_PROCESS_CAPABILITY,DEVELOPMENT_PROCESS_POLICY_CAPABILITY} from '../../plugins/suna-dsh/development-process.mjs';
import {createRuntimeProcessTransport} from './development-process-transport.mjs';
import {DEVELOPMENT_WORKSPACE_CAPABILITY} from '../../plugins/suna-dsh/development-workspace.mjs';
import {SCOPED_HOST_TOOLS_CAPABILITY,validScopedHostTools} from '../../plugins/suna-dsh/scoped-host-tools.mjs';
import {MEMORY_ACTION_KIND,MEMORY_ACTION_CAPABILITY,validMemoryAction} from '../../plugins/suna-dsh/memory-action.mjs';
import {modelJsonBody} from '../../plugins/suna-dsh/json-transport.mjs';
import {createManagedProfileLayers} from './dsh-profile-layers.mjs';
import {prepareDshBridgeProjection} from './dsh-bridge-profile.mjs';
import {createDshPluginManagementClient} from './dsh-plugin-management-client.mjs';
import {loadDshProfileLock} from '../../plugins/suna-dsh/plugin-management-sdk.mjs';
import {managedDshProxyEnvironment} from './dsh-proxy-env.mjs';
import {assertTemperatureSupported} from '../models/model-temperature.mjs';
import {readDshClientModelConfig} from '../client/dsh-provider-config.mjs';
import {registryApiProfiles,registryProviderEnv,registryProviderRoute,registrySelectionRoute} from '../../plugins/suna-dsh/registry-providers.mjs';
import { requireCurrentBridge, MIN_BRIDGE_VERSION } from './bridge-version.mjs';
import { createEphemeralImageRelay } from './ephemeral-images.mjs';
import { resolveRuntimeModelDependencies } from './runtime-dependencies.mjs';
import { createNativeToolsPolicy } from './native-tools-policy.mjs';
import {createRuntimeNativeToolsTransport,nativeConnectionFailure,RUNTIME_NATIVE_PROTOCOL} from './runtime-native-tools-transport.mjs';
import { spawn } from 'node:child_process';
import { mkdir,readFile,writeFile,rename,rm,cp,stat,realpath } from 'node:fs/promises';
import { randomBytes,randomUUID,createHash } from 'node:crypto';
import path from 'node:path';
import {inputBudgetFromModel,estimatePreparedInput} from '../../plugins/suna-dsh/final-context-budget.mjs';
import {TASK_STEP_LIMIT_CAPABILITY,DELEGATED_NATIVE_CAPABILITY,HOST_READ_CAPABILITY,hostReadNativeTool,delegatedNativeTool,isTaskModelRun} from '../../plugins/suna-dsh/task-step-limit.mjs';
import {safeRecovery,failedToolReceipt,isBridgeFailure} from '../../plugins/suna-dsh/model-recovery.mjs';
import { fileURLToPath } from 'node:url';
import {createRequire} from 'node:module';
const projectDefault=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const exists=async file=>{try{await stat(file);return true;}catch{return false;}};
const sameRuntimeConnection=(left,right)=>left===right||!!left&&!!right&&['endpoint','token','pid','createdAt'].every(key=>left[key]===right[key]);
const cleanError=error=>String(error?.message || error).replace(/([?&]token=)[^\s&]+/g,'$1[redacted]').replace(/(Bearer\s+|api[_-]?key[=:]\s*)[^\s,]+/ig,'$1[redacted]');
const modelIds=value=>{if(!Array.isArray(value)||value.length>200)throw new Error('Additional models must be an array of at most 200 model IDs');return [...new Set(value.map(item=>{const id=typeof item==='string'?item:item?.id;if(typeof id!=='string'||!id.trim()||id.length>300)throw new Error('Each additional model needs a nonempty model ID');return id.trim();}))];};
function command(executable,args,options={}){return new Promise((resolve,reject)=>{const child=spawn(executable,args,{...options,stdio:['ignore','pipe','pipe'],windowsHide:true});let output='',failure,killTimer;const abort=()=>{killTimer=setTimeout(()=>child.kill('SIGKILL'),5000);};options.signal?.addEventListener('abort',abort,{once:true});child.stdout.on('data',b=>{output=(output+b).slice(-12000);});child.stderr.on('data',b=>{output=(output+b).slice(-12000);});child.on('error',error=>{failure=error;});child.on('close',code=>{clearTimeout(killTimer);options.signal?.removeEventListener('abort',abort);failure?reject(failure):code===0?resolve(output):reject(new Error(`Command exited ${code}: ${cleanError(output)}`));});});}

export function createDshRuntime({projectRoot=projectDefault,dataDir=path.join(projectRoot,'.suna'),runtimeDir,pluginDir,nodePath,registry,ephemeralFetch,nativeToolsCatalogProvider,openScopedHostTools,beforeManagedStop,logger=()=>{}}={}){
  const bundled=runtimeDir || path.join(projectRoot,'runtime/dsh');
  const plugin=pluginDir || path.join(projectRoot,'plugins/suna-dsh');
  const home=path.join(dataDir,'dsh-home');
  const workspace=path.resolve(dataDir,'workspace');
  const discovery=path.join(home,'suna-bridge/connection.json');
  const modelFile=path.join(dataDir,'runtime-model.json');
  const externalFile=path.join(dataDir,'runtime-external.json');
  const selectionFile=path.join(dataDir,'dsh-selected.json');
  let child,connection,starting,updateTask,updateVerifier,closeTask,closing=false,stopEpoch=0,model={},externalConfig={provider:'deepseek-official',model:'deepseek-chat'},external=false,lastError=null,lastErrorCode=null,selected=bundled;
  let readyChild,maintenanceTask,maintenanceKind;
  const ownerLifetimes=new WeakMap(),stoppingOwners=new WeakSet();
  const lifecycle=new AbortController(),mutations=new Set(),activeRuns=new Set(),activeContexts=new Map();
  const activeNativeTransports=new Set(),nativeToolsListeners=new Set();let nativeToolsCached;
  let imageRelay,imageProvider,registryProviders=[],modelProviderMutation=false,pendingRuns=0;
  const registryRelays=new Map();
  const secrets=new Set();
  const redactRuntime=value=>{if(typeof value==='string'){for(const secret of secrets)if(secret)value=value.split(secret).join('[redacted]');return value;}if(Array.isArray(value))return value.map(redactRuntime);if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,entry])=>[key,redactRuntime(entry)]));return value;};
  const runtimeError=error=>redactRuntime(cleanError(error));
  const assertOpen=()=>{if(closing)throw new Error('DSH runtime is closed');};
  async function mutate(action){assertOpen();const task=action();mutations.add(task);try{return await task;}finally{mutations.delete(task);}}
  const maintenanceBusy=()=>Object.assign(new Error('正在维护 DSH，请稍后重试。'),{code:'RUNTIME_MAINTENANCE_BUSY',status:409});
  const maintenanceChanged=()=>Object.assign(new Error('运行实例已变化，请重新检查当前状态。'),{code:'RUNTIME_MAINTENANCE_CHANGED',status:409});
  function maintain(kind,operation){
    assertOpen();
    if(maintenanceTask){
      if(kind==='stop'&&maintenanceKind===kind)return maintenanceTask;
      throw maintenanceBusy();
    }
    maintenanceKind=kind;
    const task=mutate(()=>Promise.resolve().then(operation));
    maintenanceTask=task;
    const clear=()=>{if(maintenanceTask===task){maintenanceTask=undefined;maintenanceKind=undefined;}};
    task.then(clear,clear);
    return task;
  }
  async function authorizeManagedStop(){
    const owned=child,epoch=stopEpoch,wasReady=!!owned&&readyChild===owned&&!external;
    const check=()=>{
      assertOpen();
      if(child!==owned||stopEpoch!==epoch||(!wasReady&&owned&&readyChild===owned))throw maintenanceChanged();
    };
    let confirm;
    if(wasReady&&beforeManagedStop){
      const signal=AbortSignal.any([lifecycle.signal,ownerLifetimes.get(owned).signal]);
      confirm=await beforeManagedStop(owned,{signal});
      check();
    }
    return ()=>{check();confirm?.();};
  }
  function stop({beforeStop}={}){
    return maintain('stop',async()=>{
      await initialized;
      const confirm=await authorizeManagedStop();
      confirm();
      beforeStop?.();
      confirm();
      await stopOwned();
    });
  }
  async function readConnection(file){const value=JSON.parse(await readFile(file,'utf8'));const parsed=new URL(value.endpoint);if(!['127.0.0.1','localhost','[::1]'].includes(parsed.hostname)||parsed.protocol!=='http:'||parsed.username||parsed.password||typeof value.token!=='string'||value.token.length<16)throw new Error('Only authenticated local DSH bridges are supported');return value;}
  async function saveExternal(){const temp=externalFile+'.tmp';await writeFile(temp,JSON.stringify({...externalConfig,mode:external?'external':'bundled'}),{mode:0o600});await rename(temp,externalFile);}
  async function load(){await mkdir(dataDir,{recursive:true,mode:0o700});try{model=JSON.parse(await readFile(modelFile,'utf8'));secrets.add(model.apiKey);secrets.add(model.clientConfig?.apiKey);}catch(error){if(error.code!=='ENOENT')throw error;}try{const value=JSON.parse(await readFile(selectionFile,'utf8'));if(await exists(path.join(value.path,'manifest.json')))selected=value.path;}catch{}try{const value=JSON.parse(await readFile(externalFile,'utf8'));externalConfig={provider:String(value.provider || 'deepseek-official'),model:String(value.model || 'deepseek-chat'),...(value.discoveryFile?{discoveryFile:path.resolve(value.discoveryFile)}:{})};external=value.mode==='external';if(external&&externalConfig.discoveryFile)try{connection=await readConnection(externalConfig.discoveryFile);}catch(error){lastError=runtimeError(error);}}catch(error){if(error.code!=='ENOENT')lastError=runtimeError(error);}}
  const initialized=load();
  const pluginManagement=createDshPluginManagementClient({targetLocation:path.join(home,'profiles/suna'),getContext:async()=>{await initialized;return {connection,external,closing,stopEpoch,busy:!!(starting||updateTask||modelProviderMutation||pendingRuns||activeRuns.size||activeContexts.size)};}});
  const nativeCatalogNonce=randomBytes(32).toString('hex');
  const nativeToolsPolicy=createNativeToolsPolicy({dataDir,catalogProvider:nativeToolsCatalogProvider??readNativeToolsCatalog,sanitizeText:value=>redactRuntime(cleanError(value))});
  async function readNativeToolsCatalog(){
    await initialized;
    const wasExternal=external,epoch=stopEpoch,connected=connection;
    const location=wasExternal?externalConfig.discoveryFile:home;
    const canonical=location?await realpath(location).catch(()=>path.resolve(location)):'unselected-external';
    const targetId=createHash('sha256').update(JSON.stringify([wasExternal?'external':'bundled',canonical])).digest('hex');
    const unchanged=()=>!closing&&external===wasExternal&&stopEpoch===epoch&&sameRuntimeConnection(connection,connected);
    const unavailable=status=>({targetId,generation:null,status,tools:[]});
    if(!unchanged()||modelProviderMutation||updateTask||starting)return unavailable('unavailable');
    if(!connected)return unavailable('disconnected');
    let generation;
    // Bound every request to this exact authenticated connection. Reading the
    // management page never invokes start(), creates an Agent or mounts a Session.
    const request=async route=>{
      const requestSignal=AbortSignal.any([AbortSignal.timeout(4000),lifecycle.signal]);
      try{
        const response=await fetch(new URL(route,connected.endpoint),{headers:{authorization:`Bearer ${connected.token}`},redirect:'error',signal:requestSignal});
        if(!response.ok){await response.body?.cancel();throw Object.assign(new Error('Native tools catalog unavailable'),{status:response.status});}
        const chunks=[];let size=0;
        for await(const chunk of response.body){size+=chunk.length;if(size>1024*1024)throw new Error('Native tools catalog too large');chunks.push(chunk);}
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
      }catch(error){
        if(!error?.status&&requestSignal.aborted&&requestSignal.reason?.name==='TimeoutError')throw requestSignal.reason;
        throw error;
      }
    };
    try{
      const health=await request('/health');
      if(!unchanged()||health.ok!==true)return unavailable('disconnected');
      generation=createHash('sha256').update(JSON.stringify([nativeCatalogNonce,targetId,epoch,connected.endpoint,connected.token,connected.pid,connected.createdAt,health.pid])).digest('hex');
      const catalog=await request('/native-tools');
      if(!unchanged())return unavailable('unavailable');
      if(catalog.protocolVersion!==1)return {targetId,generation,status:'unsupported',tools:[]};
      const publicText=value=>String(value??'').split(connected.token).join('[redacted]');
      const executionSupported=health.capabilities?.includes('runtime-native-permissions-v2')===true&&health.capabilities?.includes('dsh-native-policy-v1')===true;
      return {targetId,generation,status:'connected',runtimeVersion:health.runtimeVersion,bridgeVersion:health.pluginVersion,catalogRevision:catalog.catalogRevision,tools:Array.isArray(catalog.tools)?catalog.tools.map(tool=>({...tool,description:publicText(tool.description),...(tool.reason?{reason:publicText(tool.reason)}:!executionSupported?{reason:'BRIDGE_NATIVE_AUTH_UNSUPPORTED'}:{}),available:executionSupported&&tool.available,enableAllowed:executionSupported&&(tool.enableAllowed??tool.configurable)})):catalog.tools};
    }catch(error){
      if(!unchanged())return unavailable('unavailable');
      const failure=nativeConnectionFailure(error);
      const probeUnconfirmed=['request-timeout','request-interrupted','temporarily-unavailable'].includes(failure);
      return {targetId,generation:generation??null,status:generation&&[404,405,501].includes(error.status)?'unsupported':probeUnconfirmed||generation?'unavailable':'disconnected',probeUnconfirmed,connectionFailure:failure??'catalog-read-failed',tools:[]};
    }
  }
  function publicNativeTools(state){
    const {bridgeCatalogRevision:ignored,probeUnconfirmed,connectionFailure,...publicState}=state;
    return publicState;
  }
  function rememberNativeTools(state,reason){
    nativeToolsCached={state,connection,epoch:stopEpoch,at:Date.now()};
    for(const transport of activeNativeTransports)transport.policyChanged(state,reason);
    const publicState=publicNativeTools(state);
    for(const listener of nativeToolsListeners)try{listener(structuredClone(publicState));}catch{}
    return state;
  }
  function clearNativeTools(reason){if(nativeToolsCached)rememberNativeTools({...nativeToolsCached.state,status:'disconnected',probeUnconfirmed:false,connectionFailure:undefined,generation:null,catalogRevision:null,tools:nativeToolsCached.state.tools.map(tool=>({...tool,registered:false,available:false,effectiveEnabled:false,reason:'RUNTIME_DISCONNECTED'}))},reason);}
  async function nativeExecutionState(){await initialized;assertOpen();const observedConnection=connection,epoch=stopEpoch;const state=await nativeToolsPolicy.executionState();if(!sameRuntimeConnection(connection,observedConnection)||epoch!==stopEpoch||closing)return {...state,status:'disconnected',tools:state.tools.map(tool=>({...tool,available:false,effectiveEnabled:false}))};return rememberNativeTools(state);}
  async function getNativeTools(){return publicNativeTools(await nativeExecutionState());}
  async function setNativeTools(input){return mutate(async()=>{await initialized;assertOpen();const state=rememberNativeTools(await nativeToolsPolicy.updateExecutionState(input));await Promise.allSettled([...activeNativeTransports].map(transport=>transport.policyChanged(state)));return publicNativeTools(state);});}
  function nativeToolPermissions(){const cached=nativeToolsCached,live=!closing&&!!connection&&sameRuntimeConnection(cached?.connection,connection)&&cached.epoch===stopEpoch&&cached.state.status==='connected';return (cached?.state.tools||[]).map(tool=>({id:tool.id,name:tool.name,label:tool.name,available:!!live&&tool.available,effectiveEnabled:!!live&&tool.effectiveEnabled,...(tool.reason?{reason:tool.reason}:{})}));}
  async function isNativeToolEnabled(id){
    if(typeof id!=='string'||!/^native:[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,199}$/.test(id)||closing||!connection)return false;
    try{if(!nativeToolsCached||Date.now()-nativeToolsCached.at>1000)await nativeExecutionState();const cached=nativeToolsCached;if(!cached||!sameRuntimeConnection(cached.connection,connection)||cached.epoch!==stopEpoch||cached.state.status!=='connected'||!cached.state.tools.some(tool=>tool.id===id&&tool.available&&tool.effectiveEnabled))return false;const enabled=await nativeToolsPolicy.enabled(cached.state.targetId);return !closing&&sameRuntimeConnection(cached.connection,connection)&&cached.epoch===stopEpoch&&enabled.includes(id);}catch{return false;}
  }
  function env({managedProxy=false}={}){const result={PATH:path.join(selected,'bin')+path.delimiter+(process.env.PATH || ''),LANG:process.env.LANG || 'en_US.UTF-8',TMPDIR:process.env.TMPDIR || '',HOME:process.env.HOME || '',SystemRoot:process.env.SystemRoot || '',DSH_HOME:home,SUNA_DSH_TOKENIZER_ANCHOR:fileURLToPath(import.meta.url),DSH_AGENTS_HOME:path.join(home,'agents'),SUNA_DSH_DISCOVERY:discovery,SUNA_MODEL_API_KEY:model.apiKey || '',SUNA_EPHEMERAL_TOKEN:imageRelay?.token || '',DSH_DISABLE_TELEMETRY:'1',ELECTRON_RUN_AS_NODE:'1'};if(managedProxy)Object.assign(result,managedDshProxyEnvironment());for(const p of registryProviders)if(p.kind==='api-key')result[registryProviderEnv(p)]=p.apiKey||'';for(const {relay,tokenEnv} of registryRelays.values())result[tokenEnv]=relay.token;return result;}
  async function profile(){
    const dir=path.join(home,'profiles','suna');await mkdir(dir,{recursive:true,mode:0o700});
    const withFileLock=await loadDshProfileLock(selected,path.join(selected,'node_modules/@deepseek-ai/dsh/lib/bin.js'));
    return withFileLock(path.join(dir,'package.json'),async()=>{
    await prepareDshBridgeProjection({profileDirectory:dir,source:plugin});
    const baseManifest={name:'suna-dsh-profile',private:true,type:'module',sunaManagedProfile:1,dependencies:{'@suna/dsh-bridge':'file:'+plugin},dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','@suna/dsh-bridge']}}};
    const provider=model.provider || 'suna-model';
    const patch=[{id:'web-runtime',config:{openBrowser:false,printUrl:false,surfaceContext:true}},{id:'workspace-controller',config:{documentsDirectory:workspace}},{id:'hmr',disabled:true},{id:'compaction-basic',disabled:false}];
    const {adapterPath:budgetAdapterPath}=await resolveRuntimeModelDependencies(selected);
    patch.push({id:'suna-bridge',config:{llmModulePath:createRequire(budgetAdapterPath).resolve('@deepseek-ai/dsh-llm')}});
    if(!registry&&model.model&&!model.source){patch.push({id:'llm-pi-ai',config:{providers:{[provider]:{displayName:'沙之书模型',apiKeyEnv:'SUNA_MODEL_API_KEY',api:model.api || 'openai-completions',baseURL:model.baseURL || 'https://api.deepseek.com/v1',defaultContextWindow:128000,defaultMaxTokens:4096,retryPolicy:{mode:'normal',maxRetries:1},models:[...new Set([model.model,...(model.models || [])])].map(id=>({id,name:id,contextWindow:128000,input:(model.imageModels || []).includes(id)?['text','image']:['text']}))}}}});}
    if(!registry&&model.model&&!model.source&&(model.api||'openai-completions')==='openai-completions'&&model.imageModels?.length){
      const {adapterPath,piDist}=await resolveRuntimeModelDependencies(selected);
      imageRelay=await createEphemeralImageRelay({fetchImpl:ephemeralFetch,baseURL:model.baseURL || 'https://api.deepseek.com/v1',apiKey:model.apiKey});secrets.add(imageRelay.token);
      imageProvider='suna-ephemeral-'+createHash('sha256').update(provider).digest('hex').slice(0,12);
      patch.push({id:'suna-bridge',config:{ephemeralProvider:{provider:imageProvider,endpoint:imageRelay.endpoint,adapterPath,piDist,models:[...new Set([model.model,...(model.models || [])])].map(id=>({id,input:model.imageModels.includes(id)?['text','image']:['text']}))}}});
    }
    if(registry){
      registryProviders=(await registry.internalState()).providers;
      for(const p of registryProviders)secrets.add(p.apiKey);
      const {adapterPath:registryAdapterPath,piDist:registryPiDist}=await resolveRuntimeModelDependencies(selected);
      patch.push({id:'suna-bridge',config:{registryProviders:{providers:registryApiProfiles(registryProviders),adapterPath:registryAdapterPath,piDist:registryPiDist}}});
      const imageProviders=registryProviders.filter(p=>p.kind==='api-key'&&(p.api||'openai-completions')==='openai-completions');
      if(imageProviders.length){
        const {adapterPath,piDist}=await resolveRuntimeModelDependencies(selected);const ephemeralProviders=[];
        for(const p of imageProviders){
          const route=registryProviderRoute(p),relay=await createEphemeralImageRelay({fetchImpl:ephemeralFetch,baseURL:p.baseURL||'https://api.deepseek.com/v1',apiKey:p.apiKey});secrets.add(relay.token);
          const tokenEnv=registryProviderEnv(p)+'_IMAGE_TOKEN',provider='suna-ephemeral-'+route.slice('suna-api-'.length);
          registryRelays.set(route,{relay,provider,tokenEnv});
          ephemeralProviders.push({provider,endpoint:relay.endpoint,tokenEnv,adapterPath,piDist,models:p.models.map(m=>({id:m.id,contextWindow:m.contextWindow,maxTokens:m.maxTokens,temperatureSupported:m.temperatureSupported,reasoningEfforts:m.reasoningEfforts,input:m.imageInput?['text','image']:['text']}))});
        }
        patch.push({id:'suna-bridge',config:{ephemeralProviders}});
      }
    }
    if(registry||model.source==='openai-auth'){
      const {adapterPath,piDist}=await resolveRuntimeModelDependencies(selected);
      await mkdir(path.join(dataDir,'client-auth'),{recursive:true,mode:0o700});
      let nativeEphemeral;
      if(!registry||registryProviders.some(p=>p.kind==='openai-auth')){
        const relay=await createEphemeralImageRelay({protocol:'openai-responses',fetchImpl:ephemeralFetch});secrets.add(relay.token);
        const tokenEnv=registry?'SUNA_OPENAI_IMAGE_TOKEN':'SUNA_EPHEMERAL_TOKEN';
        if(registry)registryRelays.set('suna-openai',{relay,provider:'suna-openai',tokenEnv});else{imageRelay=relay;imageProvider='suna-openai';}
        nativeEphemeral={endpoint:relay.endpoint,tokenEnv};
      }
      patch.push({id:'suna-bridge',config:{modelProviders:{...(nativeEphemeral?{ephemeral:nativeEphemeral}:{}),credentialDir:path.join(dataDir,'client-auth'),model:registry?undefined:model.model,...(registry?{models:registryProviders.filter(p=>p.kind==='openai-auth').flatMap(p=>p.models.map(m=>m.id))}:{}),piDist,adapterPath}}});
    }
    // Cordis replaces a row config wholesale; emit one complete bridge row.
    const bridgeConfig=Object.assign({},...patch.filter(entry=>entry.id==='suna-bridge').map(entry=>entry.config));
    bridgeConfig.roleSkills=true;
    bridgeConfig.shellParserModule=import.meta.resolve('sh-syntax');
    bridgeConfig.pluginManagement=await pluginManagement.profileConfiguration({root:selected,directory:dir,node:nodePath||path.join(selected,'bin',process.platform==='win32'?'node.exe':'node'),protectedEntryIds:patch.map(entry=>entry.id),protectedBundles:baseManifest.dsh.profile.bundles});
    for(let i=patch.length-1;i>=0;i--)if(patch[i].id==='suna-bridge')patch.splice(i,1);
    if(Object.keys(bridgeConfig).length)patch.push({id:'suna-bridge',config:bridgeConfig});
    const layers=await createManagedProfileLayers({directory:dir,baseManifest,basePatch:patch});await layers.prepare();return layers.basePatchPath;
    });
  }
  async function rpc(route,{method='GET',body,signal,timeout=15000,connection:rpcConnection=connection}={}){
    if(!rpcConnection)throw new Error('DSH is not connected');
    const requestSignal=signal??AbortSignal.timeout(timeout);
    try{
      const response=await fetch(new URL(route,rpcConnection.endpoint),{method,headers:{authorization:`Bearer ${rpcConnection.token}`,...(body?{'content-type':'application/json'}:{})},...(body?(route==='/runs'||/^\/runs\/[^/]+\/tools$/.test(route)?modelJsonBody(body):{body:JSON.stringify(body)}):{}),signal:requestSignal});
      if(!response.ok){
        const data=await response.json().catch(()=>null);
        throw Object.assign(new Error(runtimeError(data?.error || `DSH bridge HTTP ${response.status}`)),{status:response.status,...(typeof data?.code==='string'?{code:data.code}:{})});
      }
      return await response.json();
    }catch(error){
      if(!error?.status&&requestSignal.aborted&&requestSignal.reason?.name==='TimeoutError')throw requestSignal.reason;
      throw error;
    }
  }
  async function health(){await initialized;const modelConfigured=registry?!!(await registryModel()).model:!!(external?externalConfig.model:model.model);let manifest=null;try{manifest=JSON.parse(await readFile(path.join(selected,'manifest.json'),'utf8'));}catch{}
    const checked=connection;
    if(checked){
      try{
        const probe=await rpc('/health',{timeout:2500});
        if(connection===checked){
          if(external)requireCurrentBridge(probe);
          lastError=null;lastErrorCode=null;
          return {...probe,status:'running',mode:external?'external':'bundled',bundled:!!manifest,version:external?probe.runtimeVersion:manifest?.version,updating:!!updateTask,modelConfigured,lastError};
        }
      }catch(error){if(connection===checked){lastError=runtimeError(error);lastErrorCode=error.code??null;}}
    }
    return {ok:false,status:starting?'starting':child||(external&&connection)?'failed':'stopped',mode:external?'external':'bundled',version:external?undefined:manifest?.version,bundled:!!manifest,updating:!!updateTask,modelConfigured,lastError,...(lastErrorCode?{code:lastErrorCode}:{}),...(external?{minimumBridgeVersion:MIN_BRIDGE_VERSION,requiresBridgeUpgrade:['BRIDGE_UPGRADE_REQUIRED','BRIDGE_PROTOCOL_UNSUPPORTED'].includes(lastErrorCode)}:{})};
  }
  async function developmentNetworkAvailable(){
    if(external||closing||!connection)return false;
    const status=await health();
    return status.ok===true&&status.mode==='bundled'&&!closing&&status.capabilities?.includes('development-network-v1')===true;
  }
  async function resolveDevelopmentWorkspace(request,signal){
    const status=await start();
    if(external||!status.capabilities?.includes(DEVELOPMENT_WORKSPACE_CAPABILITY))
      throw Object.assign(new Error('当前运行时不支持工程工作目录裁决'),{code:'RUNTIME_PERMISSION_UNAVAILABLE'});
    const {grant}=await rpc('/development-workspace',{method:'POST',body:request,signal});
    return grant;
  }
  async function scopedForegroundAvailable(){return await developmentNetworkAvailable()&&(await health()).capabilities?.includes(SCOPED_HOST_TOOLS_CAPABILITY)===true;}
  const providersBusy=()=>Object.assign(new Error('模型提供商正在使用或更新，请稍后重试'),{code:'MODEL_PROVIDERS_BUSY'});
  async function start({maintenance=false}={}){if(modelProviderMutation&&!maintenance)throw providersBusy();await initialized;assertOpen();if(external&&externalConfig.discoveryFile)connection=await readConnection(externalConfig.discoveryFile);if(connection){const status=await health();if(status.ok)return status;if(external)throw Object.assign(new Error(status.lastError||'外部 DSH 桥接插件尚未就绪。'),{code:status.code??'BRIDGE_UNAVAILABLE'});}if(starting)return starting;
    if(child)throw new Error('DSH process is still running, but its bridge is unavailable. Stop it before retrying.');
    if(maintenanceTask&&!maintenance)throw maintenanceBusy();
    const epoch=stopEpoch;const checkStarting=()=>{assertOpen();if(epoch!==stopEpoch)throw new Error('DSH startup was stopped');};
    starting=(async()=>{if(external)throw new Error('External DSH bridge is unavailable; start that DSH installation first');
      const executable=nodePath || path.join(selected,'bin',process.platform==='win32'?'node.exe':'node');
      const cli=path.join(selected,'node_modules/@deepseek-ai/dsh/lib/bin.js');if(!await exists(cli)||!await exists(executable))throw new Error('The bundled DSH distribution is missing. Run npm run dsh:bundle or install a complete 沙之书 package.');
      const basePatchPath=await profile();await mkdir(workspace,{recursive:true,mode:0o700});await rm(discovery,{force:true});checkStarting();
      const launchEnv=env({managedProxy:true});checkStarting();
      child=spawn(executable,['--expose-internals',cli,'--profile','suna','--patch',basePatchPath,'--port','0','--no-open'],{cwd:workspace,env:launchEnv,stdio:['ignore','pipe','pipe'],windowsHide:true});
      const launched=child,ownerLifetime=new AbortController();ownerLifetimes.set(launched,ownerLifetime);let exited=false;let recent='';const log=buffer=>{const text=runtimeError(buffer.toString());recent=(recent+text).slice(-6000);logger({type:'dsh',level:'debug',message:text});};child.stdout.on('data',log);child.stderr.on('data',log);child.once('error',error=>{lastError=runtimeError(error);exited=true;});child.once('exit',(code,signal)=>{exited=true;ownerLifetime.abort(maintenanceChanged());
        if(readyChild===launched){
          readyChild=undefined;
          if(!stoppingOwners.has(launched)&&!closing){lastError='DSH 意外离线（'+(signal??code??'unknown')+'）';lastErrorCode='DSH_RUNTIME_EXITED';logger({type:'dsh',level:'error',message:lastError});}
        }if(child===launched){child=undefined;connection=undefined;pluginManagement.reset();clearNativeTools('runtime-stopped');const staleRelay=imageRelay;imageRelay=undefined;imageProvider=undefined;void staleRelay?.close().catch(()=>{});for(const {relay} of registryRelays.values())void relay.close().catch(()=>{});registryRelays.clear();}if(code&&lastErrorCode!=='DSH_RUNTIME_EXITED')lastError=`DSH exited ${code}: ${recent}`;});
      const deadline=Date.now()+90000;while(Date.now()<deadline){checkStarting();if(exited)throw new Error(lastError || `DSH stopped during startup: ${recent}`);try{const found=JSON.parse(await readFile(discovery,'utf8'));if(found.pid===launched.pid){connection=found;const status=await health();if(status.ok){readyChild=launched;lastError=null;return status;}}}catch{}await delay(150);}
      await stopOwned();throw new Error(`DSH startup timed out: ${recent}`);
    })();try{return await starting;}catch(error){await stopOwned();throw error;}finally{starting=undefined;}
  }
  async function stopOwned(){const owned=external?undefined:child;if(owned)stoppingOwners.add(owned);stopEpoch++;pluginManagement.reset();clearNativeTools('runtime-stopped');await Promise.allSettled([...activeNativeTransports].map(transport=>transport.revoke('NATIVE_AUTH_DISCONNECTED')));const relay=imageRelay;imageRelay=undefined;imageProvider=undefined;await relay?.close();await Promise.allSettled([...registryRelays.values()].map(({relay})=>relay.close()));registryRelays.clear();if(external){connection=undefined;return;}connection=undefined;if(!owned)return;if(owned.exitCode===null&&owned.signalCode===null)await new Promise(resolve=>{const timer=setTimeout(()=>{owned.kill('SIGKILL');},8000);owned.once('exit',()=>{clearTimeout(timer);resolve();});owned.kill('SIGTERM');});if(child===owned)child=undefined;}
  async function close(){if(closeTask)return closeTask;closing=true;lifecycle.abort(new Error('DSH runtime closed'));closeTask=(async()=>{await Promise.allSettled([...activeRuns].map(id=>rpc(`/runs/${id}/cancel`,{method:'POST',timeout:2000})));await Promise.allSettled([nativeToolsPolicy.close(),updateVerifier?.close(),stopOwned()]);await Promise.allSettled([starting,updateTask,...mutations].filter(Boolean));await stopOwned();})();return closeTask;}
  async function getRoleSkillCatalog(){
    await initialized;
    const current = connection;
    const unavailable = { status: 'unavailable', items: [] };
    if(!current || closing) return unavailable;
    try {
      const value = await rpc('/role-skills', { timeout: 4000, connection: current });
      if(!sameRuntimeConnection(current, connection)||closing)return unavailable;
      if(!external)return value;
      const items=value?.status==='ready'&&Array.isArray(value.items)?value.items.filter(item=>item?.kind==='mcp'):[];
      return items.length?{status:'ready',items}:unavailable;
    } catch {
      return unavailable;
    }
  }
  async function openGui({workspaces=[]}={}){await start();if(!external&&workspaces.length)await rpc('/workspaces',{method:'POST',body:{workspaces}});const result=await rpc('/gui');if(!result.url)throw new Error('This DSH profile has no GUI. Enable the official web profile.');return result.url;}
  async function getModelCapabilities({provider,model:requestedModel,signal}={}){
    await start();const route=registry?registrySelectionRoute(await registry.resolve('conversation')):external?externalConfig:model;
    const exactProvider=(registry?route.provider:provider||route.provider)||'deepseek-official',exactModel=(registry?route.model:requestedModel||route.model)||'deepseek-chat';
    try{const info=await rpc(`/model-info?${new URLSearchParams({provider:exactProvider,model:exactModel})}`,{signal});return {...info,ephemeralTransport:!external&&(registry?registryRelays.has(exactProvider):!!imageRelay&&exactProvider===(model.provider||'suna-model'))};}
    catch(error){if(error.status===404)return {provider:exactProvider,model:exactModel,inputModalities:[],known:false,imageInput:false,reason:'bridge.model-capabilities.unsupported'};throw error;}
  }
  async function registryModel(){
    try{const resolved=await registry.resolve('conversation');const route=registrySelectionRoute(resolved);return {...route,providerId:resolved.provider.id,source:resolved.provider.kind==='api-key'?'client':resolved.provider.kind,hasApiKey:!!resolved.provider.apiKey,externallyManaged:resolved.provider.kind==='dsh'};}
    catch{return {source:'registry',model:'',hasApiKey:false};}
  }
  function publicModel(){const {apiKey,clientConfig,...active}=model;const client=clientConfig||(!model.source?model:{});const {apiKey:clientKey,clientConfig:_,...safeClient}=client;return {...active,imageModels:active.imageModels||[],hasApiKey:!!apiKey,clientConfig:{...safeClient,hasApiKey:!!clientKey}};}
  async function setModelConfig(value){return maintain('model',async()=>{
    await initialized;assertOpen();
    if(external&&!['client','openai-auth'].includes(value.source)){externalConfig={...externalConfig,provider:String(value.provider || externalConfig.provider || 'deepseek-official').trim(),model:String(value.model || '').trim()};await saveExternal();return {source:'dsh',provider:externalConfig.provider,model:externalConfig.model,hasApiKey:false,externallyManaged:true};}
    if(external){external=false;connection=undefined;await saveExternal();}
    const source=['openai-auth','dsh'].includes(value.source)?value.source:undefined;
    const {clientOpenAI:_saved,...client}=model.clientConfig||(!model.source?model:{});
    let next;
    if(source){next={source,provider:source==='openai-auth'?'suna-openai':String(value.provider||'deepseek-official').trim(),model:String(value.model||'').trim(),clientConfig:client};}
    else{
      next={provider:value.provider||'suna-model',model:String(value.model??client.model??'').trim(),models:modelIds(value.models??client.models??[]),baseURL:String(value.baseURL??client.baseURL??'').trim(),api:value.api||client.api||'openai-completions',reasoningEffort:value.reasoningEffort??client.reasoningEffort??'',apiKey:value.apiKey===undefined?client.apiKey:String(value.apiKey),imageModels:modelIds(value.imageModels??client.imageModels??[])};
      const registered=new Set([next.model,...next.models]);if(next.imageModels.some(id=>!registered.has(id)))throw new Error('图像模型必须是已登记的默认模型或额外模型 ID');
      if(next.baseURL&&!/^https?:\/\//.test(next.baseURL))throw new Error('Model endpoint must use http or https');
    }
    next.clientOpenAI=model.source==='openai-auth'?{model:model.model}:model.clientOpenAI;
    if(source==='openai-auth')next.clientOpenAI={model:next.model};
    next.clientSource=source==='dsh'?(model.source==='openai-auth'?'openai-auth':!model.source?'client':model.clientSource):source==='openai-auth'?'openai-auth':'client';
    const confirm=await authorizeManagedStop();
    confirm();
    await writeFile(modelFile,JSON.stringify(next),{mode:0o600});model=next;secrets.add(next.apiKey);secrets.add(next.clientConfig?.apiKey);
    if(child){confirm();await stopOwned();await start({maintenance:true});}
    return publicModel();
  });}

  async function run(request){
    if(pluginManagement.busy())throw Object.assign(new Error('插件管理操作正在处理中'),{code:'DSH_PLUGIN_BUSY'});if(modelProviderMutation||maintenanceKind==='providers')throw providersBusy();pendingRuns++;
    try{return await runRequest(registry?{...request,provider:undefined,model:undefined,reasoningEffort:undefined,temperature:undefined}:request);}finally{pendingRuns--;}
  }
  async function runRequest(request){
    if(request.messageImageAccess){
      const access=request.messageImageAccess;
      if(request.testMode||request.inputSource?.kind==='suna-ttuf')throw Object.assign(new Error('此类执行轮不能读取正式会话图片'),{code:'IMAGE_ACCESS_DISABLED'});
      if(!request.character?.id||!request.conversation?.id||access.characterId!==request.character.id||access.conversationId!==request.conversation.id)throw Object.assign(new Error('会话图片与本轮角色或会话不匹配'),{code:'IMAGE_ACCESS_SCOPE_MISMATCH'});
      if(typeof access.load!=='function'||typeof access.assertCurrent!=='function')throw Object.assign(new Error('会话图片读取接口无效'),{code:'IMAGE_ACCESS_INVALID'});
      request.signal?.throwIfAborted();
      try{const value=access.assertCurrent();if(value&&typeof value.then==='function'){void Promise.resolve(value).catch(()=>{});throw Error('Invalid assertion');}}catch{throw Object.assign(new Error('本轮会话图片访问已失效'),{code:'IMAGE_ACCESS_REVOKED'});}
    }
    if(request.manualMessageAccess){
      const access=request.manualMessageAccess;
      if(request.testMode||request.inputSource?.kind==='suna-ttuf')throw Object.assign(new Error('此类执行轮不能读取正式会话图片'),{code:'IMAGE_ACCESS_DISABLED'});
      if(!request.character?.id||!request.conversation?.id||access.characterId!==request.character.id||access.conversationId!==request.conversation.id)throw Object.assign(new Error('会话图片与本轮不匹配'),{code:'IMAGE_ACCESS_SCOPE_MISMATCH'});
      if(typeof access.read!=='function'||typeof access.assertCurrent!=='function')throw Object.assign(new Error('会话图片读取接口无效'),{code:'IMAGE_ACCESS_INVALID'});
      const current=access.assertCurrent();if(current===false||current&&typeof current.then==='function'){void Promise.resolve(current).catch(()=>{});throw Object.assign(new Error('会话图片访问已失效'),{code:'IMAGE_ACCESS_REVOKED'});}
    }
    const isHookInput=request.inputSource?.kind==='suna-event-message'&&request.inputSource?.subKind==='hook-message';
    const isRestrictedEventInput=request.inputSource?.kind==='suna-ttuf'||(request.inputSource?.kind==='suna-event-message'&&!isHookInput);
    if(request.imageAccess&&(request.authority?.screenPermissionGranted!==true||request.testMode||isRestrictedEventInput))throw Object.assign(new Error('tool.disabled'),{code:'tool.disabled'});
    if(request.imageAccess&&(request.imageAccess.characterId!==request.character?.id||request.imageAccess.conversationId!==request.conversation?.id))throw Object.assign(new Error('Image access scope does not match this run'),{code:'IMAGE_ACCESS_SCOPE_MISMATCH'});
    const started=await start();
    if(isHookInput&&!started.capabilities?.includes('hook-owner-v1'))throw Object.assign(new Error('当前 DSH 桥接插件不支持授权 Hook 回合，请加载更新'),{code:'HOOK_RUNTIME_UNAVAILABLE'});
    if(isRestrictedEventInput&&!started.capabilities?.includes('ttm'))throw Object.assign(new Error('DSH bridge does not support event-message provenance; upgrade the bridge plugin'),{code:'TTM_RUNTIME_UNAVAILABLE'});if(request.signal?.aborted)throw request.signal.reason || new Error('Canceled');
    const memoryAction=request.inputSource?.kind===MEMORY_ACTION_KIND;
    if(memoryAction&&(!started.capabilities?.includes(MEMORY_ACTION_CAPABILITY)||!validMemoryAction(request,Object.keys(request.tools??{}))))
      throw Object.assign(new Error('当前 DSH 无法执行仅写工作记忆的行动轮'),{code:'MEMORY_ACTION_UNAVAILABLE'});
    if(request.inputSource?.kind==='suna-proactive'&&!started.capabilities?.includes('proactive-queue-v1'))throw Object.assign(new Error('当前 DSH 桥接插件不支持主动消息'),{code:'PROACTIVE_BRIDGE_UNAVAILABLE'});
    if(isTaskModelRun(request)&&!started.capabilities?.includes(TASK_STEP_LIMIT_CAPABILITY))
      throw Object.assign(new Error('当前 SUNA 桥接插件不支持后台子任务的 99 步限制'),{code:'TASK_BRIDGE_UNAVAILABLE'});
    const scopedForeground=request.scopedDevelopment===true&&!request.delegatedTask&&request.workspaceOnly===true&&
      typeof request.scopedDevelopmentRoot==='string'&&path.isAbsolute(request.scopedDevelopmentRoot)&&
      started.capabilities?.includes(SCOPED_HOST_TOOLS_CAPABILITY)===true;
    if(request.scopedDevelopment===true&&(external||!request.delegatedTask&&!scopedForeground||!started.capabilities?.includes('scoped-development-v1')))
      throw Object.assign(new Error('当前运行时不支持已授权项目开发'),{code:'RUNTIME_PERMISSION_UNAVAILABLE'});
    if(request.developmentNetwork!==undefined&&(request.developmentNetwork!==true||external||
      request.scopedDevelopment!==true||request.delegatedTask!==true&&!scopedForeground||request.hostFilesystemAuthority!==undefined||
      request.a2a||request.workspaceOnly&&!scopedForeground||request.runtimeNative?.confirmed!==true||!request.runtimeNative.signal||
      typeof request.assertDevelopmentNetwork!=='function'||
      request.inputSource!==undefined&&request.inputSource?.kind!=='suna-context'))
      throw Object.assign(new Error('当前运行时不支持授权项目的开发网络'),{code:'RUNTIME_PERMISSION_UNAVAILABLE'});
    if(request.hostFilesystemAuthority!==undefined&&(external||!started.capabilities?.includes('host-filesystem-authority-v1')||!started.capabilities?.includes('dsh-native-policy-v1')||
      request.hostFilesystemAuthority.mode==='administrator-read'&&!started.capabilities?.includes(HOST_READ_CAPABILITY))){
      if(request.delegatedTask)throw Object.assign(new Error('当前运行时不支持管理员目录权限'),{code:'RUNTIME_PERMISSION_UNAVAILABLE'});
      request.onHostFilesystemUnavailable?.();
      request={...request,hostFilesystemAuthority:undefined};
    }
    const runtimeCapabilities={...(request.a2a?{a2aRuntimeId:started.a2aRuntimeId,a2aRuntimePid:started.pid}:{}),modelRecovery:started.capabilities?.includes('model-recovery-v1')===true,contextBudget:started.capabilities?.includes('context-budget-v1')===true};
    request.onEvent?.({type:'runtime-capabilities',capabilities:runtimeCapabilities});
    const runConnection=connection,runEpoch=stopEpoch;
    const runRpc=async(route,options={})=>{
      try{return await rpc(route,{...options,connection:runConnection});}
      catch(error){
        const failure=nativeConnectionFailure(error);
        if(['bridge-auth-rejected','connection-refused'].includes(failure)&&sameRuntimeConnection(connection,runConnection)&&stopEpoch===runEpoch)clearNativeTools(failure);
        throw error;
      }
    };
    const names=Object.keys(request.tools || {});const latest=request.messages?.at(-1);let input=request.inputPrompt || request.input || (typeof latest?.content==='string'?latest.content:latest?.text) || '';
    if(request.testMode&&!request.workspace)throw new Error('Test runs require an isolated workspace');
    const cwd=request.projectIdentity&&!scopedForeground?request.workspace:path.resolve(request.workspace || workspace);
    if(!request.projectIdentity||scopedForeground)await mkdir(cwd,{recursive:true,mode:0o700});
    const definitions=request.toolDefinitions || [];
    const completionTools=definitions.filter(definition=>definition.completionPolicy==='wait-for-exit').map(definition=>definition.name);
    if(completionTools.length&&(!request.delegatedTask||!started.capabilities?.includes('client-tool-completion-v1')||completionTools.some(name=>!names.includes(name))))
      throw Object.assign(new Error('当前 DSH 桥接插件不支持此任务的工具完成模式'),{code:'TOOL_TIMEOUT_UNSUPPORTED'});
    const toolTimeouts=Object.fromEntries(definitions.filter(d=>d.timeoutMs!==undefined).map(d=>{if(!Number.isSafeInteger(d.timeoutMs)||d.timeoutMs<100||d.timeoutMs>600000)throw Object.assign(new Error('工具超时设置无效'),{code:'TOOL_TIMEOUT_INVALID'});return [d.name,d.timeoutMs];}));
    if(Object.values(toolTimeouts).some(value=>value>120000)&&!started.capabilities?.includes('client-tool-timeouts-v1'))throw Object.assign(new Error('当前 DSH 插件不支持扩展工具超时'),{code:'TOOL_TIMEOUT_UNSUPPORTED'});
    const toolDescriptions=Object.fromEntries(definitions.filter(d=>typeof d.description==='string').map(d=>[d.name,d.description]));
    const toolSchemas={...Object.fromEntries(definitions.filter(d=>d.parameters).map(d=>[d.name,{description:d.description,parameters:d.parameters}])),...request.toolSchemas};
    const toolTerminations={...Object.fromEntries(definitions.filter(d=>d.terminate!==undefined).map(d=>[d.name,typeof d.terminate==='boolean'?d.terminate:String(d.terminate).toLowerCase()==='true'])),...request.toolTerminations};
    const resolved=registry?await registry.resolve('conversation'):null;
    if(external&&resolved&&resolved.provider.kind!=='dsh')throw Object.assign(new Error('外部 DSH 无法使用 Client 提供商，请切换内置 DSH'),{code:'EXTERNAL_CLIENT_PROVIDER_UNAVAILABLE'});
    const route=resolved?registrySelectionRoute(resolved):external?externalConfig:model;
    if(resolved&&request.provider&&![route.provider,resolved.provider.id].includes(request.provider))throw Object.assign(new Error('对话模型与选择的提供商不匹配'),{code:'MODEL_PROVIDER_MISMATCH'});
    if(resolved&&request.model&&request.model!==route.model&&!resolved.provider.models.some(m=>(m.upstreamModel||m.id)===request.model))throw Object.assign(new Error('对话模型未配置'),{code:'MODEL_NOT_CONFIGURED'});
    const temperature=resolved?resolved.selection.temperature:request.temperature;
    if(temperature!==undefined){
      assertTemperatureSupported(resolved?.provider??{kind:'dsh'},resolved?.model??resolved?.provider.models.find(item=>item.id===resolved.selection.modelId),{...resolved?.selection,temperature});
      if(!started.capabilities?.includes('temperature-v1'))throw Object.assign(new Error('当前 DSH 桥接插件不支持每轮温度，请更新并加载桥接插件'),{code:'MODEL_TEMPERATURE_BRIDGE_UNSUPPORTED'});
    }
    let inputLimits,splitInstructionId,workMemoryProof,a2aProof;
    if(typeof request.prepareInput==='function'){
      const exactProvider=resolved?route.provider:request.provider||route.provider||'deepseek-official',exactModel=request.model||route.model||'deepseek-chat';
      let info;try{info=await runRpc(`/model-info?${new URLSearchParams({provider:exactProvider,model:exactModel})}`,{signal:request.signal});}catch(error){if(error.status!==404)throw error;info={known:false,inputModalities:[],imageInput:false};}
      inputLimits=inputBudgetFromModel(info,{provider:exactProvider,model:exactModel,maxTokens:request.maxTokens||4096});
      const instruction=request.conversation?.kind==='direct'&&request.runtimeNative?.confirmed===true&&!request.a2a&&!request.testMode&&request.inputSource?.kind!=='suna-ttuf'&&started.capabilities?.includes('direct-input-context-split-v1')?request.runtimeReviewInstruction:undefined;
      const measure=value=>estimatePreparedInput(instruction?{...value,inputPrompt:instruction.text+'\n'+value.inputPrompt}:value,toolSchemas,inputLimits.text);
      const prepared=await request.prepareInput({limits:inputLimits,measure,signal:request.signal,reviewInstructionId:instruction?.id});request.signal?.throwIfAborted();
      if(!prepared||!Array.isArray(prepared.messages)||typeof prepared.prompt!=='string'||typeof prepared.inputPrompt!=='string')throw Object.assign(new Error('本轮输入准备失败'),{code:'INPUT_PREPARATION_INVALID'});
      workMemoryProof=prepared.workMemoryProof;
      a2aProof=prepared.a2aProof;
      if(instruction && prepared.splitInstructionId===instruction.id)splitInstructionId=instruction.id;
      request={...request,messages:prepared.messages,prompt:prepared.prompt,developerPrompt:prepared.developerPrompt??'',...(prepared.developerPromptExtras?{developerPromptExtras:prepared.developerPromptExtras}:{}),inputPrompt:prepared.inputPrompt,messageImageAccess:prepared.messageImageAccess};input=prepared.inputPrompt;
    }
    // The bridge reads messages only as a fallback for missing input. Keep that
    // fallback for empty prepared input and callers that only supply messages.
    const hasExplicitInput=typeof input==='string'&&input.length>0;
    const payload={...(!external&&!request.a2a&&!request.testMode&&!isRestrictedEventInput&&started.capabilities?.includes('role-skills-v1')&&request.roleSkillIds?.length?{roleSkillIds:request.roleSkillIds}:{}),...(request.a2a?{a2a:{...request.a2a,runtimeId:started.a2aRuntimeId}}:{}),...(request.character&&!request.testMode&&!external?{workspaceTitle:`${request.character.name||request.character.id}-workbench`}:{}),contextId:request.contextId,...(splitInstructionId?{splitInstructionId}:{}),...(typeof workMemoryProof==='string'?{workMemoryProof}:{}),...(a2aProof?{a2aProof}:{}),prompt:request.prompt,developerPromptSource:request.developerPromptSource,developerPromptExtras:request.developerPromptExtras,developerPrompt:request.developerPrompt??'',input,inputSource:request.inputSource,...(request.inputSource?.kind==='suna-context'&&request.runtimeReviewInstruction?{runtimeReviewInstruction:request.runtimeReviewInstruction}:{}),...(!hasExplicitInput?{messages:request.messages}:{}),tools:names,toolSchemas,toolDescriptions,toolTerminations,toolTimeouts,...(completionTools.length?{completionTools}:{}),terminalTools:request.terminalTools,provider:resolved?route.provider:request.provider || route.provider || 'deepseek-official',model:request.model || route.model || 'deepseek-chat',reasoningEffort:request.reasoningEffort ?? route.reasoningEffort,...(temperature!==undefined?{temperature}:{}),maxTokens:request.maxTokens,maxSteps:request.maxSteps,...(request.delegatedTask===true?{delegatedTask:true}:{}),inputLimits,cwd};
    if(request.conversation?.kind==='group'&&!request.a2a){
      if(!started.capabilities?.includes('incremental-group-history-v1'))throw Object.assign(new Error('当前 DSH 桥接插件不支持增量群聊历史，请更新并加载插件'),{code:'GROUP_HISTORY_BRIDGE_UNSUPPORTED'});
      payload.groupHistoryScope={conversationId:request.conversation.id,characterId:request.character.id};
    }
    if(request.a2aFacts&&!started.capabilities?.some(value=>['a2a-sessions-v1','a2a-sessions-v2'].includes(value)))throw Object.assign(new Error('当前 DSH 插件不支持 A2A 事实来源'),{code:'A2A_RUNTIME_UNAVAILABLE'});
    if(request.a2a&&!started.capabilities?.includes('a2a-intrinsic-tools-v1'))throw Object.assign(new Error('当前 DSH 插件不支持 A2A 固有角色工具，请更新对应插件'),{code:'A2A_RUNTIME_UNAVAILABLE'});
    if(request.a2a&&(!started.capabilities?.includes('a2a-sessions-v2')||typeof started.a2aRuntimeId!=='string'))throw Object.assign(new Error('当前 DSH 插件不支持独立 A2A 会话'),{code:'A2A_RUNTIME_UNAVAILABLE'});
    if(payload.developerPromptSource==='dsh-original'&&!started.capabilities?.includes('original-system-prompt-v1'))throw Object.assign(new Error('当前 DSH 桥接插件不支持原版系统提示词，请加载更新'),{code:'DSH_ORIGINAL_PROMPT_UNAVAILABLE'});
    if(payload.developerPrompt&&!started.capabilities?.includes('client-prompt-layers-v1'))throw Object.assign(new Error('当前 DSH 桥接插件尚未支持 Client 开发提示词，请先升级插件'),{code:'CLIENT_PROMPT_LAYERS_UNAVAILABLE'});
    // Prices and identities belong to the dispatched request, not whatever a
    // later settings refresh selects. Only exact observed model routes match.
    const telemetryProvider=payload.provider,telemetryModel=payload.model;
    const telemetryModels=resolved?structuredClone(resolved.provider.models ?? []):[];
    const telemetrySelectedModel=resolved?.model?structuredClone(resolved.model):telemetryModels.find(item=>item.id===resolved?.selection.modelId);
    const telemetryProviderId=resolved?.provider.id ?? null,telemetryProviderKind=resolved?.provider.kind ?? null;
    const modelCalls=new Map();
    const recordModelCall=call=>{
      if(!call||typeof call.id!=='string'||!call.id||call.id.length>1000||modelCalls.has(call.id))return null;
      const sameProvider=[telemetryProvider,payload.provider].includes(call.upstreamProvider),primary=call.modelId===telemetryModel&&sameProvider;
      const configured=primary?telemetrySelectedModel:telemetryModels.find(item=>telemetryProviderKind==='dsh'?item.upstreamProvider===call.upstreamProvider&&(item.upstreamModel||item.id)===call.modelId:sameProvider&&item.id===call.modelId);
      const metric=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
      const labels=['id','stage','sessionId','attemptId','compactionId','modelId','reasoningEffort','dispatchedAt','finishedAt'];
      const actual={...Object.fromEntries(labels.map(key=>[key,typeof call[key]==='string'?call[key].slice(0,1000):null])),
        category:'runtime-loop',kind:call.kind==='compaction'?'compaction':'model',status:['completed','failed','canceled','unknown'].includes(call.status)?call.status:'unknown',
        ...Object.fromEntries(['turn','step','sessionSequence'].map(key=>[key,metric(call[key])])),
        usage:{...Object.fromEntries(['input','cacheRead','cacheWrite','cacheWrite1h','output','reasoning','total'].map(key=>[key,metric(call.usage?.[key])])),
          source:['provider','derived-provider'].includes(call.usage?.source)?call.usage.source:'unavailable',coverage:['complete','partial'].includes(call.usage?.coverage)?call.usage.coverage:'unknown',
          observedFields:(Array.isArray(call.usage?.observedFields)?call.usage.observedFields:[]).filter(key=>['input','cacheRead','cacheWrite','cacheWrite1h','output','reasoning','total'].includes(key))},
        timing:{...(call.streamTraceId&&imageLease?.providerRequests?{providerRequests:imageLease.providerRequests(call.streamTraceId,call.harnessFirst)}:{}),...Object.fromEntries(['ttftMs','generationMs','totalMs','tps'].map(key=>[key,metric(call.timing?.[key])])),scope:['dsh-llm-stream','dsh-attempt-start'].includes(call.timing?.scope)?call.timing.scope:null},
        providerId:configured?telemetryProviderId:null,providerKind:configured?telemetryProviderKind:null,configuredModelId:configured?.id ?? null,
        upstreamProvider:primary?telemetryProvider:typeof call.upstreamProvider==='string'?call.upstreamProvider.slice(0,400):null,
        pricingSnapshot:configured?.pricing?structuredClone(configured.pricing):null};
      const safe=redactRuntime(actual);modelCalls.set(call.id,safe);return safe;
    };
    if(request.imageAccess||request.messageImageAccess){const capability=await getModelCapabilities({provider:payload.provider,model:payload.model,signal:request.signal});if(!capability.imageInput||!capability.ephemeralTransport){const code=request.messageImageAccess?'IMAGE_UNSUPPORTED':'model.images.unsupported';throw Object.assign(new Error(request.messageImageAccess?'当前模型或运行环境不支持会话图片，请选择支持图片输入的内置模型':code),{code});}}
    const delegatedNative=request.delegatedTask===true&&request.testMode===true&&['harness-web-files-v1','runtime-native-permissions-v2','dsh-native-policy-v1'].every(capability=>started.capabilities?.includes(capability));
    const runtimeOwnsPolicy=started.capabilities?.includes('dsh-native-policy-v1')===true;
    if(runtimeOwnsPolicy&&request.runtimeNative?.confirmed===true&&!request.testMode&&!isRestrictedEventInput&&request.inputSource?.kind!=='suna-event-message'){
      payload.inputSource={kind:'suna-context'};
      if(request.runtimeReviewInstruction)payload.runtimeReviewInstruction=request.runtimeReviewInstruction;
    }
    if(delegatedNative&&started.capabilities.includes(DELEGATED_NATIVE_CAPABILITY)){
      payload.inputSource={kind:'suna-context'};
      if(request.runtimeReviewInstruction)payload.runtimeReviewInstruction=request.runtimeReviewInstruction;
    }
    if(!external&&!request.workspaceOnly&&!request.delegatedTask&&!request.a2a&&!request.testMode&&runtimeOwnsPolicy&&
      started.capabilities?.includes('native-push-scope-v1')&&request.runtimeReviewInstruction&&
      request.inputSource?.kind!=='suna-ttuf'&&request.inputSource?.kind!=='suna-proactive'){
      payload.nativePushInstruction=request.runtimeReviewInstruction;
    }
    const nativeEligible=(!request.workspaceOnly||!external&&started.capabilities?.includes('scoped-development-v1'))&&started.capabilities?.includes('runtime-native-permissions-v2')&&runtimeOwnsPolicy&&request.runtimeNative?.confirmed===true&&!request.runtimeNative.signal?.aborted&&!request.a2a&&(!request.testMode||delegatedNative)&&!isRestrictedEventInput;
    const hostAuthority=request.hostFilesystemAuthority;
    const adminReads=hostAuthority!==undefined&&started.capabilities?.includes(HOST_READ_CAPABILITY);
    const readerTask=request.delegatedTask===true&&hostAuthority?.mode==='administrator-read';
    const readOverride=tool=>adminReads&&hostReadNativeTool(tool?.name);
    let nativeBinding,nativeAllow=[];
    if(nativeEligible){
      const state=await nativeExecutionState();
      if(state.status==='connected'&&typeof state.bridgeCatalogRevision==='string'&&state.bridgeCatalogRevision){
        nativeBinding=state;
        nativeAllow=state.tools.filter(tool=>tool.available&&!names.includes(tool.name)&&
          (readOverride(tool)||!readerTask&&tool.name!=='list_directory'&&tool.effectiveEnabled&&
            (!delegatedNative||tool.name==='web_fetch'||started.capabilities.includes(DELEGATED_NATIVE_CAPABILITY)&&delegatedNativeTool(tool.name))&&
            (!['web_search','web_fetch'].includes(tool.name)||started.capabilities.includes('harness-web-files-v1'))))
          .map(tool=>tool.name);
        payload.nativeTools={protocol:RUNTIME_NATIVE_PROTOCOL,allow:nativeAllow,catalogRevision:state.bridgeCatalogRevision};
        if(request.workspaceOnly)payload.workspaceOnly=true;
      }
    }
    const processTools=definitions.filter(definition=>definition.runtimeProcess===true).map(definition=>definition.name);
    if(processTools.length&&started.capabilities?.includes(DEVELOPMENT_PROCESS_CAPABILITY))payload.developmentProcessTools=processTools;
    if(request.projectIdentity)payload.projectIdentity={root:request.projectIdentity.root,device:request.projectIdentity.device,inode:request.projectIdentity.inode,sourceKind:request.projectIdentity.sourceKind};
    if(request.scopedDevelopment===true){
      if(!payload.nativeTools?.allow.includes('bash'))throw Object.assign(new Error('当前运行时未提供项目执行工具'),{code:'RUNTIME_PERMISSION_UNAVAILABLE'});
      payload.scopedDevelopment=true;
      if(!request.delegatedTask&&typeof request.scopedDevelopmentRoot==='string'&&path.isAbsolute(request.scopedDevelopmentRoot))
        payload.scopedDevelopmentRoot=request.scopedDevelopmentRoot;
      if(request.developmentNetwork===true&&started.capabilities?.includes('development-network-v1'))payload.developmentNetwork=true;
    }
    const checkDevelopmentNetwork=()=>{
      try{return !request.signal?.aborted&&!request.runtimeNative?.signal?.aborted&&request.assertDevelopmentNetwork()===true;}
      catch{return false;}
    };
    const checkHostAuthority=async()=>{
      try{return !request.signal?.aborted&&!request.runtimeNative?.signal?.aborted&&hostAuthority.assertCurrent()!==false&&
        (!hostAuthority.revalidate||await hostAuthority.revalidate()===true)&&hostAuthority.assertCurrent()!==false;}catch{return false;}
    };
    if(hostAuthority!==undefined){
      if(external||request.a2a||(payload.inputSource?.kind!=='suna-context'&&!isHookInput)||!['administrator','administrator-read'].includes(hostAuthority?.mode)||
        !started.capabilities?.includes('host-filesystem-authority-v1')||!await checkHostAuthority())
        throw Object.assign(new Error('当前运行无法确认管理员目录权限'),{code:'TASK_PROJECT_DENIED'});
      if(readerTask&&!nativeAllow.length)
        throw Object.assign(new Error('当前 DSH 未提供原生文件读取工具'),{code:'RUNTIME_PERMISSION_UNAVAILABLE'});
      if(nativeAllow.length)payload.hostFilesystemAuthority=hostAuthority.mode;
    }
    if(request.privateAdministrator===true&&!external&&started.capabilities?.includes(DEVELOPMENT_PROCESS_POLICY_CAPABILITY)&&
      payload.nativeTools?.allow?.length&&(payload.hostFilesystemAuthority==='administrator'||
        request.delegatedTask===true&&request.projectIdentity?.sourceKind==='private'))payload.privateAdministrator=true;
    if(request.executionPreset==='danger-full-access'&&!external&&!request.delegatedTask&&!request.a2a&&
      payload.inputSource?.kind==='suna-context'&&payload.nativeTools?.allow?.length&&
      started.capabilities?.includes(DEVELOPMENT_PROCESS_POLICY_CAPABILITY))payload.executionPreset='danger-full-access';
    let id,imageLease,scopedHostLease;const revokeRun=()=>{if(id)void runRpc(`/runs/${id}/cancel`,{method:'POST'}).catch(()=>{});};
    if(registry&&!external&&registryRelays.has(payload.provider)){const entry=registryRelays.get(payload.provider);payload.provider=entry.provider;imageLease=entry.relay.prepare({contextId:request.contextId,provider:payload.provider,model:payload.model,imageAccess:request.imageAccess,messageImageAccess:request.messageImageAccess,manualMessageAccess:request.manualMessageAccess,inputLimits,developerPrompt:payload.developerPrompt,developerPromptSource:payload.developerPromptSource,signal:request.signal,cancel:revokeRun});payload.imageLeaseId=imageLease.id;}
    if(!registry&&!external&&(!model.source||model.source==='openai-auth')&&imageRelay&&payload.provider===(model.provider||'suna-model')){payload.provider=imageProvider;imageLease=imageRelay.prepare({contextId:request.contextId,provider:payload.provider,model:payload.model,imageAccess:request.imageAccess,messageImageAccess:request.messageImageAccess,manualMessageAccess:request.manualMessageAccess,inputLimits,developerPrompt:payload.developerPrompt,developerPromptSource:payload.developerPromptSource,signal:request.signal,cancel:revokeRun});payload.imageLeaseId=imageLease.id;}
    if(request.messageImageAccess&&!imageLease)throw Object.assign(new Error('当前运行环境没有可用的会话图片通道'),{code:'IMAGE_UNSUPPORTED'});
    if(activeContexts.has(request.contextId)){imageLease?.close();throw Object.assign(new Error('This character conversation already has an active run'),{code:'RUN_CONTEXT_BUSY'});}
    const pendingImageSteers=new Set();
    // DSH drains the prior step's tool batch before admitting queued steering.
    let imageSteerGeneration=0,userSteerGeneration=0,pendingUserSteer,pendingUserContinuation=true;
    const executionState={invalidatePendingReplies:(deliveryId,continueCurrent=true)=>{pendingUserContinuation=continueCurrent;if(pendingUserSteer!==deliveryId){pendingUserSteer=deliveryId;userSteerGeneration++;}},armImageSteer:(pluginId,deliveryId)=>{
      const key=JSON.stringify([pluginId,deliveryId]);
      if((imageLease?.lastConversationStepHadImages()||pendingImageSteers.size)&&!pendingImageSteers.has(key)){
        pendingImageSteers.add(key);
        imageSteerGeneration++;
      }
    },memoryAction,proactive:request.inputSource?.kind==='suna-proactive',coreRunId:request.runId,restricted:isRestrictedEventInput||!!request.a2a,restrict:()=>{imageLease?.restrict();void scopedHostLease?.close();request.onAuthorityRestricted?.();}};activeContexts.set(request.contextId,executionState);
    assertOpen();try{
      if(payload.developmentNetwork===true&&typeof openScopedHostTools==='function'&&request.taskWorkspace&&
      started.capabilities?.includes(SCOPED_HOST_TOOLS_CAPABILITY)&&checkDevelopmentNetwork()){
      const nativeSignal=AbortSignal.any([lifecycle.signal,request.signal,request.runtimeNative?.signal].filter(Boolean));
      scopedHostLease=await openScopedHostTools({project:payload.scopedDevelopmentRoot??cwd,taskWorkspace:request.taskWorkspace,characterId:request.character?.id,
        signal:nativeSignal,assertCurrent:checkDevelopmentNetwork,identifyProcess:async pid=>id&&checkDevelopmentNetwork()&&
          (await runRpc('/runs/'+id+'/development-process',{method:'POST',body:{pid},timeout:3000})).owned===true}).catch(()=>{request.onEvent?.({type:'scoped-host-tools-unavailable'});return null;});
      if(scopedHostLease&&!executionState.restricted&&checkDevelopmentNetwork()&&validScopedHostTools(scopedHostLease.projection))payload.scopedHostTools=scopedHostLease.projection;
      else if(scopedHostLease){await scopedHostLease.close();scopedHostLease=undefined;}
    }
      if(request.messageImageAccess)await imageLease.loadMessageImages();request.signal?.throwIfAborted();assertOpen();if(!sameRuntimeConnection(connection,runConnection)||stopEpoch!==runEpoch)throw new Error('DSH connection changed before run admission');if(request.runtimeNative?.signal?.aborted&&payload.nativeTools){nativeAllow=[];payload.nativeTools.allow=[];delete payload.hostFilesystemAuthority;}
    if(payload.hostFilesystemAuthority&&!await checkHostAuthority())throw Object.assign(new Error('管理员目录权限已失效'),{code:'TASK_PROJECT_DENIED'});
    if(request.developmentNetwork===true&&!checkDevelopmentNetwork())throw Object.assign(new Error('开发网络授权已失效'),{code:'TASK_PROJECT_DENIED'});
    ({id}=await runRpc('/runs',{method:'POST',body:payload}));}catch(error){imageLease?.close();await scopedHostLease?.close();if(activeContexts.get(request.contextId)===executionState)activeContexts.delete(request.contextId);throw error;}executionState.runtimeRunId=id;activeRuns.add(id);let after=0;let canceled=false;
    const nativeTransport=createRuntimeNativeToolsTransport({binding:nativeBinding,allow:nativeAllow,readOverride,signals:[request.signal,request.runtimeNative?.signal,lifecycle.signal],revalidate:payload.developmentNetwork?checkDevelopmentNetwork:payload.hostFilesystemAuthority?checkHostAuthority:undefined,onRevoked:reason=>request.onEvent?.({type:'native-execution-revoked',source:'client',reason}),post:body=>runRpc(`/runs/${id}/native-authorizations`,{method:'POST',body,timeout:2500})});
    activeNativeTransports.add(nativeTransport);executionState.nativeTransport=nativeTransport;
    const cancel=()=>{canceled=true;void runRpc(`/runs/${id}/cancel`,{method:'POST'}).catch(()=>{});};request.signal?.addEventListener('abort',cancel,{once:true});if(request.signal?.aborted)cancel();
    try{while(true){const state=await runRpc(`/runs/${id}?after=${after}`);for(const event of state.events){after=Math.max(after,event.sequence);if(event.type==='native-execution-revoked'&&event.reason==='project-directory-changed')executionState.restrict?.();if(nativeTransport.handle(event))continue;if(event.type==='ttm-admitted'&&pendingUserSteer===JSON.stringify([event.source?.pluginId,event.deliveryId]))pendingUserSteer=undefined;if(event.type==='ttm-admitted')pendingImageSteers.delete(JSON.stringify([event.source?.pluginId,event.deliveryId]));if(event.type==='user-input-admitted'&&event.deliveryId===pendingUserSteer)pendingUserSteer=undefined;if(event.type==='ttm-accepted'&&event.authorityRestricted===true&&!executionState.restricted){executionState.restricted=true;executionState.restrict?.();void nativeTransport.revoke('NATIVE_AUTH_REVOKED');}if(event.type==='model-call'){const call=recordModelCall(event.call);if(call)request.onEvent?.({type:'model-call',sequence:event.sequence,call});}else request.onEvent?.(redactRuntime(event));if(event.type==='tool-call'){
        // Snapshot before claim awaits. An already registered call must not
        // regain delivery when the superseding TTUF is admitted mid-claim.
        const sendGeneration=imageSteerGeneration,sendAwaitedSteer=pendingImageSteers.size>0,replyGeneration=userSteerGeneration,replyAwaitedInput=!!pendingUserSteer;
        let value,claimed=false;try{const callback=Object.hasOwn(request.tools??{},event.name)?request.tools[event.name]:undefined;if(typeof callback!=='function')throw Object.assign(new Error('Tool callback unavailable'),{code:'tool.disabled'});let claim;try{claim=await runRpc(`/runs/${id}/tools/claim`,{method:'POST',body:{callId:event.callId}});}catch(error){if(error.status!==404)throw error;claim={authorityRestricted:event.authorityRestricted===true};}claimed=true;const restricted=()=>executionState.restricted||claim.authorityRestricted===true;
          if(event.name==='send_message'&&(replyAwaitedInput||replyGeneration!==userSteerGeneration||pendingUserSteer))
            value={ok:true,status:'superseded',terminate:pendingUserContinuation!==true};
          else if(event.name==='send_message'&&(sendAwaitedSteer||sendGeneration!==imageSteerGeneration||pendingImageSteers.size))
            value=failedToolReceipt({code:'TTM_IMAGE_ATTEMPT_SUPERSEDED'});
          else try{
            const runtimeProcess=!external&&processTools.includes(event.name)&&started.capabilities?.includes(DEVELOPMENT_PROCESS_CAPABILITY)&&!restricted()&&
              createRuntimeProcessTransport({lifetime:AbortSignal.any([lifecycle.signal,request.signal,request.runtimeNative?.signal].filter(Boolean)),
                assertCurrent:()=>{if(restricted())throw Object.assign(new Error('DSH authority revoked'),{code:'RUNTIME_PERMISSION_UNAVAILABLE'});},
                request:async spec=>{
                  const response=await fetch(new URL(`/runs/${id}/development-processes`,runConnection.endpoint),{method:'POST',
                    headers:{authorization:`Bearer ${runConnection.token}`,'content-type':'application/json'},body:JSON.stringify({callId:event.callId,...spec,...(spec.requireRuntimePolicy&&!started.capabilities?.includes(DEVELOPMENT_PROCESS_POLICY_CAPABILITY)?{requireOuterSandbox:true}:{})}),
                    signal:AbortSignal.any([lifecycle.signal,...(request.signal?[request.signal]:[])])});
                  if(!response.ok){const detail=await response.json().catch(()=>null);throw Object.assign(new Error(runtimeError(detail?.error??'DSH process admission failed')),
                    {code:detail?.code??'RUNTIME_PERMISSION_UNAVAILABLE',status:response.status,developmentDecision:true});}
                  return response;
                },control:(processId,action,input)=>runRpc(`/runs/${id}/development-processes/${processId}/${action}`,
                  {method:'POST',body:{callId:event.callId,...input}})});
            value=await callback(event.args,{bridgeCallId:event.callId,runtimeProcess:runtimeProcess||undefined,get authorityRestricted(){return restricted();},resolveDevelopmentWorkspace:!external&&started.capabilities?.includes(DEVELOPMENT_WORKSPACE_CAPABILITY)&&!restricted()?async (request,signal)=>{try{const {grant}=await runRpc(`/runs/${id}/development-workspace`,{method:'POST',body:{callId:event.callId,request},signal});return grant;}catch(error){error.developmentDecision=true;throw error;}}:undefined,runtimeNativePolicy:request.delegatedTask&&payload.hostFilesystemAuthority&&!restricted()?claim.runtimeNativePolicy:undefined,captureImage:async()=>{if(restricted()||event.name!=='screenshot')throw Object.assign(new Error('tool.disabled'),{code:'tool.disabled'});if(!imageLease)throw Object.assign(new Error('model.images.unsupported'),{code:'model.images.unsupported'});return imageLease.captureImage();},readAttachmentImage:async ref=>{if(restricted()||event.name!=='suna_read_attachment')throw Object.assign(new Error('tool.disabled'),{code:'tool.disabled'});if(!imageLease||!request.manualMessageAccess)throw Object.assign(new Error('当前运行环境不支持附件图片读取'),{code:'IMAGE_UNSUPPORTED'});return imageLease.readMessageImage(ref);},readMessageImage:async ref=>{if(restricted()||event.name!=='read_message_image')throw Object.assign(new Error('tool.disabled'),{code:'tool.disabled'});if(!imageLease||!request.manualMessageAccess)throw Object.assign(new Error('当前运行环境不支持会话图片读取'),{code:'IMAGE_UNSUPPORTED'});return imageLease.readMessageImage(ref);}});}
          catch(error){
            if(event.name!=='send_message'||error?.code!=='INVALID_MESSAGE_XML'||error.deliveryPhase!=='before-admission')throw error;
            value=failedToolReceipt(error);
          }
          await runRpc(`/runs/${id}/tools`,{method:'POST',body:{callId:event.callId,value:value??{ok:true}}});}catch(error){
          // A lost RPC response can follow a committed send. Reconcile SQLite
          // and repeat only its receipt, never the tool or the channel send.
          if(claimed&&event.name==='send_message'&&event.args?.terminate===false&&!executionState.restricted&&!request.signal?.aborted){
            const accepted=request.reconcileProgressSend?.(event.callId,value);
            if(accepted){
              try{
                await runRpc(`/runs/${id}/tools`,{method:'POST',body:{callId:event.callId,value:accepted}});
                continue;
              }catch(retryError){
                // The bridge already consumed the first POST or the call expired.
                // In both cases its own run state determines the next step.
                if(retryError.status===409)continue;
              }
            }
          }
          if(error?.developmentDecision&&typeof error.code==='string'){
            const value={ok:false,error:{code:error.code,message:runtimeError(error).slice(0,750)},terminate:false};
            await runRpc(`/runs/${id}/tools`,{method:'POST',body:{callId:event.callId,value}}).catch(()=>{});
          }else await runRpc(`/runs/${id}/tools`,{method:'POST',body:{callId:event.callId,error:failedToolReceipt(error).error.code}}).catch(()=>{});
        }}}
      for(const item of state.modelCalls ?? []){const call=recordModelCall(item);if(call)request.onEvent?.({type:'model-call',call});}
      if(!['running','queued'].includes(state.status)&&state.settled!==false){if(state.status==='failed'){
        if(state.errorCode==='EPHEMERAL_CLEANUP_FAILED'){
          imageLease?.close();
          throw Object.assign(new Error('Ephemeral run cleanup failed'),{code:'EPHEMERAL_CLEANUP_FAILED',leaseReleased:!!imageLease,finalSendTaskId:state.finalSendTaskId,sessionId:state.sessionId});
        }
        const recovery=safeRecovery(state.recovery);throw Object.assign(new Error(runtimeError(state.error || 'DSH run failed')),recovery&&['AUTH_REQUIRED','INSUFFICIENT_BALANCE','MODEL_RETRY_EXHAUSTED','NO_VISIBLE_OUTPUT'].includes(state.errorCode)?{code:state.errorCode,recovery}:isBridgeFailure(state.errorCode)||state.errorCode==='TASK_PROJECT_DENIED'?{code:state.errorCode}:{});}if(state.status==='canceled'||canceled)throw new Error('Canceled');return {text:redactRuntime(state.text),sessionId:state.sessionId,status:state.status,usage:state.usage,modelCalls:[...modelCalls.values()],capabilities:runtimeCapabilities};}await delay(70);}
    }catch(error){error.capabilities=runtimeCapabilities;error.modelCalls=[...modelCalls.values()];await nativeTransport.revoke('NATIVE_AUTH_DISCONNECTED');await runRpc(`/runs/${id}/cancel`,{method:'POST'}).catch(()=>{});throw error;}finally{await nativeTransport.close();activeNativeTransports.delete(nativeTransport);imageLease?.close();await scopedHostLease?.close();activeRuns.delete(id);if(activeContexts.get(request.contextId)===executionState)activeContexts.delete(request.contextId);request.signal?.removeEventListener('abort',cancel);}
  }
  async function deliverUserInput(request){
    await initialized;assertOpen();request.signal?.throwIfAborted();
    if(typeof request.contextId!=='string'||!request.contextId||typeof request.coreRunId!=='string'||!request.coreRunId||typeof request.deliveryId!=='string'||!request.deliveryId||request.deliveryId.length>200||typeof request.content!=='string'||!request.content.trim()||Buffer.byteLength(request.content,'utf8')>65536)throw Object.assign(new Error('Invalid direct user input'),{code:'DIRECT_INPUT_INVALID',definite:true});
    const execution=activeContexts.get(request.contextId);
    if(!connection||!execution||execution.coreRunId!==request.coreRunId)return {accepted:false,reason:'idle'};
    if(execution.memoryAction||!execution.runtimeRunId)return {accepted:false,reason:'settling'};
    execution.invalidatePendingReplies(request.deliveryId);
    try{const receipt=await rpc('/user-inputs',{method:'POST',signal:AbortSignal.any([...(request.signal?[request.signal]:[]),AbortSignal.timeout(15000)]),body:{contextId:request.contextId,expectedRunId:execution.runtimeRunId,deliveryId:request.deliveryId,content:request.content,...(request.reviewInstruction?{reviewInstruction:request.reviewInstruction}:{})}});if(receipt?.accepted===true&&(receipt.runId!==execution.runtimeRunId||receipt.deliveryId!==request.deliveryId||receipt.appliedMode!=='steer'))throw Object.assign(new Error('Direct input acknowledgement did not match this request'),{code:'DIRECT_INPUT_UNCERTAIN'});return receipt;}
    catch(error){if(error.status===404)throw Object.assign(new Error('DSH bridge does not support direct user steer'),{code:'DIRECT_STEER_UNAVAILABLE',definite:true});if([400,409,413,429].includes(error.status))error.definite=true;throw error;}
  }
  async function endA2A(request){await initialized;assertOpen();if(typeof request?.runtimeId!=='string')return {ok:false,settled:false,status:'generation-unknown'};const gone=()=>{if(!Number.isSafeInteger(request.runtimePid)||request.runtimePid<=0)return false;try{process.kill(request.runtimePid,0);return false;}catch(error){return error.code==='ESRCH';}};if(!connection)return gone()?{ok:true,settled:true,proof:'runtime-exited'}:{ok:false,settled:false,status:'disconnected'};const current=await rpc('/health');if(current.a2aRuntimeId!==request.runtimeId)return gone()?{ok:true,settled:true,proof:'runtime-exited'}:{ok:false,settled:false,status:'generation-changed'};return rpc('/a2a/end',{method:'POST',body:{chainId:request.chainId,contextIds:request.contextIds,runtimeId:request.runtimeId},timeout:15000});}
  function invalidatePendingReplies({contextId,coreRunId,deliveryId,continueCurrent=true}){
    const execution=activeContexts.get(contextId);
    if(!execution||execution.coreRunId!==coreRunId)return false;
    execution.invalidatePendingReplies(deliveryId,continueCurrent);return true;
  }
  function armImageTtmSteer(contextId,pluginId,deliveryId){activeContexts.get(contextId)?.armImageSteer(pluginId,deliveryId);}
  async function deliverTTM(request){
    await initialized;assertOpen();request.signal?.throwIfAborted();
    if(!['steer','queue'].includes(request.mode)||typeof request.contextId!=='string'||!request.contextId||request.contextId.length>300||typeof request.content!=='string'||!request.content.trim()||Buffer.byteLength(request.content,'utf8')>65536||typeof request.source?.pluginId!=='string'||!request.source.pluginId.trim())throw new Error('Invalid TTM delivery');
    if(!connection)return {accepted:false,reason:'idle',appliedMode:null,queued:false,deliveryId:request.deliveryId};
    const execution=activeContexts.get(request.contextId);if(execution?.memoryAction||execution?.proactive)return {accepted:false,reason:'settling'};if(execution){execution.restricted=true;execution.restrict?.();void execution.nativeTransport?.revoke('NATIVE_AUTH_REVOKED');}
    try{return await rpc('/inputs',{method:'POST',body:{contextId:request.contextId,mode:request.mode,content:request.content,deliveryId:request.deliveryId,source:{pluginId:request.source.pluginId,taskId:request.source.taskId}}});}
    catch(error){if(error.status===404)throw Object.assign(new Error('DSH bridge does not support TTM input; upgrade the bridge plugin'),{code:'TTM_RUNTIME_UNAVAILABLE'});throw error;}
  }
  async function runWorker(){throw Object.assign(new Error('LLM worker 必须使用 Client 请求'),{code:'WORKER_CLIENT_REQUIRED'});}
  async function readOriginalDeveloperPrompt(request){
    const started=await start();if(!started.capabilities?.includes('original-system-prompt-v1'))throw Object.assign(new Error('当前 DSH 桥接插件不支持原版系统提示词，请加载更新'),{code:'DSH_ORIGINAL_PROMPT_UNAVAILABLE'});
    const resolved=registry?await registry.resolve('conversation'):null;
    const route=resolved?registrySelectionRoute(resolved):external?externalConfig:model;
    const payload={cwd:path.resolve(request.workspace||workspace),provider:resolved?route.provider:request.provider||route.provider||'deepseek-official',model:request.model||route.model||'deepseek-chat'};
    if(registry&&!external&&registryRelays.has(payload.provider))payload.provider=registryRelays.get(payload.provider).provider;
    if(started.capabilities?.includes('runtime-native-permissions-v2')&&started.capabilities?.includes('dsh-native-policy-v1')&&request.runtimeNative?.confirmed===true){const state=await nativeExecutionState();if(state.status!=='connected')throw Error('RUNTIME_NATIVE_UNAVAILABLE');payload.nativeTools={protocol:RUNTIME_NATIVE_PROTOCOL,allow:state.tools.filter(t=>t.effectiveEnabled&&t.available).map(t=>t.name),catalogRevision:state.bridgeCatalogRevision};}
    return rpc('/original-system-prompt',{method:'POST',body:payload,timeout:30000});
  }
  async function probe({maintenance=false}={}){await start({maintenance});const {id}=await rpc('/probe',{method:'POST',body:{contextId:`probe-${randomUUID()}`,prompt:'沙之书 runtime probe',tools:['send_message','no_reply']}});for(let i=0;i<200;i++){const state=await rpc(`/runs/${id}`);if(state.status!=='running'){if(state.status==='failed')throw new Error(state.error);return state.probe;}await delay(50);}throw new Error('DSH core probe timed out');}
  async function connectExternal({discoveryFile}){return maintain('connect',async()=>{await initialized;const value=await readConnection(discoveryFile);const probe=await fetch(new URL('/health',value.endpoint),{headers:{authorization:`Bearer ${value.token}`},signal:AbortSignal.any([AbortSignal.timeout(3000),lifecycle.signal])});if(!probe.ok)throw new Error('External DSH bridge did not respond');const status=await probe.json();if(!status.ok)throw new Error('External DSH bridge did not respond');const confirm=await authorizeManagedStop();confirm();await stopOwned();connection=value;external=true;externalConfig.discoveryFile=path.resolve(discoveryFile);await saveExternal();try{requireCurrentBridge(status);}catch(error){lastError=runtimeError(error);lastErrorCode=error.code??null;throw error;}return health();});}
  async function useBundled(){return maintain('bundled',async()=>{await initialized;const confirm=await authorizeManagedStop();confirm();await stopOwned();external=false;connection=undefined;await saveExternal();return start({maintenance:true});});}
  async function installExternalPlugin({dshHome,profileName='web',executable,cliPath,packageManager,packagePath}){
    return mutate(async()=>{
    if(!dshHome||!executable||!cliPath)throw new Error('Choose the external DSH home and CLI installation first');
    if(!packagePath){const metadata=JSON.parse(await readFile(path.join(plugin,'package.json'),'utf8'));const archive=path.join(projectRoot,'release/plugins',`suna-dsh-bridge-${metadata.version}.tgz`);packagePath=await exists(archive)?archive:plugin;}
    if(!/^[a-zA-Z0-9_-]+$/.test(profileName))throw new Error('Invalid profile name');
    if(String(packagePath).endsWith('.zip'))throw new Error('Unzip the plugin package first, or choose its .tgz npm package');
    const args=['--expose-internals',cliPath,'plugin','--profile',profileName,'add',path.resolve(packagePath),'--store-dir',path.join(dataDir,'package-cache/pnpm')];
    const packageEnv={...env(),DSH_HOME:path.resolve(dshHome),...(packageManager?{PATH:path.dirname(packageManager)+path.delimiter+env().PATH}:{})};delete packageEnv.SUNA_MODEL_API_KEY;delete packageEnv.SUNA_DSH_DISCOVERY;delete packageEnv.SUNA_EPHEMERAL_TOKEN;for(const key of Object.keys(packageEnv))if(key.startsWith('SUNA_PROVIDER_'))delete packageEnv[key];
    const output=await command(executable,args,{env:packageEnv,cwd:projectRoot,signal:lifecycle.signal});
    return {ok:true,profileName,discoveryFile:path.join(path.resolve(dshHome),'suna-bridge/connection.json'),message:cleanError(output)};
    });
  }
  async function checkUpdate(){const response=await fetch('https://registry.npmjs.org/@deepseek-ai%2fdsh',{signal:AbortSignal.any([AbortSignal.timeout(20000),lifecycle.signal])});if(!response.ok)throw new Error(`DSH registry HTTP ${response.status}`);const registry=await response.json();const current=(await health()).version;const latest=registry['dist-tags']?.latest;return {current,latest,available:!external&&!!latest&&latest!==current,versions:Object.keys(registry.versions || {}).slice(-20)};}
  async function performUpdate({version,packageManager}={}){await initialized;assertOpen();if(external)throw new Error('Update external DSH from its own installation');if(!version)version=(await checkUpdate()).latest;assertOpen();if(!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/.test(version))throw new Error('Invalid DSH version');
    const updates=path.join(dataDir,'runtimes');await mkdir(updates,{recursive:true});const stage=path.join(updates,`.staging-${randomUUID()}`);await mkdir(stage);
    try{await writeFile(path.join(stage,'package.json'),JSON.stringify({private:true,type:'module',dependencies:{'@deepseek-ai/dsh':version}}));const pm=packageManager || (nodePath || path.join(selected,'bin',process.platform==='win32'?'node.exe':'node'));const args=packageManager?[]:[path.join(selected,'package-managers/npm/bin/npm-cli.js')];const packageEnv={...env(),npm_config_cache:path.join(dataDir,'package-cache/npm')};delete packageEnv.SUNA_MODEL_API_KEY;delete packageEnv.SUNA_EPHEMERAL_TOKEN;for(const key of Object.keys(packageEnv))if(key.startsWith('SUNA_PROVIDER_'))delete packageEnv[key];await command(pm,[...args,'install','--omit=dev','--no-audit','--no-fund'],{cwd:stage,env:packageEnv,signal:lifecycle.signal});assertOpen();await cp(path.join(selected,'bin'),path.join(stage,'bin'),{recursive:true,verbatimSymlinks:true});await cp(path.join(selected,'package-managers'),path.join(stage,'package-managers'),{recursive:true,verbatimSymlinks:true});await writeFile(path.join(stage,'manifest.json'),JSON.stringify({name:'@deepseek-ai/dsh',version,platform:process.platform,arch:process.arch,completeOfficialDistribution:true,updatedAt:new Date().toISOString()}));assertOpen();
      const verificationState=registry?await registry.internalState():null;
      const verificationRegistry=registry?{internalState:async()=>({...verificationState,providers:verificationState.providers.map(({apiKey,...provider})=>provider)}),resolve:(...args)=>registry.resolve(...args)}:undefined;
      const check=updateVerifier=createDshRuntime({registry:verificationRegistry,projectRoot,dataDir:path.join(stage,'verification'),runtimeDir:stage,pluginDir:plugin,logger});try{
        // Exercise the active provider composition before switching the installed
        // runtime. Credentials and user data stay in the original Client home.
        const {apiKey:_,clientConfig:__,clientOpenAI:___,...verificationModel}=model;
        await check.setModelConfig(verificationModel);
        await check.start();await check.probe();const gui=await check.openGui();const response=await fetch(gui,{redirect:'manual',signal:lifecycle.signal});if(response.status!==303||!response.headers.get('set-cookie'))throw new Error('Updated DSH GUI authentication failed verification');const clean=new URL(gui);clean.search='';const page=await fetch(clean,{headers:{cookie:response.headers.get('set-cookie').split(';')[0]},signal:lifecycle.signal});if(!page.ok||!(await page.text()).includes('<html'))throw new Error('Updated DSH GUI failed verification');}finally{await check.close();updateVerifier=undefined;}await rm(path.join(stage,'verification'),{recursive:true,force:true});assertOpen();
      const confirm=await authorizeManagedStop();
      const final=path.join(updates,`${version}-${randomUUID().slice(0,8)}`),previous=selected;
      await rename(stage,final);
      try{confirm();}catch(error){await rm(final,{recursive:true,force:true});throw error;}
      await stopOwned();selected=final;
      try{await start({maintenance:true});await probe({maintenance:true});assertOpen();const temp=selectionFile+'.tmp';await writeFile(temp,JSON.stringify({path:final,version}),{mode:0o600});await rename(temp,selectionFile);return {ok:true,version};}catch(error){await stopOwned();selected=previous;if(!closing)await start({maintenance:true});throw error;}
    }catch(error){await rm(stage,{recursive:true,force:true});throw error;}
  }
  async function update(options){assertOpen();if(pluginManagement.busy())throw Object.assign(new Error('插件管理操作正在处理中'),{code:'DSH_PLUGIN_BUSY'});if(registry&&(modelProviderMutation||pendingRuns))throw providersBusy();if(updateTask)return updateTask;updateTask=maintain('update',()=>performUpdate(options));try{return await updateTask;}finally{updateTask=undefined;}}
  async function configureModelProviders(operation=async()=>undefined){
    assertOpen();if(pluginManagement.busy()||modelProviderMutation||pendingRuns||activeRuns.size||activeContexts.size||starting||updateTask)throw providersBusy();
    return maintain('providers',async()=>{
      modelProviderMutation=true;
      try{
        await initialized;
        const confirm=await authorizeManagedStop();
        confirm();
        const result=await operation();
        if(child){confirm();await stopOwned();try{await start({maintenance:true});}catch(error){lastError=runtimeError(error);throw error;}}
        return result;
      }finally{modelProviderMutation=false;}
    });
  }
  async function getClientModelConfig({provider,model:requestedModel,signal}={}){
    await initialized;if(external)throw Object.assign(new Error('外部 DSH 的 Client Worker 配置无法安全解析'),{code:'WORKER_CLIENT_DSH_CONFIG'});
    return readDshClientModelConfig({runtimeDir:selected,home,profile:'suna',cwd:workspace,env:env(),provider,model:requestedModel,signal});
  }
  async function refreshModelProviders(){return configureModelProviders();}
  return {readOriginalDeveloperPrompt,getRoleSkillCatalog,manageDshPlugins:input=>pluginManagement.request(input),start,stop,close,health,openGui,getNativeTools,setNativeTools,isNativeToolEnabled,nativeToolPermissions,developmentNetworkAvailable,scopedForegroundAvailable,resolveDevelopmentWorkspace,subscribeNativeTools:listener=>{if(typeof listener!=='function')throw new TypeError('Native tools listener must be a function');nativeToolsListeners.add(listener);return()=>nativeToolsListeners.delete(listener);},getClientModelConfig,refreshModelProviders,configureModelProviders,modelCatalog:async(source)=>{await start();return rpc(source==='openai-auth'?'/openai-models':'/model-catalog');},openaiAuth:async(input)=>{await initialized;if(external||(!registry&&model.source!=='openai-auth')){if(input)throw new Error('请先选择并保存 OpenAI 授权');let authorized=false;try{authorized=JSON.parse(await readFile(path.join(dataDir,'client-auth/client-openai.json'),'utf8')).kind==='grant';}catch(e){if(e.code!=='ENOENT')throw e;}return {authorized,status:'stored'};}await start();return rpc('/openai-auth',input?{method:'POST',body:input}:{});},getModelCapabilities,armImageTtmSteer,invalidatePendingReplies,restrictImages:pair=>{imageRelay?.restrict(pair);for(const {relay} of registryRelays.values())relay.restrict(pair);},revokeImages:pair=>{imageRelay?.revoke(pair);for(const {relay} of registryRelays.values())relay.revoke(pair);},run,endA2A,deliverTTM,deliverUserInput,runWorker,probe,setModelConfig,connectExternal,useBundled,installExternalPlugin,checkUpdate,update,getModelConfig:async()=>{await initialized;if(registry)return registryModel();return external?{provider:externalConfig.provider,model:externalConfig.model,hasApiKey:false,externallyManaged:true,clientConfig:publicModel().clientConfig,clientOpenAI:model.clientOpenAI}:publicModel();}};
}
