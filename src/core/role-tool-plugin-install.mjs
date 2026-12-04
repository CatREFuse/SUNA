import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import path from 'node:path';

const MAX_ARCHIVE_BYTES=8*1024*1024;
const archiveInvalid=()=>Object.assign(new Error('工具包须为当前角色工作区内的 .zip 文件'),{code:'ROLE_TOOL_ARCHIVE_INVALID'});
const sameFile=(a,b)=>['dev','ino','size','mtimeNs','ctimeNs','nlink'].every(key=>a[key]===b[key]);
export const ROLE_TOOL_MANAGER='suna_manage_tool_plugin';

export const roleToolManagerDefinition=Object.freeze({
  name:ROLE_TOOL_MANAGER,
  description:'安装和管理自己角色的工具插件。install 读取本角色工作区的相对 .zip 路径。enable 可在启用时提供插件配置。list 显示本角色已有插件，disable 停用，remove 移除。新启用的工具可在下一轮调用。',
  parameters:{
    type:'object',
    properties:{
      action:{type:'string',enum:['list','install','enable','disable','remove']},
      archive:{type:'string',description:'install 使用的当前角色工作区相对路径'},
      plugin_id:{type:'string',description:'enable、disable 或 remove 使用的已安装插件 ID'},
      config:{type:'object',description:'enable 使用的插件配置'},
    },
    required:['action'],
    additionalProperties:false,
  },
  terminate:false,
});

export async function readRoleToolArchive(workspace,relative,{signal,assertCurrent}){
  if(typeof relative!=='string'||relative.length>1024||!relative.endsWith('.zip')||
    relative.includes('\\')||relative.includes('\0')||relative.split('/').some(part=>!part||part==='.'||part==='..')){
    throw archiveInvalid();
  }
  const parent=await realpath(path.dirname(workspace));
  const root=path.join(parent,path.basename(workspace)),file=path.join(root,relative);
  const check=()=>{signal.throwIfAborted();assertCurrent();};
  const namedStat=async()=>{
    if(await realpath(root)!==root||await realpath(file)!==file)throw archiveInvalid();
    return lstat(file,{bigint:true});
  };
  let handle;
  try{
    check();
    const named=await namedStat();
    if(!named.isFile()||named.nlink!==1n||named.size<1n||named.size>BigInt(MAX_ARCHIVE_BYTES))throw archiveInvalid();
    handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const before=await handle.stat({bigint:true});
    if(!sameFile(before,named)||!sameFile(before,await namedStat()))throw archiveInvalid();
    const archive=Buffer.alloc(Number(before.size));
    try{
      let offset=0;
      while(offset<archive.byteLength){
        check();
        const {bytesRead}=await handle.read(archive,offset,archive.byteLength-offset,offset);
        if(!bytesRead)throw archiveInvalid();
        offset+=bytesRead;
      }
      if(!sameFile(before,await handle.stat({bigint:true}))||!sameFile(before,await namedStat()))throw archiveInvalid();
      check();
      return archive;
    }catch(error){
      archive.fill(0);
      throw error;
    }
  }catch(error){
    if(['ENOENT','ENOTDIR','EISDIR','ELOOP','EPERM','EACCES'].includes(error.code))throw archiveInvalid();
    throw error;
  }finally{
    await handle?.close();
  }
}

export async function manageRoleToolPlugin(service,{workspace,characterId,signal,assertCurrent},args){
  signal.throwIfAborted();
  assertCurrent();
  const invalid=()=>Object.assign(new Error('工具插件管理参数无效'),{code:'ROLE_TOOL_INPUT_INVALID'});
  if(!args||typeof args!=='object'||Array.isArray(args))throw invalid();
  const {action,archive,plugin_id:pluginId,config}=args;
  const fields={list:['action'],install:['action','archive'],enable:['action','plugin_id','config'],
    disable:['action','plugin_id'],remove:['action','plugin_id']};
  if(!Object.hasOwn(fields,action)||Object.keys(args).some(key=>!fields[action].includes(key)))throw invalid();
  const actor={characterId,signal,assertCurrent};
  if(action==='list')return service.list(actor);
  if(action==='install'){
    const bytes=await readRoleToolArchive(workspace,archive,actor);
    try{return await service.install({...actor,archive:bytes});}
    catch(error){
      if(!error.code&&/^PLUGIN_ARCHIVE_[A-Z_]+$/.test(error.message))throw archiveInvalid();
      throw error;
    }finally{bytes.fill(0);}
  }
  if(typeof pluginId!=='string'||!/^suna-[a-z0-9-]{1,58}$/.test(pluginId)||
    config!==undefined&&(!config||typeof config!=='object'||Array.isArray(config)))throw invalid();
  return service[action]({...actor,pluginId,...(config===undefined?{}:{config})});
}
