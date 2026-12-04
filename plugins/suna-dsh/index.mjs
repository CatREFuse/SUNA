import {describeLegacyAutoRestore,preservedLegacyAutoPolicy} from './legacy-auto-maintenance.mjs';
import {confinedProcessCommand,createDevelopmentProcessService,DEVELOPMENT_PROCESS_CAPABILITY,DEVELOPMENT_PROCESS_POLICY_CAPABILITY} from './development-process.mjs';
import {DEVELOPMENT_WORKSPACE_CAPABILITY,developmentWorkspaceCurrent,resolveDevelopmentWorkspace} from './development-workspace.mjs';
import {SCOPED_HOST_TOOLS_CAPABILITY,validScopedHostTools} from './scoped-host-tools.mjs';
import {installA2aFactHistory} from './a2a-fact-history.mjs';
import {MEMORY_ACTION_KIND,MEMORY_ACTION_CAPABILITY,validMemoryAction} from './memory-action.mjs';
import {webFileSchema} from './web-result-files.mjs';
import {TASK_MODEL_STEP_LIMIT,TASK_STEP_LIMIT_CODE,TASK_STEP_LIMIT_MESSAGE,TASK_STEP_LIMIT_CAPABILITY,DELEGATED_NATIVE_CAPABILITY,HOST_READ_CAPABILITY,hostReadNativeTool,delegatedNativeTool,isTaskModelRun} from './task-step-limit.mjs';
import {cleanupDiagnostic} from './ephemeral-control.mjs';
import {listInstalledMcp} from './installed-mcp.mjs';
import {createRoleSkills} from './role-skills.mjs';
import {captureOriginalPrompt,originalPromptRecord} from './original-system-prompt.mjs';
import {createRequire as createAutoReviewRequire} from 'node:module';
import {pathToFileURL as autoReviewFileURL} from 'node:url';
import {realpath as autoReviewRealpath} from 'node:fs/promises';
import {createAutoReviewContext} from './auto-review-context.mjs';
import {inspectShellCommand} from './destructive-shell-command.mjs';
import {installDirectCommandPolicy,snapshotPushGrant} from './native-push-scope.mjs';
import {administratorPermissionLease,runtimePermissionCatalog,readRuntimePermission,runtimePermissionInstructions} from './runtime-permissions.mjs';
import {createA2aState} from './a2a-state.mjs';
import {createA2aSessions} from './a2a-sessions.mjs';
import {userInput,admitUserInput} from './user-input.mjs';
import http from 'node:http';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {createModelProviders,describeDshModel} from './model-providers.mjs';
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, rm, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {installEphemeralAdapter} from './ephemeral-adapter.mjs';
import {installRegistryAdapters} from './registry-providers.mjs';
import {ttmInput,ttmSource,dispatchTtm} from './ttm-input.mjs';
import {createWorkspaceMapping} from './workspaces.mjs';
import {prepareNativeExecutionPreset,createNativeExecutionCapabilities} from './native-preset.mjs';
import {installOfficialDevelopmentEnvironment} from './official-development-environment.mjs';
import {systemMetricsInstructions} from './system-metrics.mjs';
import {installNativeExecution} from './native-execution.mjs';
import {installRuntimeNativeExecution,createRuntimeNativeLifecycle,RUNTIME_NATIVE_PROTOCOL} from './runtime-native-permissions.mjs';
import {createSessionOwnershipGuard} from './session-ownership.mjs';
import {createNativeToolCatalog} from './native-tools.mjs';
import {createRuntimeUsageTelemetry} from './usage-telemetry.mjs';
import {restrictWorkspacePrompt} from './workspace-access-policy.mjs';
import {readModelJson} from './json-transport.mjs';
import {createReadImageHistory} from './read-image-history.mjs';
import {installModelRecovery,failedToolReceipt,isBridgeFailure} from './model-recovery.mjs';
import {validateRunTemperature,installRunTemperature} from './run-temperature.mjs';
import {installDshPluginManagement} from './plugin-management-http.mjs';
import {installDshManagementAgentBarrier} from './plugin-management-agent-barrier.mjs';

import {installLatestWorkMemory} from './latest-work-memory.mjs';
import {GROUP_HISTORY_CAPABILITY,channelGroupGuidance,validGroupHistoryScope,groupHistoryProof,createGroupHistory,installGroupHistory} from './group-history.mjs';
import {createGroupDecisionHistory,installGroupDecisionHistory} from './group-decision-history.mjs';
import {installContextProjectionCoherence} from './context-projection-coherence.mjs';
import {installClientPromptLayers} from './client-prompt-layers.mjs';
import {wrapClientDeveloperPrompt,joinClientPromptLayers} from './client-prompt-xml.mjs';

export const name = 'suna-bridge';
export const inject = ['agents', 'systemPrompt', 'tools', 'sessionPersistence', 'llm', 'workspaceRegistry', 'tokenMeter'];
const API_VERSION = 1;
const PLUGIN_VERSION=JSON.parse(await readFile(new URL('./package.json',import.meta.url),'utf8')).version;
const json = (res, status, value) => { res.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(value)); };
async function body(req) { let n=0;const chunks=[];for await(const chunk of req){n+=chunk.length;if(n>2*1024*1024)throw Object.assign(new Error('Request too large'),{status:413});chunks.push(chunk);}return JSON.parse(Buffer.concat(chunks).toString() || '{}'); }
const errorText = error => {let text=String(error?.message || error).replace(/(Bearer\s+|api[_-]?key[=:]\s*)[^\s,]+/ig,'$1[redacted]');for(const [key,value] of Object.entries(process.env))if(value&&(key==='SUNA_MODEL_API_KEY'||/^SUNA_PROVIDER_.*_(API_KEY|IMAGE_TOKEN)$/.test(key)))text=text.split(value).join('[redacted]');return text;};
function hasChannelGroupDeveloperGuidance(request){
  const layers=request.developerPromptSource==='dsh-original'?request.developerPromptExtras:[request.developerPrompt];
  return Array.isArray(layers)&&layers.some(layer=>typeof layer==='string'&&layer.split('\n').includes(channelGroupGuidance));
}
function runInputText(request){
  const text=request.input||request.messages?.at(-1)?.text||request.messages?.at(-1)?.content;
  return typeof text==='string'?text:'';
}
const string = (value,max=100000) => typeof value==='string' ? value.slice(0,max) : '';
const output = {schema:{type:'object',additionalProperties:true},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]};
export const toolSchemas = {
  send_message:{description:'Send a visible message to the current conversation. Use emojiId from list_emojis to send an actual stored sticker, optionally with content. This is the only way to speak to users.',parameters:{type:'object',properties:{emojiId:{type:'string',minLength:1},content:{type:'string',minLength:1},text:{type:'string',minLength:1},conversationId:{type:'string'},replyToMessageId:{type:'string'},mentionIds:{type:'array',items:{type:'string'}},idempotencyKey:{type:'string'},idempotency_key:{type:'string'},terminate:{type:'boolean',description:'false 表示发送进度后继续处理；true 表示最终回复后结束本轮；省略沿用配置默认值。'}},anyOf:[{required:['content']},{required:['text']},{required:['emojiId']}],additionalProperties:false}},
  list_emojis:{description:'Search available stickers belonging to the current character. Use the returned id as send_message emojiId.',parameters:{type:'object',properties:{query:{type:'string'},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:100}},additionalProperties:false}},
  no_reply:{description:'Finish without a visible reply when participation is unnecessary.',parameters:{type:'object',properties:{reason:{type:'string'}},additionalProperties:false}},
  add_work_memory:{description:'保存一条工作记忆。提供 who、where、what、feel；未知写“未知”，四字段 JSON 总计不超过 100 个 o200k_base tokens。',parameters:{type:'object',properties:{who:{type:'string',minLength:1},where:{type:'string',minLength:1},what:{type:'string',minLength:1},feel:{type:'string',minLength:1},text:{type:'string'},content:{type:'string'},score:{description:'Legacy alias for impression_score.'},impression_score:{description:'Expected integer 1–10, chosen by the character.'}},anyOf:[{required:['who','where','what','feel']},{required:['content']},{required:['text']}],additionalProperties:false}},
  recall_memory:{description:'Find memories belonging to the current character.',parameters:{type:'object',properties:{query:{type:'string'},date:{type:'array',items:{type:'string'},minItems:2,maxItems:2}},additionalProperties:false}},
  add_user_profile:{description:'Update the current speaker aggregate profile or skip this optional decision. The Host binds the observer and speaker; never select another identity.',parameters:{type:'object',additionalProperties:false,properties:{action:{type:'string',enum:['record','skip']},profile:{type:['string','null'],maxLength:262144,description:'完整更新后的聚合画像；缺失/null保留，空文本清空。'},addressNames:{type:['array','null'],maxItems:256,items:{type:'string',maxLength:512},description:'完整有序称呼，首项优先；缺失/null保留，空数组清空。'}},required:['action']}},
  update_emotion:{description:'Update the character emotion state.',parameters:{type:'object',properties:{content:{type:'string'},emotion:{type:'string'},description:{type:'string'},pad:{type:'object',properties:{pleasure:{type:'number',minimum:-1,maximum:1},arousal:{type:'number',minimum:-1,maximum:1},dominance:{type:'number',minimum:-1,maximum:1},p:{type:'number',minimum:-1,maximum:1},a:{type:'number',minimum:-1,maximum:1},d:{type:'number',minimum:-1,maximum:1}},anyOf:[{required:['pleasure','arousal','dominance']},{required:['p','a','d']}],additionalProperties:false}},additionalProperties:false}},
  interact_env:{description:'Submit a first-person action to the environment Worker and receive its actual state update.',parameters:{type:'object',properties:{des:{type:'string',minLength:1}},required:['des'],additionalProperties:false}},
  cron:{description:'Manage persistent scheduled tasks belonging to the current character.',parameters:{type:'object',properties:{mode:{type:'string',enum:['add','fetch','update','delete']},id:{type:'string',minLength:1,description:'Required for update and delete; omit for add and fetch.'},content:{type:'string',minLength:1,description:'Required for add; update preserves omitted fields.'},cron:{type:'string',minLength:1,description:'Cron expression, required for add.'},enable:{type:'boolean'}},required:['mode'],additionalProperties:false}},
  get_selfie:{description:'Get an existing image of the current character. Availability depends on the actual character asset.',parameters:{type:'object',properties:{},additionalProperties:false}},
  screenshot:{description:'Capture all connected displays as separate model input images in this run, only when this character and conversation have screen permission.',parameters:{type:'object',properties:{},additionalProperties:false}},

  suna_webserach:{description:'Search public web information using the configured Client search adapter.',parameters:webFileSchema({type:'object',properties:{query:{type:'string',minLength:1}},required:['query'],additionalProperties:false})},
  websearch:{description:'Search public web information using the configured Client search adapter.',parameters:webFileSchema({type:'object',properties:{query:{type:'string',minLength:1}},required:['query'],additionalProperties:false})},
};

