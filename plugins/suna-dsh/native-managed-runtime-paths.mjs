import {realpathSync} from 'node:fs';
import path from 'node:path';

function managedRuntimePaths(){
  try{
    if(!path.isAbsolute(process.env.DSH_HOME??''))return [];
    const home=realpathSync(process.env.DSH_HOME);
    if(path.basename(home)!=='dsh-home')return [];
    const runtime=path.dirname(home),data=path.dirname(runtime);
    return [home,path.join(runtime,'client-auth'),path.join(data,'codex-delegated-jobs'),path.join(data,'codex-image-jobs')];
  }catch{return [];}
}
export const protectedRuntimePaths=managedRuntimePaths();
export const isProtectedRuntimePath=filename=>protectedRuntimePaths.some(root=>filename===root||filename.startsWith(root+path.sep));
