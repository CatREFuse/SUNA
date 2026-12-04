// Shared by the Client and the bridge. Only the Book creates this run source.
export const MEMORY_ACTION_KIND='suna-memory-action';
export const MEMORY_ACTION_CAPABILITY='memory-action-tools-v1';
export function validMemoryAction(request,tools){
  const source=request.inputSource;
  return source?.kind===MEMORY_ACTION_KIND && /^(?:em|ttm)_[0-9a-f]{64}$/.test(source.deliveryId) &&
    Object.keys(source).every(key=>['kind','deliveryId'].includes(key)) &&
    Array.isArray(tools)&&tools.length===1&&tools[0]==='add_work_memory'&&
    !request.runtimePermission&&!request.runtimePermissionPreset&&!request.runtimeNative&&!request.nativeTools&&
    !request.roleSkillIds?.length&&!request.runtimeReviewInstruction&&!request.delegatedTask&&!request.a2a&&
    !request.imageAccess&&!request.messageImageAccess&&!request.manualMessageAccess;
}
