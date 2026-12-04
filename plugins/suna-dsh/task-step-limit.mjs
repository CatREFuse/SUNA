export const DELEGATED_NATIVE_CAPABILITY='delegated-workspace-tools-v1';
// The installed Harness owns execution. These tool definitions expose only reads.
export const hostReadNativeTool=name=>['read','read_image','list_directory'].includes(name);
export const HOST_READ_CAPABILITY='host-filesystem-read-v1';
export const delegatedNativeTool=name=>['bash','read','write','edit','read_image','web_fetch'].includes(name);
export const TASK_MODEL_STEP_LIMIT=99;
export const TASK_STEP_LIMIT_CODE='TASK_STEP_LIMIT_EXCEEDED';
export const TASK_STEP_LIMIT_MESSAGE=`子任务已用完 ${TASK_MODEL_STEP_LIMIT} 个模型步骤，仍未交回结果。`;

export const TASK_STEP_LIMIT_CAPABILITY='task-model-step-limit-v1';
export function isTaskModelRun(request){
  if(request.delegatedTask===true)return true;
  if(request.a2a||!request.contextId?.startsWith('async-search:'))return false;
  const tools=request.tools??{};
  return Array.isArray(tools)?tools.includes('finish_image_search'):Object.hasOwn(tools,'finish_image_search');
}
