import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,symlink,realpath} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {resolveRuntimeModelDependencies} from '../src/runtime/runtime-dependencies.mjs';

async function directory(t) {
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-runtime-dependencies-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return root;
}
async function file(name,content='export {};') {
  await mkdir(path.dirname(name),{recursive:true});
  await writeFile(name,content);
}
async function pkg(root,name,{pi=false}={}) {
  await file(path.join(root,'package.json'),JSON.stringify({name,version:'1.0.0',type:'module',main:pi?'dist/index.js':'lib/index.js',exports:pi?{'.':{import:'./dist/index.js'}}:{'.':'./lib/index.js','./package.json':'./package.json'}}));
  await file(path.join(root,pi?'dist/index.js':'lib/index.js'));
  if(name==='@deepseek-ai/dsh')await file(path.join(root,'lib/bin.js'));
  if(pi)for(const relative of ['providers/openai.js','api/openai-completions.js'])await file(path.join(root,'dist',relative));
  return root;
}
async function link(source,target) {
  await mkdir(path.dirname(target),{recursive:true});
  await symlink(path.relative(path.dirname(target),source),target,'dir');
}
const packageAt=(root,name)=>path.join(root,'node_modules',name);
async function hoisted(t) {
  const root=await directory(t);
  const dsh=await pkg(packageAt(root,'@deepseek-ai/dsh'),'@deepseek-ai/dsh');
  const base=await pkg(packageAt(root,'@deepseek-ai/dsh-base'),'@deepseek-ai/dsh-base');
  const adapter=await pkg(packageAt(root,'@deepseek-ai/dsh-llm-pi-ai'),'@deepseek-ai/dsh-llm-pi-ai');
  const pi=await pkg(packageAt(root,'@earendil-works/pi-ai'),'@earendil-works/pi-ai',{pi:true});
  return {root,dsh,base,adapter,pi};
}
const expected=({adapter,pi})=>({adapterPath:path.join(adapter,'lib/index.js'),piDist:path.join(pi,'dist')});

test('runtime model dependencies resolve an npm hoisted installation without a pnpm store',async t=>{
  const tree=await hoisted(t);
  assert.deepEqual(await resolveRuntimeModelDependencies(tree.root),expected(tree));
});

test('nested npm dependencies use the DSH base adapter and its own pi-ai version',async t=>{
  const tree=await hoisted(t);
  const base=await pkg(packageAt(tree.dsh,'@deepseek-ai/dsh-base'),'@deepseek-ai/dsh-base');
  const adapter=await pkg(packageAt(base,'@deepseek-ai/dsh-llm-pi-ai'),'@deepseek-ai/dsh-llm-pi-ai');
  const pi=await pkg(packageAt(adapter,'@earendil-works/pi-ai'),'@earendil-works/pi-ai',{pi:true});
  assert.deepEqual(await resolveRuntimeModelDependencies(tree.root),expected({adapter,pi}));
});

test('pnpm relative symlinks resolve the installed dependency chain instead of another store version',async t=>{
  const root=await directory(t),store=path.join(root,'node_modules/.pnpm');
  const dsh=await pkg(packageAt(path.join(store,'dsh@2'),'@deepseek-ai/dsh'),'@deepseek-ai/dsh');
  const base=await pkg(packageAt(path.join(store,'base@2'),'@deepseek-ai/dsh-base'),'@deepseek-ai/dsh-base');
  const adapter=await pkg(packageAt(path.join(store,'adapter@2'),'@deepseek-ai/dsh-llm-pi-ai'),'@deepseek-ai/dsh-llm-pi-ai');
  const pi=await pkg(packageAt(path.join(store,'pi@2'),'@earendil-works/pi-ai'),'@earendil-works/pi-ai',{pi:true});
  await pkg(packageAt(path.join(store,'@deepseek-ai+dsh-llm-pi-ai@1'),'@deepseek-ai/dsh-llm-pi-ai'),'@deepseek-ai/dsh-llm-pi-ai');
  await link(dsh,packageAt(root,'@deepseek-ai/dsh'));
  await link(base,path.resolve(dsh,'../../@deepseek-ai/dsh-base'));
  await link(adapter,path.resolve(base,'../../@deepseek-ai/dsh-llm-pi-ai'));
  await link(pi,path.resolve(adapter,'../../@earendil-works/pi-ai'));
  assert.deepEqual(await resolveRuntimeModelDependencies(root),expected({adapter,pi}));
});

test('missing adapter is rejected rather than falling back to an unrelated runtime',async t=>{
  const tree=await hoisted(t);await rm(tree.adapter,{recursive:true});
  await assert.rejects(resolveRuntimeModelDependencies(tree.root));
});

test('missing pi-ai or required adapter API files fails before runtime activation',async t=>{
  const missing=await hoisted(t);await rm(missing.pi,{recursive:true});
  await assert.rejects(resolveRuntimeModelDependencies(missing.root));
  for(const relative of ['providers/openai.js','api/openai-completions.js']){
    const tree=await hoisted(t);await rm(path.join(tree.pi,'dist',relative));
    await assert.rejects(resolveRuntimeModelDependencies(tree.root));
  }
  const broken=await hoisted(t);await rm(path.join(broken.adapter,'lib/index.js'));
  await assert.rejects(resolveRuntimeModelDependencies(broken.root));
});

test('external dependency symlinks and ancestor node_modules cannot provide a runtime dependency',async t=>{
  const outside=await directory(t);
  const adapter=await pkg(packageAt(outside,'@deepseek-ai/dsh-llm-pi-ai'),'@deepseek-ai/dsh-llm-pi-ai');
  const pi=await pkg(packageAt(outside,'@earendil-works/pi-ai'),'@earendil-works/pi-ai',{pi:true});
  for(const dependency of ['adapter','pi']){
    const tree=await hoisted(t),target=tree[dependency];await rm(target,{recursive:true});
    await link(dependency==='adapter'?adapter:pi,target);
    await assert.rejects(resolveRuntimeModelDependencies(tree.root));
  }
  const root=path.join(outside,'runtime');
  await pkg(packageAt(root,'@deepseek-ai/dsh'),'@deepseek-ai/dsh');
  await pkg(packageAt(root,'@deepseek-ai/dsh-base'),'@deepseek-ai/dsh-base');
  await assert.rejects(resolveRuntimeModelDependencies(root));
});

test('a package impersonating pi-ai is rejected even when expected files exist',async t=>{
  const tree=await hoisted(t);
  await pkg(tree.pi,'unrelated-package',{pi:true});
  await assert.rejects(resolveRuntimeModelDependencies(tree.root));
});
