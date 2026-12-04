import {validNavigationId as validId} from '../src/shared/management-destination.mjs';
export {managementDestination,settingsDestination} from '../src/shared/management-destination.mjs';

export function managementUrl(base){const url=new URL(base);url.search='';url.hash='';url.searchParams.set('window','management');return url.href;}
export function conversationDestination(value){if(!validId(value))throw new Error('会话标识无效');return value;}
export function validateManagementOwnership(target,snapshot={characters:[],conversations:[]},connections=[]){
 const role=target.roleSettingsTarget;
 const characterIds=[target.characterId,target.settingsTarget?.characterId,role?.characterId].filter(Boolean);
 for(const id of characterIds)if(!snapshot.characters?.some(character=>character.id===id))throw new Error('角色不存在');
 const accountIds=[target.accountId,role?.accountId].filter(Boolean);
 for(const id of accountIds){const account=connections.find(account=>account.accountId===id);if(!account)throw new Error('频道账号不存在');if(characterIds.some(characterId=>account.characterId!==characterId))throw new Error('频道账号不属于当前角色');}
 for(const id of [target.conversationId,role?.conversationId].filter(Boolean)){
  const conversation=snapshot.conversations?.find(conversation=>conversation.id===id);if(!conversation)throw new Error('会话不存在');
  if(target.section==='channels'&&conversation.channel==='desktop')throw new Error('应用会话不属于频道记录');
  if(characterIds.some(characterId=>!conversation.participantIds?.includes(characterId)))throw new Error('会话不属于当前角色');
  if(conversation.channel==='desktop'){if(accountIds.length)throw new Error('应用会话不属于频道账号');continue;}
  const primary=conversation.channelTarget?.accountId,platform=conversation.channelTarget?.platform;
  let memberships=[primary];
  if(conversation.channelAccountIds!==undefined){
   const values=conversation.channelAccountIds;
   if(!Array.isArray(values)||values.length>1000||values.some(value=>!validId(value))||new Set(values).size!==values.length)throw new Error('频道会话账号归属无效');
   memberships=conversation.kind==='group'&&conversation.channelTarget?.kind!=='private'?values:values.filter(value=>value===primary);
  }
  if(accountIds.some(accountId=>!memberships.includes(accountId)))throw new Error('频道会话不属于当前账号');
  const bound=connections.filter(account=>memberships.includes(account.accountId)&&account.platform===platform);
  if(!bound.length||accountIds.some(accountId=>!bound.some(account=>account.accountId===accountId)))throw new Error('频道会话账号不可用');
  if(role&&!bound.some(account=>account.characterId===role.characterId&&(!role.accountId||account.accountId===role.accountId)))throw new Error('频道账号不属于当前角色');
 }
 return target;
}
export function requireApplicationFrame(event,windows,rendererUrl){
 const allowed=windows.filter(window=>window&&!window.isDestroyed());
 const window=allowed.find(window=>event.sender===window.webContents);
 if(!window||event.senderFrame!==window.webContents.mainFrame)throw new Error('操作只能从本机主窗口或管理窗口发起');
 let url;try{url=new URL(event.senderFrame.url);}catch{throw new Error('Unexpected renderer origin');}
 const expected=new URL(rendererUrl);if(!['http:','https:'].includes(expected.protocol)||url.origin!==expected.origin||url.pathname!==expected.pathname||url.username||url.password)throw new Error('Unexpected renderer origin');
 return window;
}
