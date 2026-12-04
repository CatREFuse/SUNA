import {redactText} from './conversation-observability.mjs';
// These rows belong to the Client timeline only. All fields come from the
// durable task, run and outbox records. Never append them to chat history.
const scopeKey=(conversationId,characterId,runId)=>JSON.stringify([conversationId,characterId,runId]);
const safeCode=value=>typeof value==='string'&&/^[A-Za-z0-9_.:-]{1,100}$/.test(value)?value:undefined;

const waitReasons=new Set(['等待原渠道账号连接','等待 Client 网页搜索配置','等待生图插件恢复','等待生图插件空闲','等待后台任务回调重试','原渠道引用暂未确认']);

export function workDisplayText(value,limit){
  if(typeof value!=='string')return '';
  const publicText=value.replace(/<(think|thinking|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,'');
  const text=redactText(publicText).replace(/[\x00-\x1f\x7f]/g,' ').replace(/\s+/gu,' ').trim();
  return Array.from(text).slice(0,limit).join('');
}

function sameTarget(conv,binding){
  if(!conv||!binding)return false;
  if(conv.channel==='desktop')return true;
  if(['targetId','externalTargetId','platform'].some(key=>(conv.channelTarget?.[key]??null)!==(binding[key]??null)))return false;
  return conv.channelTarget?.accountId===binding.accountId||
    conv.kind==='group'&&conv.channelAccountIds?.includes(binding.accountId);
}

function asyncPhase(task,execution,callback){
  if(task.status==='cancelled'||task.status==='suppressed')return task.status;
  if(callback==='unknown')return 'delivery_unknown';
  if(execution==='failed')return 'execution_failed';
  if(callback==='failed'||task.status==='failed')return task.result?'callback_failed':'execution_failed';
  if(callback==='delivered')return 'delivered';
  if(task.status==='delivered'||task.status==='delivery-unknown')return 'delivery_unknown';
  if(task.waitReason)return 'waiting';
  if(task.status==='ready')return 'awaiting_callback';
  return task.status==='running'?'running':'accepted';
}

function ordinaryReceipt(progress,sends,run,messageStatus){
  const finals=sends.filter(row=>!row.systemError&&row.completionKind!=='progress');
  const notice=sends.find(row=>row.systemError);
  function delivery(row){
    const states=(row.published_message_ids??[]).map(id=>messageStatus(row,id));
    if(row.status==='completed'&&states.length&&states.every(value=>value==='delivered'))return 'delivered';
    if(row.status==='unknown'||row.deliveryUncertain||
      states.some(value=>['accepted','unknown'].includes(value))||
      states.includes('sending')&&!['accepted','running'].includes(row.status))return 'unknown';
    if(['failed','cancelled'].includes(row.status)||states.includes('failed'))return 'failed';
    if(row.status==='completed')return 'unknown';
    return 'pending';
  }
  const finalStates=finals.map(delivery);
  const active=['running','queued'].includes(run?.status);
  let phase='running',execution='running',callback='pending',errorCode,executionCode;
  const resultComplete=run?.status==='completed'||run?.code==='DELIVERY_UNCERTAIN';
  if(resultComplete&&!active&&finalStates.length&&finalStates.every(value=>value==='delivered')){
    phase='delivered';execution='completed';callback='delivered';
  }else if(finalStates.includes('unknown')||run?.code==='DELIVERY_UNCERTAIN'){
    phase='delivery_unknown';execution=finals.length?'completed':'stopped';callback='unknown';errorCode='DELIVERY_UNCERTAIN';
  }else if(finalStates.includes('failed')){
    phase='callback_failed';execution='completed';callback=finalStates.includes('delivered')?'partial':'failed';
    errorCode=safeCode(finals.find(row=>delivery(row)==='failed')?.error_code)??'TASK_DELIVERY_FAILED';
  }else if(!active){
    phase=run?.status==='cancelled'?'cancelled':'execution_failed';
    execution=phase==='cancelled'?'stopped':'failed';callback=notice?delivery(notice):'suppressed';
    executionCode=safeCode(run?.code)??(run?.status==='interrupted'?'INTERRUPTED':'NO_VISIBLE_OUTPUT');
  }
  return {uid:progress.id,conversationId:progress.conversationId,characterId:progress.characterId,
    triggerId:progress.triggerId,revision:1,kind:'progress',phase,execution,callback,
    acceptedAt:progress.createdAt,updatedAt:[run?.finishedAt,...sends.map(row=>row.updatedAt)].filter(Boolean).sort().at(-1)??progress.createdAt,
    ...(executionCode?{executionCode}:{}),...(errorCode?{errorCode}:{})};
}

export function projectTaskReceipts({tasks,sends,conversationById,receiptFor,runFor,messageStatus,sourceFor,canView=()=>true}){
  const rows=[],delegated=new Set(),ordinary=new Map();
  for(const task of tasks){
    const {conversationId,characterId}=task.scope??{};
    const conv=conversationById.get(conversationId);
    if(!sameTarget(conv,task.scope)||conv.channel!==task.scope.channel||!conv.participantIds?.includes(characterId)||!canView(conv,task.scope))continue;
    for(const runId of [task.parentRunId,task.originalParentRunId]){
      if(runId)delegated.add(scopeKey(conversationId,characterId,runId));
    }
    const receipt=receiptFor(task);
    const source=task.title?null:sourceFor?.(conversationId,task.triggerId);
    const visibleSource=source?.sender?.type==='human'&&source.sender.id===task.scope.requesterId&&
      (source.externalId??null)===(task.externalTriggerId??null)&&(source.admissionAccountId??null)===(task.scope.requesterAccountId??null)&&
      source.status==='delivered'&&!source.source?.internal&&!source.hidden&&!source.deletedAt&&!source.channelRecalledAt;
    const title=workDisplayText(task.title||(visibleSource?source.text:''),100);
    const latestMessage=task.kind==='delegated'?workDisplayText(task.result?.text||task.latestMessage,500):'';
    const finishedAt=task.resultAt??(!task.result?task.finishedAt:undefined);
    rows.push({uid:task.id,conversationId,characterId,triggerId:task.originalTriggerId??task.triggerId,
      ...(title?{title}:{}),...(latestMessage?{latestMessage}:{}),
      ...(task.startedAt?{startedAt:task.startedAt}:{}),...(finishedAt?{finishedAt}:{}),
      revision:task.revision,kind:task.kind,phase:asyncPhase(task,receipt.execution,receipt.callback),
      execution:receipt.execution,callback:receipt.callback,acceptedAt:task.originalAcceptedAt??task.acceptedAt,updatedAt:task.updatedAt??task.acceptedAt,
      ...(waitReasons.has(task.waitReason)&&['queued','running','ready'].includes(task.status)?{waitingFor:task.waitReason}:{}),
      ...(safeCode(receipt.executionCode)?{executionCode:receipt.executionCode}:{}),
      ...(safeCode(receipt.errorCode)?{errorCode:receipt.errorCode}:{})});
  }
  for(const send of sends){
    if(send.manual||send.asyncTaskId||send.pluginId||send.proactive)continue;
    const key=scopeKey(send.conversationId,send.characterId,send.runId);
    if(delegated.has(key))continue;
    if(send.completionKind==='progress'&&!ordinary.has(key))ordinary.set(key,[]);
  }
  if(ordinary.size){
    for(const send of sends){
      if(!send.manual&&!send.asyncTaskId&&!send.pluginId&&!send.proactive)
        ordinary.get(scopeKey(send.conversationId,send.characterId,send.runId))?.push(send);
    }
    for(const batch of ordinary.values()){
      const progress=batch.find(row=>row.completionKind==='progress');
      const conv=conversationById.get(progress.conversationId);
      if(!conv||(progress.replyLease&&!sameTarget(conv,progress.replyLease)))continue;
      const run=runFor(progress);
      if(!run||run.triggerId!==progress.triggerId)continue;
      rows.push(ordinaryReceipt(progress,batch,run,messageStatus));
    }
  }
  return rows;
}
