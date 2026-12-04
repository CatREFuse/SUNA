import {TASK_STEP_LIMIT_CODE,TASK_STEP_LIMIT_MESSAGE} from '../../plugins/suna-dsh/task-step-limit.mjs';
import {randomUUID} from 'node:crypto';
import {safeSelfieFailure} from '../client/selfie-failure.mjs';
import {taskWorkspaceRetentionHours} from './task-workspace-retention.mjs';

export const IMAGE_EDIT_PERMISSION = 'plugin:suna-codex-image:suna_generate_image';
export const ASYNC_TASK_SOURCE = 'async-role-task';

const string = {type:'string',minLength:1};
export const requiredOutputsSchema={description:'任务所需的文件、图片最少件数；进度消息可声明，最终结果须实际交付。',type:'object',properties:{files:{type:'integer',minimum:0},images:{type:'integer',minimum:0}},additionalProperties:false};
const publicTitle={type:'string',minLength:1,maxLength:100,description:'工作卡显示的简短任务名称。仅写用户可见的目标。'};
const fields = {uid:string,taskId:string,revision:{type:'integer',minimum:1}};
const schema = (properties,required) => ({type:'object',properties,required,additionalProperties:false});
export const TASK_TOOLS = {
  get_task_receipt:{
    description:'按 uid 查询当前发言人在本会话委派的任务。执行交回、受信的步骤验证与回调投递是独立结果。',
    parameters:schema({uid:string},['uid']),
    terminate:false,
  },
  start_task:{
    description:'启动独立后台子任务执行耗时或复杂工作。默认工作目录是任务私有工作区。用户指定现有工程时，project_directory 可填已登记项目的唯一名称、标识或绝对目录。未登记目录可由获准发言人在当前请求中直接给出绝对路径。Host 根据本轮真实发言人和角色权限决定文件访问能力。交付文件使用任务私有工作区。请用已挂载的工具执行任务。子任务用 suna_task_attach_file 登记任务私有工作区根目录中的文件或 ZIP，使用 submit_task_result 交回。工具、审核或命令失败时用实际执行回执报告具体阻塞。prompt 转述用户明确要求的目标、验收和约束；额外探测或更细的报告粒度须注明可选，不能擅自成为验收门槛。callback_msg 填任务结束后给原角色的回调说明。要求交付文件或图片时，required_outputs 填所需 files、images 的最少件数。请单独调用。成功受理返回稳定任务 uid 并结束本轮，原角色收到回调和实际产物。',
    parameters:schema({title:publicTitle,prompt:string,callback_msg:string,project_directory:{type:'string',minLength:1,maxLength:4096},required_outputs:requiredOutputsSchema},['prompt','callback_msg']),
    terminate:'dynamic',
  },
  update_task:{
    description:'原请求人改口时更新自己的进行中任务。传 uid（也接受 taskId）、最新需求和原任务版本，以当前消息作为新结果引用。可用 project_directory 指定本次目录。省略时，Host 用当前权限重新核验之前的项目目录。',
    parameters:schema({...fields,title:publicTitle,prompt:string,callback_msg:string,project_directory:{type:'string',minLength:1,maxLength:4096},required_outputs:requiredOutputsSchema},['revision','prompt']),
    terminate:false,
  },
  end_task:{
    description:'主动结束当前发言人在本会话发起的进行中任务。用户修改需求导致旧任务不再适用时，读取 state.tasks.mine 中的 uid 和 revision 调用本工具，停止旧任务并抑制其后续结果回调。成功后可继续回复用户或用 start_task 提交新任务。',
    parameters:schema(fields,['revision']),
    terminate:false,
  },
  cancel_task:{
    description:'取消当前发言人发起的任务。传 uid（也接受 taskId）和当前需求版本。',
    parameters:schema(fields,['revision']),
    terminate:false,
  },
};
const active = new Set(['queued','running','ready']);
const fail = (code,message) => { throw Object.assign(new Error(message),{code}); };
const same = (left,right) => JSON.stringify(left)===JSON.stringify(right);
const safeCode=(code,fallback)=>typeof code==='string'&&/^[A-Za-z0-9_.:-]{1,100}$/.test(code)?code:fallback;
const failureDescriptions={
  TASK_RESULT_MISSING:'子任务结束时未交回结果。',
  TASK_IMAGE_EXECUTION_UNCONFIRMED:'服务恢复后无法确认上次图片请求的执行结果。',
  TASK_IMAGE_FAILED:'图片工具没有返回可交付的图片。',
  TASK_REFERENCE_INVALID:'任务所需的原始材料已失效。',
  TASK_PERMISSION_REVOKED:'原任务的工具权限已失效。',
  [TASK_STEP_LIMIT_CODE]:TASK_STEP_LIMIT_MESSAGE,
};
export function asyncTaskReceipt(task){
  const failure=task.result?.failure;
  return {uid:task.id,taskId:task.id,revision:task.revision,status:failure&&task.status==='delivered'?'failed':task.status,
    execution:failure?'failed':task.result?'completed':task.status==='running'?'running':task.status==='queued'?'queued':'stopped',
    callback:task.deliveredAt||task.status==='delivered'?'delivered':task.status==='delivery-unknown'?'unknown':
      ['suppressed','cancelled'].includes(task.status)?'suppressed':task.status==='failed'?'failed':'pending',
    ...(failure?{executionCode:failure}:{}),...(task.errorCode?{errorCode:task.errorCode}:{}),
    ...(task.waitReason&&active.has(task.status)?{waitingFor:task.waitReason}:{})};
}

