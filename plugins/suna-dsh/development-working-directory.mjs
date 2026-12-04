import {lstat,realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';

const within=(candidate,root)=>candidate===root||candidate.startsWith(root+path.sep);
const unavailable=()=>Object.assign(new Error('当前任务无权使用指定目录。'),{code:'TASK_PROJECT_DENIED'});
const protectedNames=/^(?:\.git|\.codex|\.dsh|\.data|\.suna(?:-dev)?|\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.config|\.env(?:\..*)?|\.netrc|\.npmrc|\.git-credentials|auth\.json|client-auth|\.?credentials?|\.?secrets?|node_modules|library)$/iu;
const systemRoots=['/Applications','/System','/Library','/bin','/sbin','/usr','/etc','/var','/private/etc','/private/var','/dev','/Volumes'];
function pathAllowed(directory,{home,dataDir,operatorApproved=false}){
  if(typeof directory!=='string'||!path.isAbsolute(directory)||directory!==path.normalize(directory)||directory.endsWith(path.sep)||
    /[\x00-\x1f\x7f]/u.test(directory)||Buffer.byteLength(directory)>4096)return false;
  const components=directory.split(path.sep).filter(Boolean);
  if(components.length<3||components.some(name=>protectedNames.test(name)))return false;
  const dataRoot=path.resolve(dataDir);
  const nestedRuntimeData=within(dataRoot,directory)&&!within(directory,dataRoot);
  const protectedRuntimeData=nestedRuntimeData&&['.suna-dev','.suna','.data'].includes(path.relative(directory,dataRoot).split(path.sep)[0]);
  const homeCollection=/^(?:Desktop|Documents|Downloads|Pictures|Music|Movies|Public|Library)$/iu.test(path.basename(directory));
  return (path.dirname(directory)!==home||operatorApproved&&!homeCollection)&&!within(home,directory)&&
    (!nestedRuntimeData||operatorApproved&&protectedRuntimeData)&&!within(directory,dataRoot)&&
    !systemRoots.some(root=>within(directory,root)||within(root,directory));
}
async function directoryIdentity(directory,options){
  const home=await realpath(homedir());
  const dataDir=await realpath(options.dataDir);
  if(!pathAllowed(directory,{home,dataDir,operatorApproved:options.operatorApproved})||await realpath(directory)!==directory)throw unavailable();
  const stat=await lstat(directory,{bigint:true});
  if(!stat.isDirectory())throw unavailable();
  return {root:directory,device:String(stat.dev),inode:String(stat.ino)};
}
export async function createDelegatedCodingGrant({directory,authorized,dataDir,operatorApproved}){
  if(!authorized||typeof directory!=='string')throw unavailable();
  try{return await directoryIdentity(directory,{dataDir,operatorApproved});}catch{throw unavailable();}
}
export async function validateDelegatedCodingGrant(grant,{dataDir,operatorApproved}){
  try{
    const current=await directoryIdentity(grant.root,{dataDir,operatorApproved});
    if(current.device!==grant.device||current.inode!==grant.inode)throw unavailable();
    return current.root;
  }catch{throw unavailable();}
}

export async function resolveDelegatedWorkingDirectory(directory){
  if(typeof directory!=='string'||!path.isAbsolute(directory)||/[\x00-\x1f\x7f]/u.test(directory))
    throw unavailable();
  try{
    const root=await realpath(directory),stat=await lstat(root,{bigint:true});
    if(!stat.isDirectory())throw unavailable();
    return {root,device:String(stat.dev),inode:String(stat.ino)};
  }catch{throw unavailable();}
}
