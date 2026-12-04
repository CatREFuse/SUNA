export {roleSettingsDestination,legacyRoleSettingsDestination} from '../src/shared/management-destination.mjs';

export function roleSettingsUrl(base,target){
  const url=new URL(base);url.search='';url.hash='';url.searchParams.set('roleSettings','permissions');url.searchParams.set('characterId',target.characterId);
  for(const [name,query] of [['tool','permissionTool'],['accountId','permissionAccountId'],['conversationId','permissionConversationId']])if(target[name]!==undefined)url.searchParams.set(query,target[name]);
  if(target.requestId!==undefined)url.searchParams.set('roleSettingsRequestId',String(target.requestId));
  return url.href;
}
export function requireRolePermissionFrame(event,mainWindow,rendererUrl){
  const contents=mainWindow?.webContents;
  if(!contents||event.sender!==contents||event.senderFrame!==contents.mainFrame)throw new Error('权限只能在角色资料所在的主窗口修改');
  let origin;try{origin=new URL(event.senderFrame.url).origin;}catch{throw new Error('Unexpected renderer origin');}
  if(origin!==new URL(rendererUrl).origin)throw new Error('Unexpected renderer origin');
}