export function createAsyncRoleTasks({read,save,listPending,listScoped,listForRun,clock,assertAllowed,execute,deliver,log,parallel=2,getRetentionHours=()=>undefined}) {
  const running=new Map(),retryAt=new Map();
  let timer,closing=false,started=false;
  function wake(delay=0) {
    if(closing||!started)return;
    if(timer && delay)return;
    clearTimeout(timer);
    timer=setTimeout(drain,delay);
    timer.unref?.();
  }
  function drain(){
    timer=undefined;
    const tasks=listPending();
    const runnable=tasks.filter(task=>(retryAt.get(task.id)??0)<=Date.now());
    let callbackSlots=parallel-[...running.values()].filter(job=>!job.executing).length;
    for(const task of runnable.filter(task=>task.status==='ready')){
      if(callbackSlots<=0)break;
      if(launch(task))callbackSlots--;
    }
    let slots=parallel-[...running.values()].filter(job=>job.executing).length;
    for(const task of runnable.filter(task=>task.status!=='ready')){
      if(slots<=0)break;
      if(launch(task))slots--;
    }
    if(tasks.length)wake(15000);
  }
  function launch(original){
    if(running.has(original.id))return false;
    const controller=new AbortController();
    const job={controller,executing:original.status!=='ready'};
    const guard=()=>{
      controller.signal.throwIfAborted();
      const latest=read(original.id);
      if(closing||latest?.revision!==original.revision||!active.has(latest.status))
        fail('TASK_SUPERSEDED','任务已取消或更新');
      return assertAllowed(latest);
    };
    job.promise=Promise.resolve().then(async()=>{
      let task=original;
      try{
        const binding=guard();
        if(task.status!=='ready'){
          const legacyImageInFlight=task.status==='running'&&['image_tool','image_edit'].includes(task.kind)&&!Object.hasOwn(task,'imageDispatchStartedAt');
          task=save({...task,status:'running',startedAt:task.startedAt??clock(),imageDispatchStartedAt:task.imageDispatchStartedAt??(legacyImageInFlight?task.startedAt??clock():null)});
          let result;
          try{
            if(task.imageDispatchStartedAt)fail('TASK_IMAGE_EXECUTION_UNCONFIRMED','上次图片请求的执行结果未确认');
            result=await execute(task,{...binding,guard,signal:controller.signal});
          }
          catch(error){
            guard();
            if(['TASK_WAIT','TASK_DENIED'].includes(error.code))throw error;
            const failure=safeCode(error.code,'TASK_EXECUTION_FAILED');
            const failureDetail=Object.hasOwn(failureDescriptions,failure)?failureDescriptions[failure]:
              task.imageTool==='suna_selfie'?safeSelfieFailure(failure)?.error.message:undefined;
            result={failure,...(failureDetail?{failureDetail}:{}),items:[]};
          }
          guard();
          task=save({...read(task.id),status:'ready',result,resultAt:clock(),waitSince:null,waitReason:null});
          job.executing=false;
          wake();
        }
        const outcome=await deliver(task,{guard,signal:controller.signal});
        controller.signal.throwIfAborted();
        if(read(task.id)?.revision!==task.revision)return;
        const finished=save({...read(task.id),...outcome,finishedAt:clock()});
        log('async-task.finished',{taskId:task.id,revision:task.revision,status:finished.status,
          parentReleasedAt:finished.parentReleasedAt,nextRunStartedAt:finished.nextRunStartedAt,
          resultAt:finished.resultAt,callbackStartedAt:finished.callbackStartedAt,deliveredAt:finished.deliveredAt});
      }catch(error){
        if(closing||controller.signal.aborted||read(task.id)?.revision!==task.revision)return;
        const latest=read(task.id);
        if(error.code==='TASK_PERMISSION_REVOKED'&&!latest.callbackAt){
          save({...latest,status:'ready',result:{failure:error.code,failureDetail:failureDescriptions.TASK_PERMISSION_REVOKED,items:[]},
            resultAt:clock(),waitSince:null,waitReason:null});
          return;
        }
        if(error.code==='TASK_WAIT'){
          save({...latest,waitSince:latest.waitSince??clock(),waitReason:error.message});
          retryAt.set(task.id,Date.now()+15000);return;
        }
        save({...latest,status:['TASK_DENIED','TASK_PERMISSION_REVOKED'].includes(error.code)?'suppressed':'failed',
          errorCode:safeCode(error.code,'TASK_FAILED'),finishedAt:clock()});
        log('async-task.failed',{taskId:task.id,code:error.code??'TASK_FAILED'});
      }finally{
        running.delete(task.id);
        if(!active.has(read(task.id)?.status))retryAt.delete(task.id);
        wake();
      }
    });
    running.set(original.id,job);
    return true;
  }
  function submit({action,args,scope,prepare}){
    if(closing)fail('TASK_UNAVAILABLE','任务服务正在关闭');
    if(!args||typeof args!=='object'||Array.isArray(args))fail('TASK_ARGUMENTS_INVALID','后台任务参数无效');
    const requestedId=args.uid??args.taskId;
    if(action==='get_task_receipt'){
      const task=typeof requestedId==='string'&&read(requestedId);
      if(!task||!same(task.scope,scope))fail('TASK_NOT_FOUND','当前发言人没有这个任务');
      return asyncTaskReceipt(task);
    }
    if(action!=='start_task'&&(typeof requestedId!=='string'||!requestedId||
      (Object.hasOwn(args,'uid')&&args.uid!==requestedId)||(Object.hasOwn(args,'taskId')&&args.taskId!==requestedId)||!Number.isSafeInteger(args.revision)))
      fail('TASK_ARGUMENTS_INVALID','后台任务编号或版本无效');
    const existing=action==='start_task'?null:read(requestedId);
    if(action!=='start_task'){
      if(!existing||!same(existing.scope,scope))fail('TASK_NOT_FOUND','当前发言人没有这个任务');
      if(existing.revision!==args.revision)fail('TASK_VERSION_CONFLICT','任务版本已更新');
      if(action==='end_task'&&existing.status==='cancelled')
        return {...asyncTaskReceipt(existing),duplicate:true,terminate:false};
      if(!active.has(existing.status))fail('TASK_FINISHED','任务已结束');
      if(action==='cancel_task'||action==='end_task'){
        const task=save({...existing,status:'cancelled',errorCode:'TASK_CANCELLED',finishedAt:clock()});
        running.get(task.id)?.controller.abort();
        retryAt.delete(task.id);
        return {...asyncTaskReceipt(task),terminate:false};
      }
    }
    const taskId=existing?.id??randomUUID();
    const revision=(existing?.revision??0)+1;
    const prepared=prepare(existing);
    const scoped=existing?[]:listScoped(scope);
    const duplicate=scoped.find(task=>task.triggerId===prepared.triggerId&&
      task.kind===prepared.kind&&task.prompt===prepared.prompt&&same(task.references,prepared.references)&&same(task.requiredOutputs,prepared.requiredOutputs)&&
      same(task.projectGrant??null,prepared.projectGrant??null)&&same(task.hostFilesystemAuthority??null,prepared.hostFilesystemAuthority??null)&&
      ['imageTool','size','quality','callback_msg'].every(key=>task[key]===prepared[key]));
    if(duplicate)return active.has(duplicate.status)?
      {uid:duplicate.id,taskId:duplicate.id,revision:duplicate.revision,status:'accepted',terminate:true}:
      {...asyncTaskReceipt(duplicate),duplicate:true,terminate:false};
    if(scoped.filter(task=>active.has(task.status)).length>=8)
      fail('TASK_QUEUE_FULL','正在处理的任务过多');
    const task={id:taskId,revision,scope,status:'queued',...prepared,acceptedAt:clock(),
      ...(prepared.kind==='delegated'?{taskWorkspaceRetentionHours:taskWorkspaceRetentionHours(existing?existing.taskWorkspaceRetentionHours:getRetentionHours())}:{}),
      ...(existing?{originalAcceptedAt:existing.originalAcceptedAt??existing.acceptedAt}:{}),
      originalTriggerId:existing?.originalTriggerId??prepared.triggerId,
      originalExternalTriggerId:existing?.originalExternalTriggerId??prepared.externalTriggerId,
      originalParentRunId:existing?.originalParentRunId??prepared.parentRunId,
      originalTriggerAt:existing?.originalTriggerAt??prepared.triggerAt,
      ...(existing?{parentReleasedAt:existing.parentReleasedAt,nextRunStartedAt:existing.nextRunStartedAt,nextRunId:existing.nextRunId}:{})};
    assertAllowed(task);
    save(task);
    log('async-task.accepted',{taskId:task.id,revision,kind:task.kind,runId:task.parentRunId,triggerId:task.triggerId});
    retryAt.delete(task.id);
    running.get(task.id)?.controller.abort();
    wake();
    return {uid:taskId,taskId,revision,status:'accepted',terminate:action==='start_task'};
  }
  return {
    submit,
    noteRun(run,phase,callback){
      for(const task of listForRun(run,phase,callback)){
        if(phase==='released'&&task.originalParentRunId===run.id&&!task.parentReleasedAt)
          save({...task,parentReleasedAt:run.finishedAt});
        if(phase==='started'&&task.scope.characterId===run.characterId&&task.scope.conversationId===run.conversationId){
          if(callback?.id===task.id&&task.revision===callback.revision)
            save({...task,callbackStartedAt:run.startedAt});
          else if(!callback&&task.parentReleasedAt&&!task.nextRunStartedAt&&active.has(task.status))
            save({...task,nextRunStartedAt:run.startedAt,nextRunId:run.id});
        }
      }
    },
    signal(key){return running.get(key)?.controller.signal??AbortSignal.abort();},
    start(){started=true;wake();},
    async close(){
      closing=true;clearTimeout(timer);
      for(const job of running.values())job.controller.abort();
      await Promise.allSettled([...running.values()].map(job=>job.promise));
    },
  };
}
