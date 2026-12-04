import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp,mkdir,link,symlink,writeFile,rename,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {taskOutputReader} from '../src/core/task-output-file.mjs';

test('a delegated project file is bound to its original directory and bytes',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'suna-output-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const workspace=path.join(root,'work'),reader=await taskOutputReader(workspace,new AbortController().signal);
  const file=path.join(workspace,'project.zip'),bytes=Buffer.from([80,75,3,4,0,254,255]);
  await writeFile(file,bytes);
  const receipt=await reader('project.zip');
  assert.deepEqual(receipt,{name:'project.zip',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});
  assert.deepEqual(await reader('project.zip',receipt.sha256),bytes);
  await writeFile(file,'different');
  await assert.rejects(reader('project.zip',receipt.sha256),{code:'TASK_OUTPUT_INVALID'});
  await rename(workspace,path.join(root,'old'));
  await mkdir(workspace);await writeFile(file,bytes);
  await assert.rejects(reader('project.zip',receipt.sha256),{code:'TASK_OUTPUT_INVALID'});
});

test('only non-hidden task files are eligible as ordinary file attachments',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'suna-output-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const workspace=path.join(root,'work'),reader=await taskOutputReader(workspace,new AbortController().signal);
  const original=path.join(root,'other.txt');await writeFile(original,'other file');
  await symlink(original,path.join(workspace,'symbolic'));await link(original,path.join(workspace,'linked'));
  await writeFile(path.join(workspace,'disguised.bin'),Buffer.from('89504e470d0a1a0a','hex'));
  for(const name of ['../other.txt','.config','symbolic','linked'])
    await assert.rejects(reader(name),{code:'TASK_OUTPUT_INVALID'});
  await assert.rejects(reader('disguised.bin'),{code:'TASK_OUTPUT_IMAGE'});
});
