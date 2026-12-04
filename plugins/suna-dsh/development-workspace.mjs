import {createHash} from 'node:crypto';
import path from 'node:path';
import {lstatSync,realpathSync} from 'node:fs';
import {createDelegatedCodingGrant,resolveDelegatedWorkingDirectory} from './development-working-directory.mjs';
import {manualProjectIntent,unquotedProjectText} from './manual-project-intent.mjs';

export const DEVELOPMENT_WORKSPACE_CAPABILITY='development-workspace-v1';
const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};
const denied=()=>fail('TASK_PROJECT_DENIED','DSH 未授予本次任务使用指定工作目录的权限。');
const fingerprint=value=>createHash('sha256').update(value).digest('hex');
const protectedScope=grant=>['role-project-v1','manual-project-v1'].includes(grant?.authority);
const validPath=value=>typeof value==='string'&&path.isAbsolute(value)&&!/[\x00-\x1f\x7f]/u.test(value);
const mayWrite=policy=>['workspace-write','danger-full-access'].includes(policy?.sandbox);

function registeredProjects(input){
  if(!input||!Number.isSafeInteger(input.version)||input.version<0||!Array.isArray(input.entries))denied();
  return input.entries;
}

async function findProject(projects,candidate){
  if(typeof candidate!=='string')denied();
  const exact=projects.find(item=>item.id===candidate||item.root===candidate);
  const names=exact?[]:projects.filter(item=>item.label.normalize('NFC')===candidate.trim().normalize('NFC'));
  if(names.length>1)fail('TASK_PROJECT_AMBIGUOUS','存在同名开发项目，请使用项目标识或绝对路径。');
  const project=exact??names[0];
  if(!project)return;
  if(!developmentWorkspaceCurrent(project))denied();
  const {id:projectId,root,device,inode,grantToken}=project;
  return {projectId,root,device,inode,grantToken};
}

function recentProjectFor(source,recent,registry){
  // A previous result supplies a default directory, never current authority.
  const prior=recent?.grant;
  if(!source.privateDirect||source.quoted||!source.id||!unquotedProjectText(source.text).trim()||!prior||recent.sourceId===source.id||
    !['manual-project-v1','role-project-v1','host-filesystem-v1','host-filesystem-read-v1'].includes(prior.authority)||
    !(recent.status==='delivered'||recent.status==='failed'&&recent.failure==='TASK_DELEGATE_REPORTED_FAILURE')||
    recent.revoked||prior.registryVersion!==undefined&&prior.registryVersion!==registry.version||!developmentWorkspaceCurrent(prior))return;
  if(prior.authority==='role-project-v1')return registry.entries.some(item=>item.id===prior.projectId&&item.root===prior.root&&
    item.device===prior.device&&item.inode===prior.inode&&item.grantToken===prior.grantToken)?prior.projectId:undefined;
  return prior.root;
}

export async function resolveDevelopmentWorkspace({mode='delegated',projectDirectory,registry,source={},recent,inherited,policy}){
  const projects=registeredProjects(registry),labels=projects.map(item=>item.label);
  if(mode==='foreground'){
    if(!source.privateDirect||!source.administrator||!policy)return;
    const matches=projects.filter(item=>manualProjectIntent({text:source.text,directory:item.root,projectLabel:item.label,
      otherProjectLabels:projects.filter(other=>other.id!==item.id).map(other=>other.label)}));
    if(matches.length!==1)return;
    return {...await findProject(projects,matches[0].id),authority:'role-project-v1'};
  }
  if(mode==='revalidate'){
    if(!source.administrator||!developmentWorkspaceCurrent(inherited))denied();
    if(inherited.authority==='role-project-v1'){
      const now=projects.find(item=>item.id===inherited.projectId);
      if(!now||now.root!==inherited.root||now.device!==inherited.device||now.inode!==inherited.inode||now.grantToken!==inherited.grantToken)denied();
    }
    return inherited;
  }
  if(mode!=='delegated'||!source.administrator||!['read-only','workspace-write','danger-full-access'].includes(policy?.sandbox))denied();
  const registeredOrBound=inherited?.authority==='role-project-v1';
  const supplied=projectDirectory!==undefined;
  const previousRoot=!supplied&&!inherited?recentProjectFor(source,recent,registry):undefined;
  const candidate=supplied?projectDirectory:inherited?.projectId??inherited?.root??previousRoot;
  if(candidate===undefined&&!supplied)return;
  if(typeof candidate!=='string'||!candidate)denied();
  const write=mayWrite(policy)&&!source.readOnly;
  let grant=await findProject(projects,candidate),authority=grant?'role-project-v1':undefined;
  if(!grant){
    if(registeredOrBound)denied();
    // Tenant identity remains separate from process policy. A channel group
    // must originate an exact human-admin request for any unregistered scope.
    if(source.group&&(!source.directedGroup||!manualProjectIntent({text:source.text,directory:candidate,exactPathOnly:true,otherProjectLabels:labels})))denied();
    if(!source.privateDirect&&!source.group&&!source.readOnly&&!inherited)denied();
    if(source.privateDirect&&source.quoted&&!manualProjectIntent({text:source.text,directory:candidate}))denied();
    if(!path.isAbsolute(candidate)&&!validPath(policy.workspaceRoot))denied();
    const cwd=path.isAbsolute(candidate)?candidate:path.resolve(policy.workspaceRoot,candidate);
    grant=source.group?await createDelegatedCodingGrant({directory:cwd,authorized:true,operatorApproved:true,dataDir:policy.workspaceRoot}):
      await resolveDelegatedWorkingDirectory(cwd);
    if(!write&&!source.group)authority='host-filesystem-read-v1';
    else if(registry.version>0||source.group||previousRoot||manualProjectIntent({text:source.text,directory:grant.root}))authority='manual-project-v1';
    else authority='host-filesystem-v1';
    if(cwd!==grant.root)grant.requestedDirectory=cwd;
  }
  if(inherited&&!supplied&&(grant.device!==inherited.device||grant.inode!==inherited.inode||grant.grantToken!==inherited.grantToken))denied();
  const text=source.text;
  return {...grant,authority,triggerIds:source.triggerIds,sourceKind:source.group?'group':source.privateDirect?'private':'other',
    ...(authority==='manual-project-v1'&&typeof text==='string'&&text?{intentFingerprint:fingerprint(text),registryVersion:registry.version}:{}),
    ...(source.privateDirect&&protectedScope({authority})&&write&&unquotedProjectText(text).trim()?{networkIntentFingerprint:fingerprint(text)}:{})};
}


export function developmentWorkspaceCurrent(grant){
  if(!validPath(grant?.root)||!/^\d+$/u.test(grant.device??'')||!/^\d+$/u.test(grant.inode??''))return false;
  try{const info=lstatSync(grant.root,{bigint:true});return info.isDirectory()&&realpathSync(grant.root)===grant.root&&
    String(info.dev)===grant.device&&String(info.ino)===grant.inode;}
  catch{return false;}
}
