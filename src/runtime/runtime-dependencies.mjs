import {createRequire} from 'node:module';
import {realpath,readFile,stat} from 'node:fs/promises';
import path from 'node:path';

// Resolve the dependency graph used by this distribution, not a package-manager
// store layout or whichever adapter version happens to appear first on disk.
export async function resolveRuntimeModelDependencies(runtimeDir){
 const root=await realpath(runtimeDir);
 async function owned(file){
  const resolved=await realpath(file),relative=path.relative(root,resolved);
  if(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))throw Error('模型适配器依赖不在当前 DSH 安装目录内');
  return resolved;
 }
 try{
  const cli=await owned(path.join(root,'node_modules/@deepseek-ai/dsh/lib/bin.js'));
  const base=await owned(createRequire(cli).resolve('@deepseek-ai/dsh-base/package.json'));
  const adapterManifest=await owned(createRequire(base).resolve('@deepseek-ai/dsh-llm-pi-ai/package.json'));
  const adapterPath=await owned(createRequire(base).resolve('@deepseek-ai/dsh-llm-pi-ai'));
  // pi-ai exposes import-only entry points, so require.resolve cannot resolve
  // them. Use Node's dependency search paths and verify its package identity.
  let piRoot;
  for(const directory of createRequire(adapterManifest).resolve.paths('@earendil-works/pi-ai')||[]){
   const candidate=path.join(directory,'@earendil-works/pi-ai');
   try{await stat(candidate);}catch(error){if(error.code==='ENOENT')continue;throw error;}
   piRoot=await owned(candidate);
   if(JSON.parse(await readFile(path.join(piRoot,'package.json'),'utf8')).name!=='@earendil-works/pi-ai')throw Error('DSH 模型依赖包标识无效');
   break;
  }
  if(!piRoot)throw Error('缺少 pi-ai 模型依赖');
  const piDist=path.join(piRoot,'dist');
  await owned(path.join(piDist,'providers/openai.js'));
  await owned(path.join(piDist,'api/openai-completions.js'));
  return {adapterPath,piDist};
 }catch(error){throw new Error(`当前 DSH 模型适配器不完整或不兼容，请重新安装运行时（${error.code||error.message}）`,{cause:error});}
}
