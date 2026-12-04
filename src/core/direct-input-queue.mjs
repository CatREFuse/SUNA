import {createHash} from 'node:crypto';
export const directInputId=(conversationId,requestId)=>'direct_'+createHash('sha256').update(JSON.stringify([conversationId,requestId])).digest('hex');
const terminal=new Set(['admitted','unconsumed','failed','unknown','cancelled']);
/** Durable admission queue. A lost runtime acknowledgement is never replayed. */
export function createDirectInputQueue({list,get,save,batchMembers,clock,active,busy,prepare,start,deliver,isOpen,hasStarted=()=>true,onError=()=>{},timers={},transaction=fn=>fn(),canSteer=()=>true,onOffer=()=>{},onAdmitted=()=>{}}){
 const pumps=new Map(),starting=new Set(),dirty=new Set();
 const alarms=new Map(),listeners=new Map(),activeWaiters=new Set();
 const now=timers.now??Date.now,arm=timers.setTimeout??setTimeout,disarm=timers.clearTimeout??clearTimeout;
 const batches=items=>[...new Map(items.map(item=>[item.batchId??item.id,item])).values()];
 const scoped=(id,role)=>list().filter(x=>x.conversationId===id&&x.characterId===role);
 const members=item=>item.batchId?(batchMembers?.(item.batchId)??scoped(item.conversationId,item.characterId).filter(x=>x.batchId===item.batchId)):[item];
 const update=(id,patch)=>{const prior=get(id);if(!prior)return null;return transaction(()=>{
  for(const member of members(prior))save(member.id,{...member,...patch,updatedAt:clock()});
  return get(id);
 });};
 function settle(ids,result){for(const id of ids){for(const resolve of listeners.get(id)??[])resolve(result);listeners.delete(id);}}
 function wait(item){if(!item||terminal.has(get(item.id)?.status))return Promise.resolve(null);
  return new Promise(resolve=>{const waiting=listeners.get(item.id)??[];waiting.push(resolve);listeners.set(item.id,waiting);});
 }
 const pending=id=>list().filter(x=>x.conversationId===id&&x.status==='queued').sort((a,b)=>a.sequence-b.sequence);
 function offer(message,characterId,{requiresRun=!!message.attachments?.length,debounce=false,batchKind='human',route='direct',supersedes=true}={}){
  const requestId=message.requestId??JSON.stringify([characterId,message.id]);
  const id=directInputId(message.conversationId,requestId),prior=get(id);
  if(prior)return prior;
  const at=now(),latest=debounce?scoped(message.conversationId,characterId).filter(x=>x.status==='queued'&&x.dueAt>at).at(-1):null;
  const last=latest&&(latest.batchKind??'human')===batchKind?latest:null;
  const dueAt=at+5000;

  const item=save(id,{id,conversationId:message.conversationId,requestId,messageId:message.id,characterId,sequence:message.sequence,...(message.source?.pluginId?{pluginId:message.source.pluginId,deliveryId:message.source.deliveryId}:{}),batchKind,route,supersedes,requiresRun,strategy:'steer',status:'queued',...(debounce?{batchId:last?.batchId??id,dueAt}:{}),createdAt:clock(),updatedAt:clock()});
  if(debounce)for(const pending of scoped(message.conversationId,characterId))if(pending.status==='queued'&&pending.id!==id)save(pending.id,{...pending,dueAt,updatedAt:clock()});
  const patch=onOffer(item);
  const offered=patch?save(id,{...item,...patch}):item;
  wake(message.conversationId);return offered;
 }
 function close(){for(const alarm of alarms.values())disarm(alarm);alarms.clear();for(const [id,waiting] of listeners){if(activeWaiters.has(id))continue;for(const resolve of waiting)resolve(null);listeners.delete(id);}}
 function event(event,run){
  const item=event.type?.startsWith('ttm-')?list().find(x=>x.pluginId===event.source?.pluginId&&x.deliveryId===event.deliveryId&&x.runId===run.id):event.deliveryId?get(event.deliveryId):list().find(x=>x.messageId===run.triggerId&&x.runId===run.id);
  if(!item||item.conversationId!==run.conversationId||item.characterId!==run.characterId||item.runId!==run.id)return;
  const status=event.type==='input-admitted'||event.type==='user-input-admitted'||event.type==='ttm-admitted'?'admitted':event.type==='user-input-unconsumed'||event.type==='ttm-unconsumed'?'unconsumed':event.type==='user-input-accepted'||event.type==='ttm-accepted'?'accepted':null;
  if(!status||item.status==='admitted'||['failed','cancelled','unconsumed'].includes(item.status))return;
  const admitted=update(item.id,{status});if(status==='admitted')onAdmitted(admitted,run);
 }
 function wake(id){
  if(!isOpen())return;if(pumps.has(id)){dirty.add(id);return;}
  const task=Promise.resolve().then(async()=>{
   while(isOpen()){
    const first=pending(id)[0];if(!first)return;
    const batch=members(first).sort((a,b)=>a.sequence-b.sequence),latest=batch.at(-1);
    const remaining=(latest.dueAt??0)-now();
    if(remaining>0){disarm(alarms.get(id));alarms.set(id,arm(()=>{alarms.delete(id);wake(id);},remaining));return;}
    const next={...latest,messageIds:batch.map(item=>item.messageId),requiresRun:batch.some(item=>item.requiresRun)};
    const preparation=prepare?.(next);
    if(preparation){
     await preparation;
     if(!isOpen())return;
     if(get(next.id)?.status!=='queued'||members(first).at(-1)?.id!==latest.id||(get(next.id)?.dueAt??0)>now())continue;
    }
    const running=active(id);
    if(!running){
     if(starting.has(id)||busy(id))return;
     starting.add(id);update(next.id,{status:'sending',appliedMode:'run'});
     const batchIds=batch.map(member=>member.id);
     try{
      const {runId,completion}=start(next);update(next.id,{runId});
      for(const id of batchIds)activeWaiters.add(id);
      void Promise.resolve(completion).then(result=>{settle(batchIds,result);if(!isOpen())return;const current=get(next.id);if(current&&!terminal.has(current.status))update(next.id,{status:'failed',errorCode:result?.code??'DIRECT_INPUT_NOT_ADMITTED',error:'本轮未接纳消息'});}).catch(error=>{settle(batchIds,null);if(!isOpen())return;const current=get(next.id);if(current&&!terminal.has(current.status))update(next.id,{status:'failed',errorCode:error.code??'DIRECT_INPUT_FAILED',error:'本轮消息处理失败'});onError(error);}).finally(()=>{for(const id of batchIds)activeWaiters.delete(id);starting.delete(id);wake(id)});
     }catch(error){starting.delete(id);settle(batchIds,null);update(next.id,{status:'failed',errorCode:error.code??'DIRECT_INPUT_FAILED',error:'消息未能启动处理'});onError(error);continue;}
     return;
    }
    // An attachment admitted while idle may race with another run starting.
    // Preserve the full message for its ordinary run, never inject text alone.
    if(!running.ready||next.requiresRun||!canSteer(next,running))return;
    update(next.id,{status:'sending',runId:running.runId,appliedMode:'steer'});
    try{
     const receipt=await deliver(next,running);
     if(!isOpen())return;
     const current=get(next.id);if(!current||terminal.has(current.status))continue;
     if(receipt?.accepted===true){update(next.id,current.runFinished?(current.runDefinitive===false?{status:'unknown',errorCode:'DIRECT_INPUT_UNCERTAIN',error:'运行结束状态未确认，插入消息不会自动重放'}:{status:'unconsumed',errorCode:'DIRECT_INPUT_UNCONSUMED',error:'本轮结束前未消费该插入消息'}):{status:'accepted'});continue;}
     if(['idle','settling'].includes(receipt?.reason)){update(next.id,current.cancelRequested?{status:'cancelled',errorCode:'RUN_CANCELLED',error:'待插入消息已取消'}:{status:'queued',runId:undefined,appliedMode:undefined,runFinished:undefined,runDefinitive:undefined});return;}
     update(next.id,{status:'failed',errorCode:'DIRECT_STEER_UNAVAILABLE',error:'当前运行不支持插入消息'});
    }catch(error){
     if(!isOpen())return;const current=get(next.id);
     if(current&&!terminal.has(current.status))update(next.id,{status:error.definite===true?'failed':'unknown',errorCode:error.code??'DIRECT_INPUT_UNCERTAIN',error:error.definite===true?'插入消息失败':'插入结果待确认，请勿重复发送'});
     onError(error);
    }
   }
  }).catch(onError).finally(()=>{if(pumps.get(id)===task)pumps.delete(id);if(dirty.delete(id))wake(id)});
  pumps.set(id,task);
 }
 function finish(run,{definitive=true}={}){
  for(const item of batches(list()))if(item.runId===run.id&&!terminal.has(item.status)&&item.status!=='queued'){
   // A POST may still return a definite *rejection* after the old run finishes.
   // Keep that distinction until its one response settles; do not consume it early.
   if(item.status==='sending'&&item.appliedMode==='steer')update(item.id,{runFinished:true,runDefinitive:definitive});
   else if(!definitive)update(item.id,{status:'unknown',errorCode:'DIRECT_INPUT_UNCERTAIN',error:'运行结束状态未确认，插入消息不会自动重放'});
   else update(item.id,{status:item.appliedMode==='steer'?'unconsumed':'failed',errorCode:item.appliedMode==='steer'?'DIRECT_INPUT_UNCONSUMED':run.code??'DIRECT_INPUT_NOT_ADMITTED',error:item.appliedMode==='steer'?'本轮结束前未消费该插入消息':'本轮未接纳消息'});
  }
  wake(run.conversationId);
 }
 function cancel(conversationId,{shutdown=false}={}){for(const item of batches(list()))if(item.conversationId===conversationId&&!terminal.has(item.status)){
  if(shutdown&&item.status==='queued'&&item.batchId)continue;
  if(item.status==='queued')settle(members(item).map(member=>member.id),null);
  if(item.status==='queued'||item.status==='sending'&&item.appliedMode==='run'&&!hasStarted(item.runId))update(item.id,{status:'cancelled',errorCode:'RUN_CANCELLED',error:'待插入消息已取消'});
  else update(item.id,{cancelRequested:true});
 }}
 function recover(){for(const item of batches(list()))if(item.status==='queued'&&item.batchId){wake(item.conversationId);}else if(['queued','sending','accepted'].includes(item.status))update(item.id,{status:item.status==='queued'?'cancelled':'unknown',errorCode:'DIRECT_INPUT_INTERRUPTED',error:'上次运行已中断；未自动重放插入消息'});}
 return {offer,wait,close,wake,event,finish,cancel,recover,bind:(id,runId)=>update(id,{runId})};
}
