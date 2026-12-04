import {createDelegatedCodingGrant,validateDelegatedCodingGrant} from './delegated-coding-grant.mjs';
import {createHash,randomUUID} from 'node:crypto';

const denied=()=>Object.assign(new Error('项目未授权或授权已失效。'),{code:'TASK_PROJECT_DENIED'});
const ambiguous=()=>Object.assign(new Error('存在同名开发项目，请使用项目标识或绝对路径。'),{code:'TASK_PROJECT_AMBIGUOUS'});
const invalid=()=>Object.assign(new Error('开发项目配置无效。'),{code:'INVALID_ARGUMENT'});
const conflict=()=>Object.assign(new Error('开发项目配置已更新，请重新读取。'),{code:'VERSION_CONFLICT'});
const kind='role-development-projects';

export function createRoleDevelopmentProjects({dataDir,character,read,put}){
  function load(characterId){
    character(characterId);
    const entry=read(kind,characterId);
    return {characterId,version:entry?.version??0,projects:entry?.projects??[]};
  }
  async function update(characterId,input){
    if(!input||typeof input!=='object'||Array.isArray(input)||
       !Number.isSafeInteger(input.expectedVersion)||input.expectedVersion<0||
       Object.keys(input).some(key=>!['expectedVersion','projects'].includes(key))||
       !Array.isArray(input.projects))throw invalid();
    const before=load(characterId);
    if(input.expectedVersion!==before.version)throw conflict();
    const projects=[];
    const roots=new Set();
    for(const item of input.projects){
      if(!item||typeof item!=='object'||Array.isArray(item)||
         Object.keys(item).some(key=>!['label','directory'].includes(key))||
         typeof item.label!=='string'||!item.label.trim()||item.label.length>120||/[\x00-\x1f\x7f]/u.test(item.label))throw invalid();
      const identity=await createDelegatedCodingGrant({directory:item.directory,authorized:true,dataDir,operatorApproved:true});
      if(roots.has(identity.root))throw invalid();
      roots.add(identity.root);
      const id='project_'+createHash('sha256').update(identity.root).digest('hex').slice(0,32);
      const previous=before.projects.find(project=>project.id===id&&project.device===identity.device&&project.inode===identity.inode);
      projects.push({id,label:item.label.trim(),...identity,grantToken:previous?.grantToken??randomUUID()});
    }
    if(load(characterId).version!==before.version)throw conflict();
    put(kind,characterId,{projects},before.version||undefined);
    return view(characterId);
  }
  function view(characterId){
    const {projects,...setting}=load(characterId);
    return {...setting,projects:projects.map(({id,label,root})=>({id,label,directory:root}))};
  }
  function options(characterId){
    return load(characterId).projects.map(({id,label})=>({id,label}));
  }
  const configured=characterId=>load(characterId).version>0;
  function current(characterId,grant){
    return load(characterId).projects.some(project=>project.id===grant?.projectId&&project.root===grant.root&&
      project.device===grant.device&&project.inode===grant.inode&&project.grantToken===grant.grantToken);
  }
  async function resolve(characterId,selector,{allowMissing=false}={}){
    if(typeof selector!=='string')throw denied();
    const {projects}=load(characterId);
    const exact=projects.find(item=>selector===item.id||selector===item.root);
    const names=exact?[]:projects.filter(item=>item.label.normalize('NFC')===selector.trim().normalize('NFC'));
    if(names.length>1)throw ambiguous();
    const project=exact??names[0];
    if(!project){
      if(allowMissing)return null;
      throw denied();
    }
    await validateDelegatedCodingGrant(project,{dataDir,operatorApproved:true});
    const {id:projectId,root,device,inode,grantToken}=project;
    const grant={projectId,root,device,inode,grantToken};
    if(!current(characterId,grant))throw denied();
    return grant;
  }
  return {view,options,configured,update,current,resolve,metadata:characterId=>{const {version,projects}=load(characterId);return {version,entries:projects};}};
}
