import {mkdtemp,realpath,rm} from 'node:fs/promises';
import path from 'node:path';
import {materializeDevelopmentTools,resolveScopedDevelopmentEnvironment} from './toolchain.mjs';

const installed=new WeakMap();

async function prepare({workspace,temporaryRoot,environment,nodePath}){
  const [project,root]=await Promise.all([realpath(workspace),realpath(temporaryRoot)]);
  const directory=await mkdtemp(path.join(root,'foreground-tools-'));
  const toolDirectory=path.join(directory,'bin');
  try{
    const tools=await resolveScopedDevelopmentEnvironment({project,toolDirectory,nodePath,
      runtimeDir:path.dirname(path.dirname(nodePath)),...(environment!==process.env?{shellPath:environment.PATH??''}:{})});
    await materializeDevelopmentTools(tools,toolDirectory);
    const projection={PATH:[toolDirectory,...tools.pathEntries].join(path.delimiter)};
    for(const [key,value] of Object.entries(tools.shellEnv)){
      if(/^npm_config_(?:userconfig|globalconfig)$/iu.test(key))projection[key]=value;
    }
    const previous=Object.fromEntries(Object.keys(projection).map(key=>[key,environment[key]]));
    Object.assign(environment,projection);
    return async()=>{
      for(const [key,value] of Object.entries(previous)){
        if(environment[key]!==projection[key])continue;
        if(value===undefined)delete environment[key];
        else environment[key]=value;
      }
      await rm(directory,{recursive:true,force:true});
    };
  }catch(error){
    await rm(directory,{recursive:true,force:true});
    throw error;
  }
}

// A managed DSH process may retain overlapping Cordis contexts during plugin
// reload. Share one host-only PATH projection until its last context exits.
export async function installOfficialDevelopmentEnvironment(ctx,
  {workspace,temporaryRoot,environment=process.env,nodePath=process.execPath}){
  let entry=installed.get(environment);
  if(!entry){
    entry={refs:0,ready:prepare({workspace,temporaryRoot,environment,nodePath})};
    installed.set(environment,entry);
  }
  entry.refs++;
  try{await entry.ready;}
  catch(error){
    if(installed.get(environment)===entry)installed.delete(environment);
    throw error;
  }
  let disposed=false;
  ctx.on('dispose',async()=>{
    if(disposed)return;
    disposed=true;
    if(--entry.refs!==0)return;
    installed.delete(environment);
    const cleanup=await entry.ready;
    await cleanup();
  });
}
