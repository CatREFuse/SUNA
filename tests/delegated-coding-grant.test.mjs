import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,realpath,rename,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createDelegatedCodingGrant,resolveDelegatedWorkingDirectory,validateDelegatedCodingGrant} from '../src/core/delegated-coding-grant.mjs';

test('a trusted directory grant uses the selected identity and rejects protected or replaced roots',async t=>{
  const root=await realpath(await mkdtemp(path.join(tmpdir(),'suna-coding-grant-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const dataDir=path.join(root,'book'),project=path.join(root,'project'),alternate=path.join(root,'other');
  await Promise.all([dataDir,project,alternate].map(value=>mkdir(value)));
  const input={directory:project,authorized:true,dataDir};
  const grant=await createDelegatedCodingGrant(input);
  assert.equal(await validateDelegatedCodingGrant(grant,{dataDir}),project);
  assert.equal((await createDelegatedCodingGrant({...input,directory:alternate})).root,alternate);
  await assert.rejects(createDelegatedCodingGrant({...input,authorized:false}),{code:'TASK_PROJECT_DENIED'});
  const alias=path.join(root,'alias');await symlink(project,alias);
  for(const destination of [root,dataDir,alias]){
    await assert.rejects(createDelegatedCodingGrant({...input,directory:destination}),
      {code:'TASK_PROJECT_DENIED'});
  }
  await rename(project,path.join(root,'previous'));await mkdir(project);
  await assert.rejects(validateDelegatedCodingGrant(grant,{dataDir}),{code:'TASK_PROJECT_DENIED'});
});


test('host-authorized working directory accepts canonical aliases and has no protected path list',async t=>{
  const root=await realpath(await mkdtemp(path.join(tmpdir(),'suna-host-cwd-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const directory=path.join(root,'.codex'),alias=path.join(root,'alias');
  await mkdir(directory);await symlink(directory,alias);
  assert.equal((await resolveDelegatedWorkingDirectory(alias)).root,directory);
  assert.equal((await resolveDelegatedWorkingDirectory('/')).root,'/');
  await assert.rejects(resolveDelegatedWorkingDirectory('relative'),{code:'TASK_PROJECT_DENIED'});
});