/** A real Cordis plugin. Model execution, tools, prompts and persistence belong to DSH core. */
export async function apply(ctx, config={}) {
  let llmModulePath=config.llmModulePath;if(!llmModulePath&&process.argv[1])try{llmModulePath=createRequire(await realpath(process.argv[1])).resolve('@deepseek-ai/dsh-llm');}catch{}
  const llm=llmModulePath?await import(pathToFileURL(llmModulePath).href):{};
  const {isAgentLoopRequest}=llm;
  const projectionCoherence=installContextProjectionCoherence(ctx.get('tokenMeter'));
  ctx.on('dispose',()=>projectionCoherence.close());
  await installRegistryAdapters(ctx,config.registryProviders);
  const imageAdapters=(await Promise.all((config.ephemeralProviders??(config.ephemeralProvider?[config.ephemeralProvider]:[])).map(value=>installEphemeralAdapter(ctx,value)))).filter(Boolean);
  const imageAdapter={supports:provider=>imageAdapters.some(adapter=>adapter.supports(provider)),start:async(...args)=>{for(const adapter of imageAdapters)await adapter.start(...args);},restrict:async(...args)=>{for(const adapter of imageAdapters)await adapter.restrict(...args);},end:async(...args)=>{const settled=await Promise.allSettled(imageAdapters.map(adapter=>adapter.end(...args)));const failed=settled.find(result=>result.status==='rejected');if(failed)throw failed.reason;}};
  let runtimeVersion;try{const metadata=JSON.parse(await readFile(path.resolve(path.dirname(process.argv[1]),'../package.json'),'utf8'));if(metadata.name?.startsWith('@deepseek-ai/dsh'))runtimeVersion=metadata.version;}catch{}
  const home=path.resolve(process.env.DSH_HOME || path.join(os.homedir(),'.dsh'));
  const root=path.join(home,'suna-bridge');await mkdir(root,{recursive:true,mode:0o700});
  const legacyAutoHomeIdentity=createHash('sha256').update(await autoReviewRealpath(home)).digest('hex');
  if(config.pluginManagement&&process.env.SUNA_DSH_DISCOVERY&&process.platform==='darwin'){
    await installOfficialDevelopmentEnvironment(ctx,{workspace:process.cwd(),temporaryRoot:os.tmpdir()});
  }
  const modelProviders=config.modelProviders?createModelProviders(ctx,config.modelProviders,root):null;
  if(modelProviders){await modelProviders.ready();if(modelProviders.imageAdapter)imageAdapters.push(modelProviders.imageAdapter);}
  ctx.on('dispose',()=>modelProviders?.close());
  const discovery=path.resolve(config.discoveryFile || process.env.SUNA_DSH_DISCOVERY || path.join(root,'connection.json'));
  const token=process.env.SUNA_DSH_BRIDGE_TOKEN || randomBytes(32).toString('hex');
  const runs=new Map(), active=new Map(), pending=new Map(),nativePending=new Map(),executions=new Set();let closing=false;
  const developmentProcesses=createDevelopmentProcessService({pending,body,json});
  const pluginManagement=installDshPluginManagement(ctx,config.pluginManagement,{runtimeVersion,bridgeVersion:PLUGIN_VERSION,isBusy:()=>closing||active.size>0||executions.size>0||ctx.agents.list().some(agent=>agent.status!=='idle')});
  if(config.pluginManagement&&['0.2.1-rc.5','0.2.2-rc.1'].includes(runtimeVersion))installDshManagementAgentBarrier(ctx,pluginManagement);
  const contextFile=path.join(root,'contexts.json');
  let contexts={};try{contexts=JSON.parse(await readFile(contextFile,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
  const workspaceMapping=createWorkspaceMapping(ctx,contexts);
  const nativeCapabilities=createNativeExecutionCapabilities(ctx);
  const nativeToolCatalog=createNativeToolCatalog(ctx,{runtimeVersion,pluginVersion:PLUGIN_VERSION,executionCapabilities:()=>nativeCapabilities.read()});
  ctx.on('dispose',()=>nativeCapabilities.close());
  ctx.on('dispose',()=>nativeToolCatalog.close());
  const autoReviewContext=createAutoReviewContext(ctx);ctx.on('dispose',()=>autoReviewContext.close());const autoReviewResolver=createAutoReviewRequire(autoReviewFileURL(await autoReviewRealpath(process.argv[1])));
  const parseShell=config.shellParserModule?(await import(config.shellParserModule)).parse:null;
  const bindCommandPolicy=parseShell?installDirectCommandPolicy(ctx,{inspect:command=>inspectShellCommand(parseShell,command),isClient:exec=>autoReviewContext.isClient(exec)}):null;
  const permissionCatalog=()=>runtimePermissionCatalog(ctx);
  const loadOriginalSdk=name=>import(autoReviewFileURL(autoReviewResolver.resolve(name)).href);
  const roleSkills = config.roleSkills === true ? await createRoleSkills(home, loadOriginalSdk).catch(() => null) : null;
  if (roleSkills) ctx.on('dispose', () => roleSkills.close());
  const {renderPrompt:renderNativePrompt}=await loadOriginalSdk('@deepseek-ai/dsh-system-prompt');
  const {approveEscalation,validateEscalationArgs}=await loadOriginalSdk('@deepseek-ai/dsh-sandbox');
  const {setSandboxMode}=await loadOriginalSdk('@deepseek-ai/dsh-sandbox-policy');
  const {setApprovalPolicy}=await loadOriginalSdk('@deepseek-ai/dsh-user-approval');
  const localSandboxClass=process.platform==='darwin'?(await loadOriginalSdk('@deepseek-ai/dsh-sandbox-local').catch(()=>null))?.LocalSandboxProvider:undefined;
  const {createScope:originalCaptureScope,bindScopeParent:bindOriginalScopeParent,scopeParentOf:originalScopeParentOf}=await loadOriginalSdk('@deepseek-ai/dsh-scope');
  const originalCapturePlugins=await Promise.all(['@deepseek-ai/dsh-session-projection','@deepseek-ai/dsh-session','@deepseek-ai/dsh-agent','@deepseek-ai/dsh-agent-loop'].map(loadOriginalSdk));
  const ownership=createSessionOwnershipGuard(ctx,{isManagedSession:id=>Object.values(contexts).includes(id)});
  let persistTail=Promise.resolve();
  const persist=()=>{persistTail=persistTail.then(async()=>{const tmp=contextFile+'.tmp';await writeFile(tmp,JSON.stringify(contexts),{mode:0o600});await rename(tmp,contextFile);});return persistTail;};
  const push=(run,type,data={})=>{run.sequence++;run.events.push({sequence:run.sequence,type,...data});if(run.events.length>2000)run.events.shift();run.updatedAt=Date.now();};
  // The public waterfall also covers auxiliary compaction calls. Binding by an
  // executing SUNA run excludes GUI history reads and other Agents entirely.
  const telemetryBySession=new Map();
  ctx.on('llm/stream',(options,next)=>telemetryBySession.get(String(options.sessionId))?.stream(options,next) ?? next());
  const resolveGui=()=>{try{return ctx.get('connection')?.authenticatedUrl(ctx.get('webApp')?.getAdvertisedUrl() || ctx.get('webServer')?.getOrigin());}catch{return null;}};
  const invoke=(run,name,args,signal,timeoutMs=120000,nativeCallId)=>new Promise((resolve,reject)=>{
    const callId=randomUUID();let timer;
    const finish=(error,value)=>{clearTimeout(timer);signal?.removeEventListener('abort',onAbort);pending.delete(callId);error?reject(error):resolve(value&&typeof value==='object'?value:{result:value??null});};
    const onAbort=()=>finish(new Error('Tool call canceled'));
    pending.set(callId,{runId:run.id,name,nativeCallId,finish});
    if(timeoutMs>0)timer=setTimeout(()=>finish(new Error('SUNA client did not settle the tool call')),timeoutMs);
    signal?.addEventListener('abort',onAbort,{once:true});if(signal?.aborted)return onAbort();
    push(run,'tool-call',{callId,name,args,authorityRestricted:run.authorityRestricted===true});
  });
  const authorizeNative=(run,spec,{signal})=>new Promise((resolve,reject)=>{
    const requestId=randomUUID();let timer,settled=false;
    const finish=decision=>{if(settled)return;settled=true;clearTimeout(timer);signal.removeEventListener('abort',onAbort);nativePending.delete(requestId);resolve(decision);};
    const onAbort=()=>finish({allowed:false});
    nativePending.set(requestId,{runId:run.id,finish});
    timer=setTimeout(onAbort,5000);signal.addEventListener('abort',onAbort,{once:true});
    if(signal.aborted||run.nativeRevoked||run.canceled||run.settling||run.authorityRestricted)return onAbort();
    push(run,'native-tool-authorization',{requestId,spec});
  });
  const a2aPersistence=await createA2aState(path.join(root,'a2a-state'));const a2aSessions=createA2aSessions({...a2aPersistence,isOwnedSession:id=>Object.values(contexts).includes(id)});
  function revokeNative(run,reason){
    if(!run.nativeRevoked){
      run.nativeRevocationReason=reason;
      if(run.nativeLifecycle&&reason!=='run-finished')push(run,'native-execution-revoked',{source:'bridge',reason});
    }
    run.nativeLifecycle?.close();run.nativeRevoked=true;run.nativeController?.abort();run.nativeExecution?.revoke();
    try{run.administratorPermission?.revoke();}catch{/* Retried by the awaited cleanup. */}
    for(const call of nativePending.values())if(call.runId===run.id)call.finish({allowed:false});}
  async function execute(run,request,probe=false){
    let handle,reservation,nativePreset,recovery,disposeTemperature,observeNativePermission,projectWatch;
    try{
      if(request.projectIdentity){
        projectWatch=setInterval(()=>{
          if(developmentWorkspaceCurrent(request.projectIdentity))return;
          run.projectAuthorityError=Object.assign(new Error('DSH 确认工程工作目录已失效。'),{code:'TASK_PROJECT_DENIED'});
          clearInterval(projectWatch);
          revokeNative(run,'project-directory-changed');
          run.handle?.agent.cancel({kind:'user'});
        },250);
        projectWatch.unref?.();
      }
      validateRunTemperature(request,config);
      const sessionId=contexts[request.contextId] || `suna-${createHash('sha256').update(request.contextId).digest('hex').slice(0,32)}`;
      run.sessionId=sessionId;
      reservation=ownership.reserve(sessionId);
      run.telemetry=createRuntimeUsageTelemetry({runId:run.id,sessionId,provider:request.provider,model:request.model,reasoningEffort:request.reasoningEffort,onCall:call=>{push(run,'model-call',{call});}});
      telemetryBySession.set(sessionId,run.telemetry);
      const isHookMessage=request.inputSource?.kind==='suna-event-message'&&request.inputSource?.subKind==='hook-message';
      if((request.inputSource?.kind==='suna-ttuf'||(request.inputSource?.kind==='suna-event-message'&&!isHookMessage))||run.memoryAction||request.a2a)run.authorityRestricted=true;
      if(!probe){await imageAdapter?.start(run,request);if(run.authorityRestricted)await imageAdapter?.restrict(run);}
      const nativeRequest=request.nativeTools;
      const hostFilesystemAuthority=request.hostFilesystemAuthority!==undefined;
      if(nativeRequest){
        if(!['SUNA_NATIVE_AUTH_V1',RUNTIME_NATIVE_PROTOCOL].includes(nativeRequest.protocol)||!Array.isArray(nativeRequest.allow)||nativeRequest.allow.length>512||nativeRequest.allow.some(name=>typeof name!=='string'||!/^[A-Za-z_][A-Za-z0-9_.:-]{0,199}$/.test(name)))throw new Error('Invalid native execution request');
        const catalog=await nativeToolCatalog.read();
        if(nativeRequest.catalogRevision!==catalog.catalogRevision)throw new Error('Native tool catalog changed');
        if(nativeRequest.protocol===RUNTIME_NATIVE_PROTOCOL&&nativeRequest.allow.some(name=>!catalog.tools.some(tool=>tool.name===name&&tool.available===true)))throw new Error('Runtime native tools are unavailable');
        nativePreset=await prepareNativeExecutionPreset(ctx,{official:nativeRequest.protocol===RUNTIME_NATIVE_PROTOCOL&&(request.projectIdentity?.sourceKind==='private'&&request.delegatedTask===true||request.workspaceOnly!==true&&(!request.delegatedTask||hostFilesystemAuthority)),allow:[...new Set(nativeRequest.allow)].filter(name=>!(request.tools||[]).includes(name)&&(name!=='list_directory'||hostFilesystemAuthority)),workspaceRoot:request.scopedDevelopmentRoot??request.cwd,scopedDevelopment:request.scopedDevelopment===true,developmentNetwork:request.developmentNetwork===true,scopedHostTools:request.scopedHostTools,scopedSessionRoot:request.scopedDevelopmentRoot?request.cwd:undefined,signal:run.nativeController.signal,onSources:(name,urls)=>{if(request.delegatedTask)push(run,'native-web-sources',{name,urls});},authorize:()=>!run.nativeRevoked&&!run.authorityRestricted&&!run.canceled&&!run.settling&&(!request.projectIdentity||developmentWorkspaceCurrent(request.projectIdentity))});
      }
      if(request.scopedHostTools&&nativePreset?.identifyDevelopmentProcess)run.identifyDevelopmentProcess=nativePreset.identifyDevelopmentProcess;
      const setup=async(agentCtx,agent)=>{
        reservation.mark(agent);
        const selectedSkills = !probe && !run.authorityRestricted && !request.a2a && !(request.tools || []).includes('skill')
          ? await roleSkills?.select(request.roleSkillIds ?? [], run.nativeController.signal)
          : [];
        const clientNames = [...(request.tools || []), ...(selectedSkills?.length ? ['skill'] : [])];
        agentCtx.effect(()=>autoReviewContext.bind(agent,{provider:request.provider||'deepseek-official',model:request.model||'deepseek-chat',clientNames,managedContext:request.inputSource?.kind==='suna-context',signal:run.nativeController.signal,current:()=>!run.nativeRevoked&&!run.canceled&&!run.settling}));
        disposeTemperature=installRunTemperature(agentCtx,request);
        const clientToolDisposers=new Map();
        const replyTools=(request.tools||[]).filter(name=>['send_message','no_reply',...(request.a2a?['end_a2a_session']:[])].includes(name));
        recovery=installModelRecovery(agentCtx,{run,push:(type,value)=>push(run,type,value),canReply:!probe&&!request.a2a&&(request.tools||[]).includes('send_message'),onSupplement:()=>{revokeNative(run,'supplement-only');agentCtx.tools.restrict({allow:[]});for(const [name,dispose] of clientToolDisposers)if(!replyTools.includes(name))dispose();}});
        const memoryProjections=new WeakMap();
        const readImages=createReadImageHistory(agent.session.snapshotEvents(),{retainInspection:request.delegatedTask===true,imageLimits:request.inputLimits?.images});
        const groupHistory=request.groupHistoryScope?createGroupHistory(agent.session,request.groupHistoryScope,{
          stripLegacyChannelGuidance:hasChannelGroupDeveloperGuidance(request),
          onProjection:metrics=>push(run,'group-history-projection',metrics),
        }):null;
        agentCtx.effect(()=>installA2aFactHistory(agent.session));
        if(groupHistory){agentCtx.effect(()=>installGroupHistory(agent.session,groupHistory));agentCtx.effect(()=>installGroupDecisionHistory(agent.session,createGroupDecisionHistory(agent.session,request.groupHistoryScope)));}
        agentCtx.effect(()=>installLatestWorkMemory(agent.session,(metrics,messages)=>memoryProjections.set(messages,metrics),readImages.project));
        agentCtx.effect(()=>projectionCoherence.bind(agent.session,{...(request.delegatedTask?{ownsReadResult:readImages.ownsReadResult}:{}),onSnapshot:(original,snapshot)=>{const metrics=memoryProjections.get(original);if(metrics)memoryProjections.set(snapshot,metrics);}}));
        agentCtx.on('llm/stream',(options,next)=>{
          if(groupHistory&&isAgentLoopRequest?.(options))groupHistory.admit(options.messages,{signal:options.signal});
          const metrics=memoryProjections.get(options.messages);
          if(metrics&&isAgentLoopRequest?.(options))push(run,'work-memory-projection',{...metrics,sessionId:run.sessionId});
          return next();
        },{prepend:true});
        agentCtx.tools.guard(exec=>run.memoryAction&&exec.name!=='add_work_memory'?'记忆行动轮只允许写工作记忆。':run.replyOnly&&!replyTools.includes(exec.name)?'补充回复阶段仅允许发送回复。':undefined);
        // Bind only explicitly selected, mounted runtime tools; DSH owns their permissions.
        const native=await nativePreset?.mount(agentCtx,agent)??{enabledNames:[],unavailable:[]};
        if(native.developmentNetworkUnavailable){
          push(run,'development-network-unavailable',{code:'DEVELOPMENT_NETWORK_UNAVAILABLE'});
          agentCtx.systemPrompt.section({name:'suna:development-network-status',order:agentCtx.systemPrompt.getSectionOrder('TOOL_BASH'),
            text:'本轮开发网络未建立。已挂载的本地命令仍可运行。'});
        }

        run.readNativePolicy=()=>{
          if(run.authorityRestricted||run.nativeRevoked||run.canceled||run.settling)return;
          const {sandbox,approval}=readRuntimePermission(agentCtx,agent);
          const workspaceRoot=agentCtx.get('sandboxPolicy')?.resolve({session:agent.session}).workspaceRoot;
          if(typeof sandbox==='string'&&typeof approval==='string'&&typeof workspaceRoot==='string')
            return {sandbox,approval,workspaceRoot};
        };
        if(native.enabledNames.includes('bash')){
          if(request.projectIdentity||request.hostFilesystemAuthority==='administrator')run.prepareDevelopmentProcess=async(spec,signal,call)=>{
            if(request.projectIdentity&&!developmentWorkspaceCurrent(request.projectIdentity))
              throw Object.assign(new Error('DSH 确认工程工作目录已失效。'),{code:'TASK_PROJECT_DENIED',status:403});
            const policy=agentCtx.get('sandboxPolicy')?.resolve({session:agent.session});
            if(!policy)throw Object.assign(new Error('未连接 DSH 原生工作区策略。'),{code:'RUNTIME_PERMISSION_UNAVAILABLE',status:403});
            if(request.projectIdentity&&!((request.privateAdministrator===true||request.executionPreset==='danger-full-access')&&policy.mode==='danger-full-access')){
              const actual=await realpath(spec.cwd);
              const relative=path.relative(request.projectIdentity.root,actual);
              if(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))
                throw Object.assign(new Error('DSH 确认工作目录与本轮工程不匹配。'),{code:'TASK_PROJECT_DENIED',status:403});
            }
            let mode=policy.mode;
            if(spec.sandbox_permissions!==undefined||spec.justification!==undefined){
              try{
                validateEscalationArgs(spec.sandbox_permissions,spec.justification);
                mode=await approveEscalation({requestedMode:spec.sandbox_permissions,effectiveMode:mode,justification:spec.justification,subject:'process'},
                  {agent,toolName:call.name,callId:call.nativeCallId,signal,approver:agentCtx.get('approval')});
              }catch(error){throw Object.assign(error,{code:error.code??'RUNTIME_PERMISSION_DENIED',status:403});}
            }
            signal.throwIfAborted();
            const argv=[spec.executable,...spec.argv];
            if(mode==='danger-full-access'&&(request.hostFilesystemAuthority==='administrator'||request.projectIdentity?.sourceKind==='private')){
              if(spec.requireOuterSandbox||spec.requireRuntimePolicy&&(request.privateAdministrator!==true&&request.executionPreset!=='danger-full-access'||policy.mode!=='danger-full-access'||readRuntimePermission(agentCtx,agent).approval!=='never'))
                throw Object.assign(new Error('DSH 本轮未证明所需的执行权限。'),{code:'SANDBOX_UNAVAILABLE',status:403});
              return spec.requireRuntimePolicy?{argv,runtimePolicy:{mode:'danger-full-access'}}:{argv};
            }
            if(!['read-only','workspace-write'].includes(mode))
              throw Object.assign(new Error('当前 DSH 权限无法确认本次进程的执行范围。'),{code:'RUNTIME_PERMISSION_UNAVAILABLE',status:403});
            const sandbox=ctx.get('sandbox');
            if(!sandbox?.confine)throw Object.assign(new Error('未连接 DSH 原生沙箱。'),{code:'SANDBOX_UNAVAILABLE',status:403});
            if(!spec.requireOuterSandbox&&!spec.requireRuntimePolicy)return sandbox.confine(argv,{...policy,mode},signal);
            const confined=await sandbox.confine(confinedProcessCommand(argv),{...policy,mode},signal);
            // The built-in macOS runner confines file writes. Other runners do
            // not advertise network guarantees through the present DSH SDK.
            const officialSeatbelt=typeof localSandboxClass==='function'&&sandbox instanceof localSandboxClass&&
              sandbox.runnerCommand===undefined&&['sandbox-exec','/usr/bin/sandbox-exec'].includes(confined.argv[0])&&confined.enforcement==='full'&&
              confined.runnerFailureRules?.some(rule=>rule.fatalSignatures.includes('sandbox-exec: '));
            if(!officialSeatbelt)throw Object.assign(new Error('DSH 当前沙箱无法证明完整外层约束与网络模式。'),{code:'SANDBOX_UNAVAILABLE',status:403});
            return {...confined,argv:['/usr/bin/sandbox-exec',...confined.argv.slice(1)],outerSandbox:{mode,networkAccess:'enabled'}};
          };
          const scope={workspace:request.cwd,signal:run.nativeController.signal};
          if(bindCommandPolicy)agentCtx.effect(()=>bindCommandPolicy(agent,scope));
          observeNativePermission=async()=>{
            const effective=readRuntimePermission(agentCtx,agent);
            push(run,'runtime-permission-applied',effective);
            if(bindCommandPolicy&&!probe&&!run.authorityRestricted&&!run.proactive&&!request.delegatedTask)
              scope.grant=await snapshotPushGrant(request.nativePushInstruction,request.cwd,effective.sandbox,scope.signal);
          };
        }
        // A complete section intentionally suppresses every inherited section.
        // Include reviewed backend guidance here only after Bash really mounts.
        const characterPrompt=[request.prompt || 'You are a character in 沙之书. Use send_message to speak; final assistant text is internal.',...(native.enabledNames.includes('bash')?[runtimePermissionInstructions]:[])].join('\n\n');
        if(request.developerPrompt!==undefined&&typeof request.developerPrompt!=='string')throw new TypeError('Invalid Client developer prompt');
        let developerPrompt=wrapClientDeveloperPrompt([request.developerPrompt??'',...(!native.enabledNames.includes('bash')?[systemMetricsInstructions]:[])].filter(Boolean).join('\n\n'));
        let originalDeveloper;
        if(request.developerPromptSource==='dsh-original'){
          agentCtx.systemPrompt.suppressRuntimeContext();
          agentCtx.on('system-prompt/assemble',async(assembly,context,next)=>{
            const transformed=await next();
            originalDeveloper=originalPromptRecord(transformed,{renderPrompt:renderNativePrompt,runtimeVersion});
            if(request.developerPromptExtras!==undefined&&(!Array.isArray(request.developerPromptExtras)||request.developerPromptExtras.length>16||request.developerPromptExtras.some(v=>typeof v!=='string'||v.length>50000)))throw Error('Invalid Host developer extras');
            const extras=[...(request.developerPromptExtras??[])];
            if(request.delegatedTask&&!hostFilesystemAuthority&&native.enabledNames.includes('bash')&&!originalDeveloper.text.includes(systemMetricsInstructions))extras.push(systemMetricsInstructions);
            developerPrompt=wrapClientDeveloperPrompt([originalDeveloper.text,...extras].join('\n\n'));
            const digest=value=>createHash('sha256').update(value).digest('hex');
            run.originalPromptProof=[digest(developerPrompt),digest(restrictWorkspacePrompt(developerPrompt))].join(',');
            return {...transformed,sections:[{name:'suna:character',interpolate:false,text:joinClientPromptLayers(characterPrompt,developerPrompt)}]};
          });
        }else agentCtx.systemPrompt.section({name:'suna:character',order:0,complete:true,interpolate:false,text:joinClientPromptLayers(characterPrompt,developerPrompt)});
        installClientPromptLayers(agentCtx,agent,{systemPrompt:characterPrompt,developerPrompt,resolveDeveloperPrompt:async()=>{
          if(request.developerPromptSource==='dsh-original'&&!originalDeveloper)throw Error('DSH_ORIGINAL_PROMPT_UNAVAILABLE');
          return run.authorityRestricted?restrictWorkspacePrompt(developerPrompt):developerPrompt;
        }});
        // The global mask does not accept Agent-local tools. Directory listing
        // is mounted only for this authorized Agent and covered by the native lease.
        agentCtx.tools.restrict({allow:native.enabledNames.filter(name=>name!=='list_directory')});
        if (selectedSkills?.length) {
          const current = () => !run.replyOnly && !run.authorityRestricted && !run.nativeRevoked &&
            !run.canceled && !run.settling && !run.nativeController.signal.aborted;
          const dispose = roleSkills.register(agentCtx, agent, selectedSkills, current, run.nativeController.signal);
          clientToolDisposers.set('skill', dispose);
        }
        if(request.delegatedTask&&!hostFilesystemAuthority)agentCtx.tools.guard(exec=>native.enabledNames.includes(exec.name)&&exec.arguments?.sandbox_permissions!==undefined?'本轮原生工具不能请求变更沙箱权限。':undefined);
        if(native.unavailable.length)push(run,'native-tools-unavailable',{tools:native.unavailable});
        run.nativeExecution=(nativeRequest?.protocol===RUNTIME_NATIVE_PROTOCOL?installRuntimeNativeExecution:installNativeExecution)(agentCtx,{run,agent,enabledNames:native.enabledNames,signal:run.nativeController.signal,clientNames,onDenied:reason=>push(run,'native-execution-denied',{source:'bridge',reason}),authorize:(spec,options)=>authorizeNative(run,spec,options)});
        if(run.nativeRevoked)run.nativeExecution.revoke();
        agentCtx.on('tools/pre-execute',(exec,next)=>run.explicitDeliveryPending&&exec.name!=='send_message'
          ?{kind:'deny',reason:'消息投递状态尚未确认。'}:next(),{prepend:true});
        for(const name of request.tools || []){
          const schema=request.toolSchemas?.[name] || toolSchemas[name];
          if(!schema)throw new Error(`Unknown SUNA tool: ${name}`);
          const dispose=agentCtx.tools.register({name,description:request.toolDescriptions?.[name] || schema.description || name,parameters:schema.parameters,output,execute:async(args,exec)=>{
            const batch=run.toolBatch,coverageTicket=recovery.beginTool(exec);
            try{
              if(run.replyOnly&&!replyTools.includes(name))return failedToolReceipt();
              const explicitSelector=Array.isArray(args?.channel)||(
                typeof args?.conversationId==='string'&&args.conversationId.length>0&&args.conversationId.length<=200&&
                args.conversationId.trim()===args.conversationId&&!/[\x00-\x1f\x7f]/.test(args.conversationId));
              if((run.deliveryUncertain&&name==='send_message')||
                (run.explicitDeliveryPending&&(name!=='send_message'||!explicitSelector)))
                return {ok:false,error:{code:'DELIVERY_UNCERTAIN',message:'消息投递状态尚未确认。'},terminate:false};
              const timeoutMs=request.toolTimeouts?.[name]??120000;if(!Number.isSafeInteger(timeoutMs)||timeoutMs<100||timeoutMs>600000)throw new Error('Invalid client tool timeout');if(name==='add_work_memory')groupHistory?.trim({callId:exec.callId,signal:exec.signal});const value=await invoke(run,name,args,exec.signal,request.completionTools?.includes(name)?0:timeoutMs,exec.callId);
              const failed=value?.ok===false||value?.success===false||['failed','cancelled','canceled','error'].includes(value?.status)||value?.error!=null;
              const configured=request.toolTerminations?.[name] ?? (name==='no_reply'||request.terminalTools?.includes(name));
              const terminate=!failed&&(typeof value?.terminate==='boolean'?value.terminate:configured===true);
              if(name==='send_message'&&terminate&&typeof value?.task_id==='string')run.finalSendTaskId=value.task_id;
              recovery.receipt(request.a2a&&name==='end_a2a_session'?'no_reply':name,value,terminate,{ticket:coverageTicket});
              batch?.results.set(exec.callId,terminate);
              push(run,'tool-receipt',{name,callId:exec.callId,terminate});
              // DSH itself ORs concludesTurn across a step. Aggregate first so
              // a sibling false/error receipt still gets its next model step.
              // This never cancels other tools or closes the durable Session.
              if(batch?.ids.length&&batch.ids.every(id=>batch.results.get(id)===true))exec.concludeTurn();
              return value;
            }catch(error){batch?.results.set(exec.callId,false);if(exec.signal?.aborted||run.canceled)throw error;if(name==='send_message')run.deliveryUncertain=true;const value=failedToolReceipt(error);push(run,'tool-receipt',{name,callId:exec.callId,terminate:false,failed:true});return value;}
          }});clientToolDisposers.set(name,dispose);
        }
        agentCtx.on('agent/assistant-stream',({frame})=>{run.telemetry.frame(frame);if(frame.type==='chunk')push(run,'stream',{chunk:frame.chunk});});
        agentCtx.on('tools/result',(exec,result)=>{if(result.isError)run.toolBatch?.results.set(exec.callId,false);push(run,'tool-result',{name:exec.name,callId:exec.callId,isError:result.isError,concludesTurn:result.concludesTurn===true});});
        const taskRun=isTaskModelRun(request);
        let taskSteps=0;
        agentCtx.on('agent/pre-step',async(payload,next)=>{if(run.replyOnly){if(run.replyGenerationStarted)throw new Error('NO_VISIBLE_OUTPUT');run.replyGenerationStarted=true;}if(run.deliveryUncertain)throw Object.assign(new Error('DELIVERY_UNCERTAIN'),{code:'DELIVERY_UNCERTAIN'});
          if(taskRun){
            if(++taskSteps>TASK_MODEL_STEP_LIMIT){run.taskStepLimitReached=true;throw new Error(TASK_STEP_LIMIT_MESSAGE);}
          }else if(payload.step>Math.min(100,Math.max(1,request.maxSteps || 24)))throw new Error('DSH turn exceeded its step limit');
          return next();
        });
        agentCtx.on('session/event',(_session,event)=>{
          readImages.observe(event);
          run.telemetry.session(event);
          if(event.type==='user/message'){
            const message=event.data?.message||event.data,item=run.deliveries?.get(message.id);
            if(request.a2a||request.inputSource?.kind==='suna-context'){const source=message.source??{},content=(message.content??[]).filter(block=>block.type==='text').map(block=>block.text).join('');push(run,'context-provenance',{contextId:request.contextId,sessionId:run.sessionId,contentSha256:createHash('sha256').update(content).digest('hex'),source:{kind:source.kind,...(source.form?{form:source.form}:{}),...(source.rpcId?{rpcId:source.rpcId}:{}),...(source.senderSessionId?{senderSessionId:source.senderSessionId}:{})},hasPrincipal:Object.hasOwn(source,'principal')});}
            if(message.id===run.inputMessageId&&!run.inputAdmitted){
              run.inputAdmitted=true;
              push(run,'input-admitted',{contextId:request.contextId,sessionId:run.sessionId,messageId:message.id,...(request.a2a?{a2aSource:{kind:message.source?.kind,form:message.source?.form,senderSessionId:message.source?.senderSessionId,hasPrincipal:Object.hasOwn(message.source??{},'principal'),hasRpcId:Object.hasOwn(message.source??{},'rpcId')}}:{}),inputDigest:createHash('sha256').update(runInputText(request)).digest('hex')});
            }
            if(item){item.admitted=true;if(item.trustedHuman)push(run,'user-input-admitted',{deliveryId:item.deliveryId,contextId:request.contextId});else push(run,'ttm-admitted',{deliveryId:item.deliveryId,mode:item.mode,source:item.message.source,authorityRestricted:true});}
          }
          if(event.type==='assistant/message'){
            const message=event.data?.message || event.data;
            const calls=(message?.content || []).filter(block=>block.type==='tool-call');
            run.toolBatch={ids:calls.map(call=>call.id),results:new Map()};
            const text=(message?.content || []).filter(b=>b.type==='text').map(b=>b.text).join('');
            if(text)run.text+=text;
          }
          if(event.type==='turn/end')run.turnEnd=event.data?.reason;
        });
      };
      const agentOptions={provider:request.provider || 'deepseek-official',model:request.model || 'deepseek-chat',...(request.reasoningEffort?{reasoningEffort:request.reasoningEffort}:{}),maxTokens:request.maxTokens || 4096};
      reservation.authorizeSetup(setup);
      try{
        handle=contexts[request.contextId]
          ? await ctx.agents.resume({resumeSessionId:sessionId,agentOptions,setup})
          : await ctx.agents.create({sessionId,agentOptions,meta:{cwd:request.cwd || process.cwd()},setup});
      }catch(error){throw describeLegacyAutoRestore(error);}
      const preservedPolicy=preservedLegacyAutoPolicy(handle.agent.session,request.contextId,readRuntimePermission(handle.agent.ctx,handle.agent));
      if(preservedPolicy)push(run,'legacy-auto-policy-preserved',preservedPolicy);
      if(!probe&&!preservedPolicy)run.administratorPermission=await administratorPermissionLease(handle.agent.ctx,handle.agent,{root,setSandboxMode,setApprovalPolicy,
        authorized:()=>(request.privateAdministrator===true||request.executionPreset==='danger-full-access')&&!run.nativeRevoked&&!run.authorityRestricted&&!run.canceled&&run.nativeLifecycle?.alive()===true});
      await observeNativePermission?.();
      contexts[request.contextId]=sessionId;await persist();reservation.confirmPersisted();run.handle=handle;
      if(request.workspaceTitle)await workspaceMapping.attach({cwd:request.cwd,title:request.workspaceTitle},sessionId);
      if(run.canceled){handle.agent.cancel({kind:'user'});run.status='canceled';return;}
      if(probe){
        const assembly=await handle.agent.ctx.systemPrompt.assemble({agent:handle.agent,scope:handle.agent});
        run.probe={agentCreated:true,persistence:true,promptSections:assembly.sections?.map(s=>s.name),tools:assembly.tools?.map(t=>t.name)};
      }else{
        const text=runInputText(request);
        if(!text)throw new Error('Message input is empty');
        run.inputMessageId=randomUUID();
        run.telemetry.activate();
        const instruction=request.runtimeReviewInstruction;
        if(instruction&&!request.a2a&&(!run.authorityRestricted||request.splitInstructionId===instruction.id)){
          if(typeof instruction.id!=='string'||instruction.id.length>200||typeof instruction.text!=='string'||instruction.text.length>200000)throw new Error('Invalid runtime review instruction');
          // If authority changed during preparation, retain the original input
          // as ordinary context without creating an RPC authorization source.
          const source=run.authorityRestricted
            ? {kind:'suna-context',form:'notice',summary:'Restricted user input'}
            : {kind:'user',rpcId:'suna:'+instruction.id};
          handle.agent.inject({id:randomUUID(),role:'user',content:[{type:'text',text:instruction.text}],source});
        }
        const inputSource=request.a2a?{kind:'agent-message',form:'relay',senderSessionId:request.a2a.senderSessionId}:(run.memoryAction||run.proactive)?ttmSource({pluginId:request.inputSource.kind,deliveryId:request.inputSource.deliveryId}):['suna-ttuf','suna-event-message'].includes(request.inputSource?.kind)?ttmSource(request.inputSource):request.inputSource?.kind==='suna-context'?{kind:'suna-context',form:'notice',summary:'Client conversation context'}:{kind:'user'};
        if(request.a2aProof&&!request.a2a)inputSource.sunaA2aFacts=request.a2aProof;
        if(typeof request.workMemoryProof==='string'&&!request.a2a)inputSource.sunaMemorySpan=request.workMemoryProof;
        if(request.groupHistoryScope){const proof=groupHistoryProof(text,request.groupHistoryScope,{guidanceInDeveloper:hasChannelGroupDeveloperGuidance(request)});if(proof)inputSource.sunaGroupHistory=proof;}
        handle.agent.followup({id:run.inputMessageId,role:'user',content:[{type:'text',text}],source:inputSource});
        run.acceptingInput=true;
        for(const item of run.pendingInputs||[])dispatchTtm(run,item);run.pendingInputs=[];
        await handle.agent.whenIdle();
        run.acceptingInput=false;
        if(run.projectAuthorityError)throw run.projectAuthorityError;
        if(run.taskStepLimitReached)throw Object.assign(new Error(TASK_STEP_LIMIT_MESSAGE),{code:TASK_STEP_LIMIT_CODE});
        const failure=recovery.failure({errored:run.turnEnd?.kind==='error'});
        if(failure)throw Object.assign(new Error(failure.code),failure);
        if(run.turnEnd?.kind==='error')throw new Error('DSH_MODEL_FAILED');
      }
      run.status=run.canceled?'canceled':'completed';
    }catch(error){run.status=run.canceled?'canceled':'failed';run.error=errorText(error);if(error.recovery||isBridgeFailure(error.code)||error.code==='TASK_PROJECT_DENIED'){run.errorCode=error.code;run.recovery=error.recovery;}push(run,'error',{message:run.error,code:run.errorCode,recovery:run.recovery});}
    finally{
      clearInterval(projectWatch);
      disposeTemperature?.();
      run.acceptingInput=false;run.settling=true;revokeNative(run,'run-finished');
      for(const item of run.deliveries?.values()||[])if(item.receipt?.accepted&&!item.admitted)push(run,item.trustedHuman?'user-input-unconsumed':'ttm-unconsumed',{deliveryId:item.deliveryId,mode:item.mode,source:item.message.source,contextId:request.contextId});
      try{await run.administratorPermission?.finish();}
      catch{run.error||='DSH administrator permission restoration failed';run.errorCode||='RUNTIME_PERMISSION_UNAVAILABLE';run.status='failed';}
      try{if(handle)await handle.dispose();}catch(error){run.error ||= errorText(error);run.status='failed';if(request.a2a)run.a2aCleanupFailed=true;}
      reservation?.release();
      try{await nativePreset?.close();}catch{run.error||='Native execution preset cleanup failed';run.status='failed';}
      try{await imageAdapter?.end(run);}catch(error){
        const diagnostic=cleanupDiagnostic(error);
        push(run,'cleanup-failed',diagnostic);
        if(run.status==='completed'&&!run.error)run.errorCode='EPHEMERAL_CLEANUP_FAILED';
        run.error ||= 'Ephemeral run cleanup failed';run.status='failed';
      }
      run.telemetry?.finish(run.status);
      if(telemetryBySession.get(run.sessionId)===run.telemetry)telemetryBySession.delete(run.sessionId);
      const calls=run.telemetry?.calls() ?? [];
      if(calls.length){run.usage={};for(const [key,field] of Object.entries({inputTokens:'input',outputTokens:'output',cacheReadTokens:'cacheRead',cacheWriteTokens:'cacheWrite',totalTokens:'total'}))run.usage[key]=calls.every(call=>call.usage[field]!==null)?calls.reduce((sum,call)=>sum+call.usage[field],0):null;}
      delete run.handle;active.delete(request.contextId);run.settled=true;a2aSessions.settled(run);push(run,'done',{status:run.status,text:run.text,sessionId:run.sessionId,error:run.error,code:run.errorCode,recovery:run.recovery,probe:run.probe});
    }
  }
  function cancel(run){run.canceled=true;revokeNative(run,'run-canceled');run.handle?.agent.cancel({kind:'user'});for(const call of pending.values())if(call.runId===run.id)call.finish(new Error('Run canceled'));}
  const server=http.createServer(async(req,res)=>{
    try{
      if(closing)return json(res,503,{error:'DSH bridge is closing'});
      const supplied=Buffer.from((req.headers.authorization || '').replace(/^Bearer /,''));const expected=Buffer.from(token);
      if(supplied.length!==expected.length || !timingSafeEqual(supplied,expected))return json(res,401,{error:'Unauthorized'});
      if(req.headers.origin){const origin=new URL(req.headers.origin);if(!['127.0.0.1','localhost','[::1]'].includes(origin.hostname))return json(res,403,{error:'Origin rejected'});}
      const url=new URL(req.url,'http://127.0.0.1');
      if(await pluginManagement.handle(req,res,url))return;
      if(req.method==='GET'&&url.pathname==='/role-skills'){
        const catalog=await roleSkills?.list() ?? {status:'unavailable',items:[]};
        const connectors=listInstalledMcp(ctx.get('loader'));
        return json(res,200,connectors.length?{status:'ready',items:[...catalog.items,...connectors]}:catalog);
      }
      if(req.method==='GET'&&url.pathname==='/health')return json(res,200,{ok:true,apiVersion:API_VERSION,pluginVersion:PLUGIN_VERSION,runtimeVersion,pid:process.pid,legacyAutoHomeIdentity,a2aRuntimeId:a2aSessions.runtimeId,capabilities:[...(roleSkills?['role-skills-v1']:[]),'agents','tools','prompt','persistence','delegated-task-v1',DELEGATED_NATIVE_CAPABILITY,'harness-web-files-v1',TASK_STEP_LIMIT_CAPABILITY,'cancel','gui','ttm','event-message-v1','hook-message-v1','hook-owner-v1','proactive-queue-v1',MEMORY_ACTION_CAPABILITY,'tool-authority-claim','native-tools-auth-v1',...(bindCommandPolicy?['native-push-scope-v1']:[]),...(permissionCatalog().status==='connected'?['dsh-native-policy-v1','runtime-native-permissions-v2','legacy-auto-conservative-recovery-v1']:[]),'model-recovery-v1','client-tool-timeouts-v1','client-tool-completion-v1',...(process.platform==='darwin'?['host-filesystem-authority-v1',HOST_READ_CAPABILITY,'development-network-v1',DEVELOPMENT_WORKSPACE_CAPABILITY,DEVELOPMENT_PROCESS_CAPABILITY,DEVELOPMENT_PROCESS_POLICY_CAPABILITY,SCOPED_HOST_TOOLS_CAPABILITY,'scoped-development-v1']:[]),'client-prompt-layers-v1','original-system-prompt-v1','temperature-v1','direct-user-steer-v1','direct-input-context-split-v1','latest-work-memory-v1',GROUP_HISTORY_CAPABILITY,'a2a-sessions-v2','a2a-intrinsic-tools-v1','current-step-images-v1',...pluginManagement.health().capabilities],...Object.fromEntries(Object.entries(pluginManagement.health()).filter(([key])=>key!=='capabilities')),activeRuns:active.size});
      if(req.method==='POST'&&url.pathname==='/development-workspace'){
        const input=await body(req);
        if(!['foreground','revalidate'].includes(input.mode))return json(res,400,{error:'Invalid project authority request'});
        // Only the HTTP authenticated Client is allowed to supply the stored
        // requester facts. Physical workspace choice and validation happen here.
        const grant=await resolveDevelopmentWorkspace({...input,policy:{sandbox:'workspace-write'}});
        return json(res,200,{grant:grant??null});
      }
      if(req.method==='POST'&&url.pathname==='/workspaces')return json(res,200,await workspaceMapping.sync((await body(req)).workspaces));
      if(req.method==='GET'&&url.pathname==='/native-tools')return json(res,200,await nativeToolCatalog.read());
      if(req.method==='GET'&&url.pathname==='/permission-presets')return json(res,200,permissionCatalog());
      if(req.method==='GET'&&url.pathname==='/gui')return json(res,200,{url:resolveGui()});
      if(req.method==='GET'&&url.pathname==='/model-catalog'){const providers=[];for(const p of ctx.llm.listProviders().filter(p=>!['suna-openai','suna-model'].includes(p.id)&&!p.id.startsWith('suna-ephemeral-')&&!p.id.startsWith('suna-api-'))){try{const models=await ctx.llm.listModels(p.id);providers.push({id:p.id,name:p.name,models:await Promise.all(models.map(m=>describeDshModel(ctx,p.id,m)))});}catch{providers.push({id:p.id,name:p.name,models:[],unavailable:true});}}return json(res,200,{providers});}
      if(req.method==='GET'&&url.pathname==='/openai-models'){if(!modelProviders)return json(res,409,{error:'请先配置 OpenAI 授权'});return json(res,200,await modelProviders.liveModels());}
      if(url.pathname==='/openai-auth'){if(!modelProviders)return json(res,409,{error:'当前 DSH 不支持沙之书 OpenAI 授权'});if(req.method==='GET')return json(res,200,await modelProviders.status());if(req.method==='POST'){const input=await body(req);return json(res,200,await (input.action==='start'?modelProviders.start():modelProviders.respond(input)));}}
      if(req.method==='GET'&&url.pathname==='/model-info'){
        const provider=string(url.searchParams.get('provider'),300),model=string(url.searchParams.get('model'),300);
        if(!provider||!model)return json(res,400,{error:'Exact provider and model are required'});
        const info=await ctx.llm.resolveModelInfo(provider,model);
        const known=Array.isArray(info.inputModalities),inputModalities=known?[...info.inputModalities]:[];
        return json(res,200,{provider:info.provider,model:info.id,inputModalities,known,imageInput:known&&inputModalities.includes('image'),...(info.context?.contextWindow?{contextWindow:info.context.contextWindow}:{}),...(info.defaultMaxTokens?{maxTokens:info.defaultMaxTokens}:{})});
      }
      if(req.method==='POST'&&url.pathname==='/a2a/end')return json(res,200,await a2aSessions.end(await body(req)));
      if(req.method==='POST'&&url.pathname==='/user-inputs'){const item=userInput(await body(req));if(runs.get(active.get(item.contextId))?.memoryAction||runs.get(active.get(item.contextId))?.proactive)return json(res,409,{error:'Proactive turn does not accept extra input'});if(runs.get(active.get(item.contextId))?.a2a)return json(res,403,{error:'A2A contexts do not accept human input'});if(item.contextId.startsWith('async-delegate:'))return json(res,403,{error:'Delegated task contexts do not accept human input'});return json(res,202,await admitUserInput(runs.get(active.get(item.contextId)),item,push));}
      if(req.method==='POST'&&url.pathname==='/inputs'){
        const value=await body(req),item=ttmInput(value);if(typeof value.contextId!=='string'||!value.contextId.trim()||value.contextId.length>300)return json(res,400,{error:'Invalid TTM contextId'});const contextId=value.contextId,run=runs.get(active.get(contextId));
        if(!run)return json(res,200,{accepted:false,reason:'idle',appliedMode:null,queued:false,deliveryId:item.deliveryId});
        if(run.proactive||run.memoryAction)return json(res,200,{accepted:false,reason:'settling',appliedMode:null,queued:false,deliveryId:item.deliveryId});
        if(run.a2a)return json(res,403,{error:'A2A contexts do not accept TTM'});
        if(contextId.startsWith('async-delegate:'))return json(res,403,{error:'Delegated task contexts do not accept TTM'});
        if(run.canceled||run.settling||run.status!=='running'||run.acceptingInput===false)return json(res,200,{accepted:false,reason:'settling',appliedMode:null,queued:false,deliveryId:item.deliveryId});
        run.deliveries ||= new Map();const duplicate=run.deliveries.get(item.message.id);
        if(duplicate){if(JSON.stringify(duplicate.message)!==JSON.stringify(item.message)||duplicate.mode!==item.mode)return json(res,409,{error:'TTM delivery ID already has different content'});return json(res,200,{...await duplicate.ready,duplicate:true});}
        if(run.deliveries.size>=200)return json(res,429,{error:'Too many TTM inputs in this run'});
        // Reserve before awaiting: concurrent retries must never inject twice.
        run.deliveries.set(item.message.id,item);run.authorityRestricted=true;revokeNative(run,'authority-restricted');
        item.ready=(async()=>{
          // Clear pixels/capture before admitting system input; do not cancel the agent.
          await imageAdapter?.restrict(run);
          if(run.canceled||run.settling||run.status!=='running'||run.acceptingInput===false)return item.receipt={accepted:false,reason:'settling',appliedMode:null,queued:false,deliveryId:item.deliveryId};
          item.receipt={accepted:true,runId:run.id,deliveryId:item.deliveryId,appliedMode:item.mode,queued:item.mode==='queue',authorityRestricted:true};
          if(run.acceptingInput)dispatchTtm(run,item);else(run.pendingInputs ||= []).push(item);
          push(run,'ttm-accepted',{...item.receipt,source:item.message.source});
          return item.receipt;
        })();
        return json(res,202,await item.ready);
      }
      if(req.method==='POST'&&url.pathname==='/original-system-prompt'){
        const request=await body(req);if(closing)return json(res,503,{error:'DSH bridge is closing'});
        if(typeof request.cwd!=='string'||!path.isAbsolute(request.cwd)||typeof request.provider!=='string'||typeof request.model!=='string')return json(res,400,{error:'Invalid original prompt scope'});
        let preset;
        try{
          const allow=request.nativeTools?.allow??[];
          if(allow.length){const catalog=await nativeToolCatalog.read();if(request.nativeTools.protocol!==RUNTIME_NATIVE_PROTOCOL||request.nativeTools.catalogRevision!==catalog.catalogRevision||allow.some(name=>!catalog.tools.some(t=>t.name===name&&t.available)))return json(res,409,{error:'Native tool catalog changed'});}
          if(allow.length)preset=await prepareNativeExecutionPreset(ctx,{official:true,allow:allow.filter(name=>name!=='list_directory'),workspaceRoot:request.cwd,authorize:()=>true});
          let captureCtx=ctx;for(const name of ['agentLoop','agents','sessions','sessionPersistence','sessionProjections'])captureCtx=captureCtx.isolate(name);
          const captureKey={},captureScope=originalCaptureScope(captureCtx,captureKey);captureCtx=captureScope.ctx;
          const captureFibers=[];let result;try{for(const plugin of originalCapturePlugins)captureFibers.push(await captureCtx.plugin(plugin.default));
          result=await captureOriginalPrompt({ctx:captureCtx,persistenceObserver:ctx.get('sessionPersistence'),request,renderPrompt:renderNativePrompt,runtimeVersion,setup:async(agentCtx,agent)=>{const mounted=await preset?.mount(agentCtx,agent)??{enabledNames:[]};if(originalScopeParentOf(agent)===undefined)bindOriginalScopeParent(agent,captureKey);agentCtx.tools.restrict({allow:mounted.enabledNames});}});
          }finally{for(const fiber of captureFibers.reverse())await fiber.dispose();await captureScope.dispose();}
          return json(res,200,result);
        }finally{await preset?.close();}
      }
      if(req.method==='POST'&&['/runs','/probe'].includes(url.pathname)){
        if(pluginManagement.busy())return json(res,409,{error:'插件管理操作正在处理中',code:'DSH_PLUGIN_BUSY'});
        const request=url.pathname==='/runs'?await readModelJson(req):await body(req);if(request.inputSource?.kind==='suna-context'){if(Object.keys(request.inputSource).some(key=>key!=='kind'))throw new Error('Invalid Client context source');request.inputSource={kind:'suna-context'};}else if(request.inputSource?.kind==='suna-proactive'){
          const source=request.inputSource;
          if(!/^(?:em|ttm)_[a-f0-9]{64}$/.test(source.deliveryId)||Object.keys(source).some(k=>!['kind','deliveryId'].includes(k))||
            request.runtimePermission||request.nativeTools||request.roleSkillIds?.length||request.runtimeReviewInstruction||request.a2a||
            !Array.isArray(request.tools)||request.tools.some(name=>!['send_message','no_reply','update_activity','recall_memory','list_emojis','suna_webserach'].includes(name)))
            return json(res,400,{error:'Invalid proactive turn'});
        }else if(request.inputSource?.kind===MEMORY_ACTION_KIND){
          if(!validMemoryAction(request,request.tools))return json(res,400,{error:'Invalid memory action'});
        }else if(request.inputSource)request.inputSource=ttmSource(request.inputSource);if(closing)return json(res,503,{error:'DSH bridge is closing'});if(!string(request.contextId,300))return json(res,400,{error:'contextId is required'});
        if(request.groupHistoryScope&&(!validGroupHistoryScope(request.groupHistoryScope)||request.a2a||request.delegatedTask))return json(res,400,{error:'Invalid group history scope'});
        try{await a2aSessions.prepare(request);}catch{return json(res,400,{error:'Invalid A2A scope'});}
        if(pluginManagement.busy())return json(res,409,{error:'插件管理操作正在处理中',code:'DSH_PLUGIN_BUSY'});
        if(request.tools?.some(name=>['webfetch','suna_webfetch','web_search','web_fetch'].includes(name)))return json(res,400,{error:'Web tools belong to the Harness'});
        const invalidDelegatedNative=request.nativeTools&&(request.nativeTools.protocol!==RUNTIME_NATIVE_PROTOCOL||
          !Array.isArray(request.nativeTools.allow)||request.nativeTools.allow.some(name=>!delegatedNativeTool(name)&&!(request.hostFilesystemAuthority&&hostReadNativeTool(name))));
        if(request.hostFilesystemAuthority!==undefined&&(!['administrator','administrator-read'].includes(request.hostFilesystemAuthority)||url.pathname!=='/runs'||
          process.platform!=='darwin'||request.a2a||(request.inputSource?.kind!=='suna-context'&&!(request.inputSource?.kind==='suna-event-message'&&request.inputSource?.subKind==='hook-message'))||
          request.nativeTools?.protocol!==RUNTIME_NATIVE_PROTOCOL||!Array.isArray(request.nativeTools.allow)||!request.nativeTools.allow.length||
          request.delegatedTask===true&&request.hostFilesystemAuthority==='administrator-read'&&request.nativeTools.allow.some(name=>!hostReadNativeTool(name))))
          return json(res,400,{error:'Invalid host filesystem authority'});
        if(request.executionPreset!==undefined&&(request.executionPreset!=='danger-full-access'||request.inputSource?.kind!=='suna-context'||
          request.a2a||request.delegatedTask||request.workspaceOnly||request.nativeTools?.protocol!==RUNTIME_NATIVE_PROTOCOL||!request.nativeTools?.allow?.length))
          return json(res,400,{code:'RUNTIME_PERMISSION_UNAVAILABLE',error:'Invalid configured execution preset'});
        if(request.privateAdministrator!==undefined&&(request.privateAdministrator!==true||request.inputSource?.kind!=='suna-context'||
          request.a2a||request.workspaceOnly||request.nativeTools?.protocol!==RUNTIME_NATIVE_PROTOCOL||!request.nativeTools?.allow?.length||
          request.hostFilesystemAuthority!=='administrator'&&!(request.delegatedTask===true&&request.projectIdentity?.sourceKind==='private')))
          return json(res,400,{code:'RUNTIME_PERMISSION_UNAVAILABLE',error:'Invalid private administrator runtime source'});
        if(request.workspaceOnly!==undefined&&(request.workspaceOnly!==true||request.hostFilesystemAuthority!==undefined||request.nativePushInstruction!==undefined||
          request.nativeTools?.protocol!==RUNTIME_NATIVE_PROTOCOL||url.pathname!=='/runs'))
          return json(res,400,{error:'Invalid workspace-only execution request'});
        if(request.scopedDevelopment!==undefined&&(request.scopedDevelopment!==true||process.platform!=='darwin'||url.pathname!=='/runs'||
          request.workspaceOnly!==true&&request.delegatedTask!==true||request.hostFilesystemAuthority!==undefined||request.inputSource?.kind!=='suna-context'||
          request.nativeTools?.protocol!==RUNTIME_NATIVE_PROTOCOL||!request.nativeTools.allow?.includes('bash')))
          return json(res,400,{error:'Invalid scoped development request'});
        if(request.scopedDevelopmentRoot!==undefined&&(request.scopedDevelopment!==true||request.delegatedTask===true||
          request.workspaceOnly!==true||typeof request.scopedDevelopmentRoot!=='string'||!path.isAbsolute(request.scopedDevelopmentRoot)))
          return json(res,400,{error:'Invalid scoped development root'});
        if(request.developmentProcessTools!==undefined&&(!Array.isArray(request.developmentProcessTools)||
          request.developmentProcessTools.some(name=>typeof name!=='string'||!request.tools?.includes(name))))
          return json(res,400,{error:'Invalid runtime process capability'});
        if(request.projectIdentity!==undefined&&(!developmentWorkspaceCurrent(request.projectIdentity)||
          request.projectIdentity.root!==await realpath(request.scopedDevelopmentRoot??request.cwd).catch(()=>null)))
          return json(res,403,{code:'TASK_PROJECT_DENIED',error:'DSH 确认工程工作目录已失效。'});
        if(request.scopedHostTools!==undefined&&(!validScopedHostTools(request.scopedHostTools)||
          request.developmentNetwork!==true||request.scopedDevelopment!==true||url.pathname!=='/runs'))
          return json(res,400,{error:'Invalid scoped host tools'});
        if(request.developmentNetwork!==undefined&&(request.developmentNetwork!==true||request.scopedDevelopment!==true))
          return json(res,400,{error:'Invalid development network request'});
        if(request.completionTools!==undefined&&(!request.delegatedTask||!Array.isArray(request.completionTools)||
          request.completionTools.some(name=>typeof name!=='string'||!request.tools?.includes(name)||Object.hasOwn(request.toolTimeouts??{},name))))
          return json(res,400,{error:'Invalid client tool completion policy'});
        if(request.delegatedTask===true&&(request.nativePushInstruction!==undefined||!request.contextId.startsWith('async-delegate:')||
          (request.maxSteps!==undefined&&request.maxSteps!==TASK_MODEL_STEP_LIMIT)||request.a2a||invalidDelegatedNative||
          (request.runtimeReviewInstruction||request.nativeTools?.allow?.some(name=>name!=='web_fetch'))&&request.inputSource?.kind!=='suna-context'||
          request.roleSkillIds?.length||!request.tools?.includes('submit_task_result')||
          request.tools.some(name=>/^(?:send_message|start_task|cancel_task|end_task|update_task|get_task_receipt|no_reply|subagent.*)$/.test(name))))
          return json(res,400,{error:'Invalid isolated delegated task'});
        if(active.has(request.contextId))return json(res,409,{error:'This character conversation already has an active run'});
        if(runs.size>500)for(const [id,r] of runs){if(!['running','queued'].includes(r.status))runs.delete(id);if(runs.size<300)break;}
        const run={developmentProcessTools:new Set(request.developmentProcessTools??[]),memoryAction:request.inputSource?.kind===MEMORY_ACTION_KIND,proactive:request.inputSource?.kind==='suna-proactive',nativeController:new AbortController(),id:randomUUID(),contextId:request.contextId,status:'running',sequence:0,events:[],text:'',updatedAt:Date.now()};runs.set(run.id,run);active.set(request.contextId,run.id);if(request.nativeTools?.protocol===RUNTIME_NATIVE_PROTOCOL&&Array.isArray(request.nativeTools.allow)&&request.nativeTools.allow.length)run.nativeLifecycle=createRuntimeNativeLifecycle({onExpired:()=>revokeNative(run,'heartbeat-expired')});
        a2aSessions.bind(run,request,cancel);push(run,'started',{contextId:request.contextId});const task=execute(run,request,url.pathname==='/probe');run.execution=task;executions.add(task);void task.finally(()=>executions.delete(task));return json(res,202,{id:run.id});
      }
      const launchMatch=/^\/runs\/([\w-]+)\/development-processes(?:\/([\w-]+)\/(stdin|cancel|identify))?$/u.exec(url.pathname);
      if(req.method==='POST'&&launchMatch){
        const run=runs.get(launchMatch[1]);
        if(!run)return json(res,404,{error:'Run not found'});
        return launchMatch[2]?await developmentProcesses.control({run,id:launchMatch[2],action:launchMatch[3],req,res}):
          await developmentProcesses.launch({run,req,res});
      }
      const match=url.pathname.match(/^\/runs\/([\w-]+)(?:\/(cancel|tools|tools\/claim|native-authorizations|development-process|development-workspace))?$/);
      if(match){
        const run=runs.get(match[1]);if(!run)return json(res,404,{error:'Run not found'});
        if(req.method==='GET'&&!match[2])return json(res,200,{id:run.id,status:run.status,settled:run.settled===true,sequence:run.sequence,events:run.events.filter(e=>e.sequence>Number(url.searchParams.get('after') || 0)),text:run.text,error:run.error,errorCode:run.errorCode,...(run.errorCode==='EPHEMERAL_CLEANUP_FAILED'?{finalSendTaskId:run.finalSendTaskId}:{}),recovery:run.recovery,sessionId:run.sessionId,probe:run.probe,usage:run.usage,modelCalls:run.telemetry?.calls() ?? []});
        if(req.method==='POST'&&match[2]==='development-workspace'){
          const {callId,request}=await body(req),call=pending.get(callId);
          if(!call?.claimed||call.runId!==run.id||!['start_task','update_task'].includes(call.name)||request?.mode!=='delegated'||
            run.authorityRestricted||run.nativeRevoked||run.canceled||run.settling||run.status!=='running')
            return json(res,403,{code:'TASK_PROJECT_DENIED',error:'DSH 无法确认该工程请求的活跃调用。'});
          const policy=run.readNativePolicy?.();
          if(!policy)return json(res,403,{code:'RUNTIME_PERMISSION_UNAVAILABLE',error:'当前 DSH 未提供原生 Bash 执行权限。'});
          const grant=await resolveDevelopmentWorkspace({...request,policy});
          return json(res,200,{grant});
        }
        if(req.method==='POST'&&match[2]==='development-process'){
          if(!run.identifyDevelopmentProcess||run.authorityRestricted||run.nativeRevoked||run.canceled||run.settling||run.status!=='running')return json(res,200,{owned:false});
          const {pid}=await body(req);
          const owned=Number.isSafeInteger(pid)&&pid>1&&Boolean(await run.identifyDevelopmentProcess(pid));
          return json(res,200,{owned});
        }
        if(req.method==='POST'&&match[2]==='native-authorizations'){const payload=await body(req);if(payload.action==='revoke'){revokeNative(run,'client-request');return json(res,200,{ok:true});}if(payload.action==='heartbeat')return json(res,200,run.nativeLifecycle?.heartbeat()??{ok:false,active:false});const call=nativePending.get(payload.requestId);if(!call||call.runId!==run.id)return json(res,409,{error:'Native authorization is unavailable or already settled'});call.finish(payload.decision);return json(res,200,{ok:true});}
        if(req.method==='POST'&&match[2]==='cancel'){cancel(run);return json(res,200,{ok:true});}
        if(req.method==='POST'&&match[2]==='tools/claim'){const payload=await body(req),call=pending.get(payload.callId);if(!call||call.runId!==run.id||call.claimed)return json(res,409,{error:'Tool call is unavailable or already claimed'});call.claimed=true;return json(res,200,{authorityRestricted:run.authorityRestricted===true,runtimeNativePolicy:run.readNativePolicy?.()});}
        if(req.method==='POST'&&match[2]==='tools'){const payload=await readModelJson(req);const call=pending.get(payload.callId);if(!call || call.runId!==run.id)return json(res,409,{error:'Tool call has already settled'});call.finish(payload.error?new Error(string(payload.error)):null,payload.value);return json(res,200,{ok:true});}
      }
      json(res,404,{error:'Route not found'});
    }catch(error){if(!res.headersSent)json(res,error.status || 400,{error:errorText(error),...(['TASK_PROJECT_DENIED','TASK_PROJECT_AMBIGUOUS','RUNTIME_PERMISSION_UNAVAILABLE','SANDBOX_UNAVAILABLE','SANDBOX_UNSUPPORTED_POLICY','TASK_ARGUMENTS_INVALID','RUNTIME_PERMISSION_DENIED','ENOENT','EACCES'].includes(error.code)?{code:error.code}:{})});else res.end();}
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(config.port || 0,'127.0.0.1',resolve);});
  const endpoint=`http://127.0.0.1:${server.address().port}`;
  await mkdir(path.dirname(discovery),{recursive:true,mode:0o700});await writeFile(discovery,JSON.stringify({apiVersion:API_VERSION,endpoint,token,pid:process.pid,createdAt:new Date().toISOString()}),{mode:0o600});
  ctx.on('dispose',async()=>{closing=true;await pluginManagement.close();a2aSessions.close();for(const run of runs.values())cancel(run);await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});await Promise.allSettled([...executions]);await ownership.close();await a2aSessions.flush().catch(()=>{});await persistTail.catch(()=>{});try{const current=JSON.parse(await readFile(discovery,'utf8'));if(current.pid===process.pid)await rm(discovery,{force:true});}catch{}});
}
