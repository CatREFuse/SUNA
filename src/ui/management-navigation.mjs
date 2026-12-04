import {managementDestination} from '../shared/management-destination.mjs';

/** @typedef {import('./types').ManagementTarget} ManagementTarget */
/** @param {unknown} input
 * @returns {ManagementTarget|null}
 */
export function normalizeManagementTarget(input) {
  try {
    return managementDestination(input, {delivery: true});
  } catch {
    return null;
  }
}

/** @returns {ManagementTarget|null} */
export function managementTargetFromSearch(search){
 const query=new URLSearchParams(search),legacy=query.get('window')==='settings';
 const section=query.get('section')??(legacy?'settings':'characters');
 const target=/** @type {Record<string,any>} */({section});
 for(const key of ['characterId','accountId','conversationId'])if(query.has(key))target[key]=query.get(key);
 if(query.has('roleSettings')){
  if(query.get('roleSettings')!=='permissions'||(query.has('section')&&section!=='characters'))return null;
  if(['settingsCharacterId','tab','scope','name'].some(key=>query.has(key)))return null;
  target.section='characters';
  const role={characterId:query.get('roleCharacterId')??query.get('characterId'),tab:'permissions'};
  for(const [key,modern,old] of [['tool','roleTool','permissionTool'],['accountId','roleAccountId','permissionAccountId'],['conversationId','roleConversationId','permissionConversationId']]){
   if(query.has(modern)&&query.has(old)&&query.get(modern)!==query.get(old))return null;
   if(query.has(modern)||query.has(old))role[key]=query.get(modern)??query.get(old);
  }
  target.roleSettingsTarget=role;
 }else{
  const settings=Object.fromEntries(['tab','scope','name','permissionTool','permissionAccountId','permissionConversationId'].filter(key=>query.has(key)).map(key=>[key,query.get(key)]));
  if(query.has('settingsCharacterId'))settings.characterId=query.get('settingsCharacterId');
  else if(legacy&&section==='settings'&&query.has('characterId')){
   settings.characterId=query.get('characterId');
   delete target.characterId;
  }
  if(Object.keys(settings).length)target.settingsTarget=settings;
 }
 return normalizeManagementTarget(target);
}
export function managementUrl(base,target){
 const normalized=normalizeManagementTarget(target);if(!normalized)throw new Error('管理页面目标无效');
 const url=new URL(base);url.search='';url.hash='';url.searchParams.set('window','management');url.searchParams.set('section',normalized.section);
 for(const key of ['characterId','accountId','conversationId'])if(normalized[key])url.searchParams.set(key,normalized[key]);
 for(const [key,value] of Object.entries(normalized.settingsTarget??{}))url.searchParams.set(key==='characterId'?'settingsCharacterId':key,value);
 if(normalized.roleSettingsTarget){const role=normalized.roleSettingsTarget;url.searchParams.set('roleSettings','permissions');url.searchParams.set('roleCharacterId',role.characterId);for(const [key,field] of [['tool','roleTool'],['accountId','roleAccountId'],['conversationId','roleConversationId']])if(role[key])url.searchParams.set(field,role[key]);}
 return url.href;
}
