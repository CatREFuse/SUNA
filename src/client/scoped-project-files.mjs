import {lstat,opendir} from 'node:fs/promises';
import path from 'node:path';

const privateDirectory=/^(?:\.git|\.data|\.suna(?:-dev)?|\.dsh|\.codex|\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.config|client-auth|credentials?|secrets?)$/iu;

// The OS sandbox follows symlinks. A hard link can appear to be in the
// project while aliasing an unrelated host file, so reject existing aliases.
export async function assertNoProjectHardLinks(directory,check){
  const pending=[directory],existingGit=[];
  while(pending.length)for await(const entry of await opendir(pending.pop())){
    check();
    const file=path.join(entry.parentPath,entry.name);
    if(/^\.git$/iu.test(entry.name)){existingGit.push({file,symlink:entry.isSymbolicLink()});continue;}
    if(privateDirectory.test(entry.name)||entry.isSymbolicLink())continue;
    const info=await lstat(file);
    if(info.isDirectory())pending.push(file);
    else if(info.isFile()&&info.nlink!==1)
      throw Object.assign(new Error('项目中的硬链接需要移除后再运行'),{code:'DEVELOPMENT_PROJECT_HARDLINK'});
  }
  return existingGit;
}
