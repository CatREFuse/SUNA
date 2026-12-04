import {mkdir,readFile,writeFile,cp,rm,rename,lstat,readdir} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {NAPCAT_ISOLATION_LOADER,napcatRuntimeInventory,validateNapcatRuntime} from '../src/plugins/napcat-managed.mjs';
const execute=promisify(execFile),root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
// Explicit software-only roots: no account directory, loader, credentials, configuration,
// cache, log, plugin installation or user home from an existing account is copied.
const qqContents=['Frameworks','Info.plist','Library','MacOS','PkgInfo','PlugIns','Resources','_CodeSignature'];
const shellRoots=['napcat.mjs','package.json','qqnt.json','conout-wiJ7YKRd.js','native','node_modules','static','worker'];
export async function prepareNapcatRuntime({qqApp='/Applications/QQ.app',napcatSource,output=path.join(root,'runtime/napcat'),sign=true}={}){
 if(process.platform!=='darwin')throw new Error('NAPCAT_PLATFORM_UNSUPPORTED');if(!napcatSource)throw new Error('NAPCAT_SOFTWARE_SOURCE_REQUIRED');
 if(!path.resolve(output).startsWith(root+path.sep))throw new Error('NAPCAT_OUTPUT_OUTSIDE_PROJECT');
 const stage=output+'.preparing';try{await lstat(output);throw new Error('NAPCAT_RUNTIME_ALREADY_PREPARED');}catch(error){if(error.code!=='ENOENT')throw error;}
 await mkdir(path.dirname(stage),{recursive:true});await rm(stage,{recursive:true,force:true});await mkdir(path.join(stage,'QQ.app/Contents'),{recursive:true});await mkdir(path.join(stage,'shell'));
 try{
  for(const name of qqContents)await cp(path.join(qqApp,'Contents',name),path.join(stage,'QQ.app/Contents',name),{recursive:true,verbatimSymlinks:true,filter:file=>!path.basename(file).startsWith('._')});
  for(const name of shellRoots){const source=path.join(napcatSource,name);if((await lstat(source)).isSymbolicLink())throw new Error('NAPCAT_SOFTWARE_ROOT_LINK');await cp(source,path.join(stage,'shell',name),{recursive:true,verbatimSymlinks:true,filter:file=>!path.basename(file).startsWith('._')});}
  const moduleFile=path.join(stage,'shell/napcat.mjs'),before=await readFile(moduleFile,'utf8');
  const patches=[
   ['if (process.env.SUNABOT_QQ_DATA_DIR) return process.env.SUNABOT_QQ_DATA_DIR;', 'if (!process.env.SUNA_QQ_DATA_DIR) throw new Error("SUNA_QQ_DATA_DIR_REQUIRED"); return process.env.SUNA_QQ_DATA_DIR;'],
   ['if (process.env.SUNABOT_QQ_DATA_DIR) return [process.env.SUNABOT_QQ_DATA_DIR, xe.join(process.env.SUNABOT_QQ_DATA_DIR, "global")];', 'if (!process.env.SUNA_QQ_DATA_DIR) throw new Error("SUNA_QQ_DATA_DIR_REQUIRED"); return [process.env.SUNA_QQ_DATA_DIR, xe.join(process.env.SUNA_QQ_DATA_DIR, "global")];'],
   ['process.env.SUNABOT_QQ_HOSTNAME', 'process.env.SUNA_QQ_HOSTNAME']
  ];let source=before;
  for(const [old,replacement] of patches){if(source.split(old).length!==2)throw new Error('NAPCAT_ISOLATION_PATCH_NOT_EXACT');source=source.replace(old,replacement);}
  if(source.includes('SUNABOT_')||source.includes('/Users/'))throw new Error('NAPCAT_SOURCE_HAS_EXTERNAL_DEPENDENCY');await writeFile(moduleFile,source);
  const appDir=path.join(stage,'QQ.app/Contents/Resources/app'),pkg=JSON.parse(await readFile(path.join(appDir,'package.json'),'utf8'));pkg.main='suna-loader.cjs';await writeFile(path.join(appDir,'package.json'),JSON.stringify(pkg,null,2));await writeFile(path.join(appDir,'suna-loader.cjs'),NAPCAT_ISOLATION_LOADER);
  await execute('/usr/libexec/PlistBuddy',['-c','Set :CFBundleIdentifier app.sandbook.napcat.runtime',path.join(stage,'QQ.app/Contents/Info.plist')]);
  if(sign)await execute('/usr/bin/codesign',['--force','--deep','--sign','-',path.join(stage,'QQ.app')],{maxBuffer:1024*1024});
  const files=await napcatRuntimeInventory(stage),manifest={schemaVersion:1,isolationVersion:1,platform:'darwin',arch:process.arch,qqVersion:pkg.version,napcatVersion:'software-snapshot-'+createHash('sha256').update(before).digest('hex').slice(0,12),preparedAt:new Date().toISOString(),source:{qq:'installed QQ application software',napcat:'allowlisted NapCat software only',napcatSha256:createHash('sha256').update(before).digest('hex')},patches:patches.map(([from,to])=>({from,to})),signing:sign?'ad-hoc':'unsigned',files};
  await writeFile(path.join(stage,'manifest.json'),JSON.stringify(manifest,null,2));await validateNapcatRuntime(stage);await rename(stage,output);return {directory:output,qqVersion:pkg.version,files:Object.keys(files).length,bytes:Object.values(files).reduce((sum,file)=>sum+(file.size??0),0),signing:manifest.signing};
 }catch(error){await rm(stage,{recursive:true,force:true});throw error;}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args=process.argv.slice(2),options={};for(let i=0;i<args.length;i+=2){const key={'--qq-app':'qqApp','--napcat-source':'napcatSource','--output':'output'}[args[i]];if(!key||!args[i+1])throw new Error('Usage: --napcat-source SOFTWARE_DIRECTORY [--qq-app QQ_APP] [--output PROJECT_RUNTIME_DIRECTORY]');options[key]=args[i+1];}console.log(JSON.stringify(await prepareNapcatRuntime(options)));
}
