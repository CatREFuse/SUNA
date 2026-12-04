import {TASK_STEP_LIMIT_CODE} from './task-step-limit.mjs';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';

const modelSetupErrors = new Set(['NO_ADAPTER','UNKNOWN_PROVIDER','UNKNOWN_MODEL','MODEL_NOT_FOUND','UNSUPPORTED_OPTION','UNSUPPORTED_CONTENT']);
const bridgeFailures = new Set([...modelSetupErrors, TASK_STEP_LIMIT_CODE,'DELIVERY_UNCERTAIN','RUNTIME_UNAVAILABLE','INPUT_CONTEXT_TOO_LARGE','MODEL_TEMPERATURE_INVALID','MODEL_TEMPERATURE_UNSUPPORTED','MODEL_TEMPERATURE_ROUTE_CHANGED','LEGACY_AUTO_RESTORE_REQUIRED','LEGACY_AUTO_RECOVERY_CONFLICT']);
export const isBridgeFailure = code => bridgeFailures.has(code);

const causes=new Set(['AUTH_REQUIRED','INSUFFICIENT_BALANCE','RATE_LIMIT','SERVER','TIMEOUT','TRANSPORT','EMPTY_RESPONSE','INVALID_REQUEST','MODEL_ERROR']);
export function modelFailureCode(failure={}){
  if(failure.status===401||failure.status===403||['AUTH','INVALID_CREDENTIAL','AUTHENTICATION','UNAUTHORIZED','AUTH_REQUIRED','PERMISSION_DENIED'].includes(failure.code))return 'AUTH_REQUIRED';
  // PiAi's public failure DTO omits HTTP status. Recognize only its known
  // transport status prefix; never retain or emit the underlying error text.
  if(failure.status===402||['QUOTA','ACCOUNT_QUOTA','INSUFFICIENT_BALANCE','INSUFFICIENT_QUOTA','QUOTA_EXCEEDED','BALANCE'].includes(failure.code)||typeof failure.message==='string'&&/^(?:402(?:\s|:|$)|OpenAI API error \(402\):|Model provider rejected the request \(upstream HTTP 402\b)/.test(failure.message))return 'INSUFFICIENT_BALANCE';
  if(failure.status===429)return 'RATE_LIMIT';
  if(failure.status>=500)return 'SERVER';
  return causes.has(failure.code)?failure.code:'MODEL_ERROR';
}
export function safeRecovery(value){
  if(!value||!Number.isInteger(value.retryCount)||value.retryCount<0||value.retryCount>2||value.maxRetries!==2||!causes.has(value.causeCode))return undefined;
  return {retryCount:value.retryCount,maxRetries:2,causeCode:value.causeCode};
}

/** Scoped public SDK hooks. No user followup replay and no DSH source patch.
 * Owning ordinary failures without next() suppresses provider default retry.
 * Structural context/image recovery remains the official plugin's concern.
 */
export function installModelRecovery(ctx,{run,push,canReply=true,onSupplement=()=>{},sleep=(ms,signal)=>wait(ms,undefined,{signal})}){
  const retries=new Map(),stepEpochs=new Map(),generationEpochs=new Map(),toolDispatches=new Map(),rootDispatches=new Map(),tickets=new WeakMap(),admittedInputs=new Set();
  let replyEpoch=0,currentStep;
  const stepKey=data=>Number.isSafeInteger(data?.turn)&&Number.isSafeInteger(data?.step)?`${data.turn}:${data.step}`:null;
  let replySent=false,legitimateSilence=false,supplemented=false,terminal;
  ctx.on('agent/request-error',async(payload,next)=>{
    const {failure={},signal,turn,step}=payload;
    if(signal.aborted||run.canceled||run.deliveryUncertain||run.explicitDeliveryPending)return;
    if(['CONTEXT_WINDOW_EXCEEDED','IMAGE_OFFLOAD_REQUIRED'].includes(failure.code))return next();
    const key=`${turn}:${step}`,retryCount=retries.get(key)||0,causeCode=modelFailureCode(failure);
    if(modelSetupErrors.has(failure.code)){terminal={code:failure.code};return;}
    terminal={code:['AUTH_REQUIRED','INSUFFICIENT_BALANCE'].includes(causeCode)?causeCode:'MODEL_RETRY_EXHAUSTED',recovery:{retryCount,maxRetries:2,causeCode}};
    if(['AUTH_REQUIRED','INSUFFICIENT_BALANCE'].includes(causeCode)||retryCount>=2)return;
    const retry=retryCount+1,delayMs=retry===1?1000:3000;
    push('model-retry',{retry,maxRetries:2,delayMs,causeCode,turn,step});
    try{await sleep(delayMs,signal);}catch(error){if(signal.aborted||run.canceled)return;throw error;}
    if(signal.aborted||run.canceled)return;
    retries.set(key,retry);terminal.recovery.retryCount=retry;
    return {kind:'retry'};
  },{prepend:true});
  ctx.on('agent/assistant-stream',({frame})=>{
    if(frame.type==='start'){
      const key=stepKey(frame);
      if(key&&!generationEpochs.has(key))generationEpochs.set(key,stepEpochs.get(key)??replyEpoch);
    }
  });
  ctx.on('session/event',(_session,event)=>{
    const data=event.data??{},message=data.message??data;
    if(event.type==='step/start'){
      currentStep=stepKey(data);if(currentStep&&!stepEpochs.has(currentStep))stepEpochs.set(currentStep,replyEpoch);
    }
    if(event.type==='user/message'){
      // Only the authenticated endpoint's delivery, consumed by this actual loop,
      // opens a new reply obligation. Sources, TTM, review injections and replay do not.
      const item=run.deliveries?.get(message.id);
      if(canReply&&item?.trustedHuman===true&&!admittedInputs.has(message.id)){
        admittedInputs.add(message.id);replyEpoch++;replySent=false;legitimateSilence=false;terminal=undefined;
        if(currentStep)stepEpochs.set(currentStep,replyEpoch);
      }
    }
    if(event.type==='assistant/message')terminal=undefined;
    if(event.type==='tool/call'&&typeof data.callId==='string'&&typeof data.name==='string'){
      const epoch=generationEpochs.get(stepKey(data));
      toolDispatches.set(JSON.stringify([data.callId,data.name]),epoch);
      rootDispatches.set(data.callId,epoch);
    }
  });
  ctx.on('agent/turn-stopping',({agent,signal})=>{
    if(signal.aborted||run.canceled||run.deliveryUncertain||run.explicitDeliveryPending||!canReply||replySent||legitimateSilence)return;
    if(supplemented){terminal={code:'NO_VISIBLE_OUTPUT',recovery:{retryCount:0,maxRetries:2,causeCode:'EMPTY_RESPONSE'}};return;}
    supplemented=true;
    run.replyOnly=true;onSupplement();
    push('reply-generation',{attempt:1,maxAttempts:1});
    agent.steer({id:randomUUID(),role:'user',content:[{type:'text',text:'最新已接纳的主用户消息尚未获得回复。请结合这些补充及已有工具回执，使用 send_message 回复最终结果或失败原因，并显式传 terminate:true；若确实不应回复，可使用 no_reply。不要重复执行已经完成的操作。'}],source:{kind:'user'}});
  });
  return {
    beginTool({callId,name,rootCallId=callId,parent}={}){
      // Public tool/call is appended before dispatch. Capture before invoke's
      // first await; provider IDs may repeat in another model step.
      const epoch=rootCallId!==callId&&parent?rootDispatches.get(rootCallId):toolDispatches.get(JSON.stringify([callId,name]));
      if(epoch===undefined)return;
      const ticket=Object.freeze({});tickets.set(ticket,{epoch,name});return ticket;
    },
    receipt(name,value,terminate,coverage){
      const failed=value?.ok===false||value?.success===false||['failed','cancelled','canceled','error'].includes(value?.status)||value?.error!=null;
      if(name==='send_message'){
        if(typeof value?.explicitDeliveryPending==='boolean')run.explicitDeliveryPending=value.explicitDeliveryPending;
        else if(value?.error?.code==='DELIVERY_UNCERTAIN'||value?.error_code==='DELIVERY_UNCERTAIN'||
          value?.status==='unknown'||value?.status==='pending')run.deliveryUncertain=true;
      }
      // The callback never looks up a provider ID again. An old in-flight send
      // keeps its old ticket even when a new step reuses that same ID.
      const bound=coverage===undefined?{epoch:replyEpoch,name}:tickets.get(coverage?.ticket);
      if(coverage?.ticket)tickets.delete(coverage.ticket);
      if(!bound||bound.name!==name||bound.epoch!==replyEpoch)return;
      // Only an explicit progress receipt keeps the reply outstanding. Older
      // Clients omit terminate even when their tool policy continues the turn.
      if(!failed&&name==='send_message'&&value?.terminate!==false)replySent=true;
      if(!failed&&(name==='no_reply'||['start_task','suna_generate_image','suna_selfie'].includes(name)&&value?.status==='accepted'&&typeof value.taskId==='string'&&terminate))legitimateSilence=true;
    },
    failure({errored=false}={}){
      if(run.canceled)return undefined;
      if(run.deliveryUncertain||run.explicitDeliveryPending)return {code:'DELIVERY_UNCERTAIN'};
      if(errored&&terminal)return terminal;
      if(errored&&!supplemented)return undefined;
      return canReply&&!replySent&&!legitimateSilence?{code:'NO_VISIBLE_OUTPUT',recovery:{retryCount:0,maxRetries:2,causeCode:'EMPTY_RESPONSE'}}:undefined;
    },
  };
}

// Only allowlisted tool failure identifiers are public. Never forward
// exception text, including the suffix carried by serialized RPC errors.
const publicToolFailures=new Map(Object.entries({
  INVALID_MESSAGE_XML:'消息格式无效。请修正 XML 正文，使用 &lt; 与 &gt; 转义尖括号，并闭合 <dialog> 标签后再提交。',
  TASK_PROJECT_APPROVAL_REQUIRED:'当前任务缺少可用的目录授权。',
  RUNTIME_PERMISSION_UNAVAILABLE:'当前 DSH 原生权限无法执行此操作。请按实际权限使用 DSH 原生工具。',
  TASK_PROJECT_DENIED:'当前发言人或角色无权使用此项目目录，或目录已不可用。',
  TASK_PROJECT_AMBIGUOUS:'存在同名开发项目，请使用项目标识或绝对路径。',
  PROJECT_GIT_METADATA_INVALID:'当前项目的 Git 元数据未通过归属校验。',
  CODEX_WORKSPACE_DENIED:'当前项目目录不满足任务授权。',
  CODEX_SANDBOX_UNAVAILABLE:'本机无法为编码任务建立受控沙箱。',
  ROLE_TOOL_INPUT_INVALID:'请按插件管理操作提供参数，插件与工作区归属由当前角色确定。',
  ROLE_TOOL_ARCHIVE_INVALID:'请使用当前角色工作区内未变化的普通 .zip 文件相对路径。',
  ROLE_TOOL_PERMISSION_DENIED:'当前角色的工具插件操作已经失效。',
  ROLE_TOOL_DIRECTORY_INVALID:'当前角色的工具插件目录不可用。',
  ROLE_TOOL_SANDBOX_UNAVAILABLE:'本机无法启动隔离的角色工具插件进程。',
  PLUGIN_MANIFEST_INVALID:'工具插件清单无效。',
  PLUGIN_CAPABILITIES_INVALID:'工具插件声明了不支持的能力。',
  PLUGIN_TOOLS_INVALID:'工具描述或输入结构无效。',
  PLUGIN_FILE_INTEGRITY:'工具包的文件摘要或路径校验失败。',
  PLUGIN_CONFIG_INVALID:'工具插件配置不符合已安装清单。',
  PLUGIN_CONFIG_REQUIRED:'请先提供此工具插件要求的配置。',
  PLUGIN_CAPABILITY_DENIED:'此工具插件的运行能力不可用。',
  PLUGIN_CALL_CANCELLED:'此工具插件调用已经取消，请查看插件状态。',
  PLUGIN_TOOL_NAME_CONFLICT:'工具包的函数名与已安装工具冲突。',
  PLUGIN_NOT_FOUND:'当前角色尚未安装该工具插件。',
  TOOLCHAIN_INVALID:'本机工具配置未通过安全校验。请检查已安装的工具组件。',
  CODEX_AUTH_REQUIRED:'请在沙之书模型服务中授权 OpenAI。',
  CODEX_PROVIDER_UNSUPPORTED:'当前会话模型不支持受控 Codex Responses 请求。',
  CODEX_PROVIDER_UNAVAILABLE:'受控 Codex 模型服务不可用。',
  CODEX_EXECUTION_FAILED:'Codex 编码任务执行失败。',
  CODEX_OUTPUT_INVALID:'Codex 未提供有效的最终结果。',
  CODEX_CLEANUP_UNCERTAIN:'Codex 进程清理尚未确认，请勿自动重试。',
  CODEX_TASK_BUSY:'此任务版本已经有一个编码轮次在执行。',
  DEVELOPMENT_BACKEND_UNAVAILABLE:'本机找不到指定的开发工具。',
  AGY_AUTH_REQUIRED:'没有可用的 Antigravity 登录或已配置的 Gemini 模型服务。请在模型服务里配置 Google Generative AI。',
  AGY_MODEL_SELECTION_REQUIRED:'请为本次 agy 任务指定已配置的 Gemini 模型。若名称重复，请同时指定供应商。',
  DEVELOPMENT_COMMAND_FAILED:'指定开发工具的项目命令失败，请检查命令退出码。',
  DEVELOPMENT_BACKEND_LOCAL_SERVICE_REQUIRED:'指定开发工具所需的本机服务未能在当前隔离环境中启动。',
  DEVELOPMENT_BACKEND_PROVIDER_REQUIRED:'指定开发工具需要兼容的已配置模型服务。',
  DEVELOPMENT_SANDBOX_UNAVAILABLE:'指定开发工具的隔离运行环境未能启动。',
  DEVELOPMENT_TOOLCHAIN_UNAVAILABLE:'指定开发工具缺少可用的 Node 或工具链。',
  DEVELOPMENT_PROTOCOL_FAILED:'指定开发工具未返回可确认的执行回执。',
  DEVELOPMENT_SSH_NOT_CONFIGURED:'尚未登记开发 SSH 目标，请由本机操作者选择该 SSH 别名。',
  DEVELOPMENT_SSH_TARGET_UNKNOWN:'此 SSH 别名尚未登记，请由本机操作者选择该别名。',
  DEVELOPMENT_SSH_CONFIG_INVALID:'本机 SSH 配置或身份文件未通过归属、位置或权限校验。',
  DEVELOPMENT_SSH_COMMAND_DENIED:'此命令不在该 SSH 目标的允许命令内。',
  DEVELOPMENT_SSH_HOST_ALIAS_UNAVAILABLE:'本机未能解析已选择的 SSH 别名或读取其配置。',
  DEVELOPMENT_SSH_HOST_ALIAS_UNSUPPORTED:'此 SSH 别名使用了当前无法转接的本机选项。',
  DEVELOPMENT_SSH_HOST_ALIAS_UNPINNED:'此 SSH 别名没有可复用的已核验主机公钥。',
  CHANNEL_SOURCE_UNAVAILABLE:'原消息附件不可用或引用已变化，请重新列出原消息的附件并使用最新 ref。',
  CHANNEL_SOURCE_NOT_FOUND:'当前会话找不到这条可读取的历史消息。',
  CHANNEL_SOURCE_INCOMPLETE:'下载的文件长度与平台记录不一致。',
  CHANNEL_SOURCE_DENIED:'当前账号或会话的附件访问已失效。',
  CHANNEL_SOURCE_BUSY:'附件读取正在进行，请待已有读取结束后再试。',
  CHANNEL_SOURCE_HTTP:'原文件服务返回了 HTTP 错误。',
  CHANNEL_SOURCE_INVALID:'附件读取参数无效，请使用同一消息列出的 ref 或游标。',
  TASK_OUTPUT_FILE_UNAVAILABLE:'当前会话不支持普通文件交付。',
  TASK_IMAGE_FETCH_FAILED:'未能从公开地址取得图片，已下载到任务工作区的原图可使用 suna_task_attach_file 登记。',
  TASK_OUTPUT_INVALID:'请使用本次任务工作区根目录内未变化的普通文件名，避免子目录、隐藏文件和链接。',
  TASK_RESULT_INVALID:'请核对本次任务的附件 ref、实际观察到的公开出处和要求的图片或文件数量。失败时仅提交 failure。',

  TASK_NOT_FOUND:'当前发言人没有这个后台任务。',
  TASK_VERSION_CONFLICT:'任务要求已更新，请使用当前版本。',
  TASK_FINISHED:'后台任务已结束。',
  TASK_SOURCE_INVALID:'本轮没有可绑定的真实用户消息。',
  TASK_REFERENCE_INVALID:'参考图不可用，请使用本轮可读取的图片引用。',
  TASK_IMAGE_UNAVAILABLE:'图片编辑需要可读取的参考图和已启用的图片工具。',
  TASK_SEARCH_UNAVAILABLE:'后台找图需要已启用的网页搜索服务。',
  TASK_DENIED:'后台任务的会话或工具权限已失效。',
  TASK_QUEUE_FULL:'当前用户的后台任务数量已达上限。',
  TASK_IMAGE_CANDIDATE_INVALID:'请选择搜索结果中尚未尝试的候选。',
  'permission.denied':'当前角色或会话无权使用此工具。',
  'tool.disabled':'此工具已停用或当前不可用。',
  SELFIE_UNAVAILABLE:'当前角色没有可用的本地形象或形象截图服务；请先配置并加载该角色形象，再使用形象截图。',
  SELFIE_RENDER_REQUIRED:'当前角色形象需要渲染截图服务；请先确认本地形象已成功加载。',
  SELFIE_SOURCE_MISMATCH:'当前角色形象已发生变化，本次截图未采用；请确认当前形象后重新截图。',
  SELFIE_REFERENCES_MISSING:'当前角色没有可用的自拍参考图，请先添加参考图。',
  SELFIE_REFERENCES_CHANGED:'自拍参考图已变更，请重新发起自拍。',
  SELFIE_REWRITE_FAILED:'自拍提示词处理失败，请稍后重试。',
  SELFIE_REWRITE_UNAVAILABLE:'自拍提示词处理服务当前不可用。',
  SELFIE_SELECTION_INVALID:'自拍参考图选择无效，请重新选择。',
  IMAGE_CLI_CONFIGURATION_UNSAFE:'本机生图权限配置未通过安全检查，无法生成图片。',
  IMAGE_CLI_OUTPUT_MISSING:'本机生图未返回原生图片结果，本次未生成图片。',
  IMAGE_OUTPUT_MISSING:'生图服务未返回图片结果。',
  IMAGE_BUSY:'生图服务正忙，请稍后重试。',
  IMAGE_CANCELLED:'本次图片生成已取消。',
  IMAGE_TIMEOUT:'图片生成超时，结果尚未确认；请先检查任务状态，不要自动重复生成。',
  IMAGE_CLI_AUTH_REQUIRED:'本机 Codex 尚未登录，请先完成登录。',
  IMAGE_CLI_UNAVAILABLE:'本机 Codex 生图服务当前不可用。',
  IMAGE_CLI_IMAGE_UNAVAILABLE:'当前本机 Codex 会话不支持原生生图。',
  IMAGE_CLI_GENERATION_FAILED:'本机原生图片生成失败，请稍后重试。',
  IMAGE_CLI_PARAMETER_UNSUPPORTED:'本机生图服务拒绝了图片模型的请求参数，请检查 Codex 与模型兼容性，不要自动改模型或重试。',
  IMAGE_CLI_USAGE_LIMIT:'本机 Codex 生图额度已达到限制，请检查额度并等待恢复，不要自动重试。',
  IMAGE_CLI_REFERENCE_MISMATCH:'生图参考图校验失败，本次结果未采用。',
  IMAGE_CLI_CLEANUP_UNCERTAIN:'生图进程清理尚未确认，请稍后检查服务状态。',
  TTM_IMAGE_ATTEMPT_SUPERSEDED:'当前回复基于已被替换的输入，请根据新收到的消息继续。',
  IMAGE_UNSUPPORTED:'当前模型或运行环境不支持会话图片，请选择支持图片输入的模型。',
  MESSAGE_IMAGE_UNAVAILABLE:'归档图片无法读取，请重新发送参考图。',
  MEDIA_NOT_FOUND:'归档中没有这张图片，请重新发送参考图。',
  MESSAGE_IMAGE_REFERENCE_INVALID:'该图片引用不可用。请使用消息中的归档图片链接，可用 query_channel 查询旧消息；若原图未归档，请用户重新发送。',
  IMAGE_REFERENCE_INVALID:'生图参考图格式或尺寸无效。',
  IMAGE_REFERENCE_LIMIT:'生图参考图数量超过限制。',
  IMAGE_REFERENCE_UNAVAILABLE:'生图参考图当前不可用。',
  IMAGE_PROVIDER_UNAVAILABLE:'生图服务当前不可用。',
  WORK_MEMORY_ENTRY_TOO_LONG:'工作记忆超过 100 个 o200k_base tokens；请精简 who、where、what、feel 后重试。',
  WORK_MEMORY_ENTRY_INVALID:'请提供非空 who、where、what、feel；未知地点或感受写“未知”。',
  IMAGE_PROVIDER_AUTH_REJECTED:'生图服务身份验证失败。',
  IMAGE_PROVIDER_CHANGED:'生图服务配置已变更，请重新发起生成。',
  IMAGE_RESULT_UNCERTAIN:'图片生成结果尚未确认，请先检查结果，避免重复生成。',
}));
export function failedToolReceipt(error){
  let code='TOOL_EXECUTION_FAILED';
  try{
    const suppliedCode=error?.code;
    if(typeof suppliedCode==='string'&&publicToolFailures.has(suppliedCode))code=suppliedCode;
    else {
      const message=error?.message;
      if(typeof message!=='string')return {ok:false,error:{code,message:'工具执行失败。'},terminate:false};
      // RPC may serialize Error('CODE: details'). Accept only an exact code at
      // offset zero, terminated by ':' or the actual end of the string.
      const prefix=message.split(':',1)[0];
      if(publicToolFailures.has(prefix))code=prefix;
    }
  }catch{/* Untrusted exception accessors must not replace the safe receipt. */}
  return {ok:false,error:{code,message:publicToolFailures.get(code)??'工具执行失败。'},terminate:false};
}
