import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,rename,rm,stat} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {promisify} from 'node:util';

const run=promisify(execFile);
const root=fileURLToPath(new URL('../',import.meta.url));
const source=path.join(root,'plugins/local-asr/suna-local-asr.swift');

export async function buildLocalAsr({arch=process.arch}={}){
  if(process.platform!=='darwin')return {skipped:true,reason:'macOS build host required'};
  const target={arm64:'arm64',x64:'x86_64'}[arch];
  if(!target)throw new Error('Unsupported macOS ASR architecture: '+arch);
  const {stdout:sdk}=await run('/usr/bin/xcrun',['--sdk','macosx','--show-sdk-version']);
  if(parseInt(sdk,10)<26)return {skipped:true,reason:'macOS 26 SDK or newer required'};

  const output=path.join(root,'.cache/native',`suna-local-asr-${arch}`);
  const built=await stat(output).catch(error=>{
    if(error.code==='ENOENT')return null;
    throw error;
  });
  const sourceInfo=await stat(source);
  const scriptInfo=await stat(fileURLToPath(import.meta.url));
  if(built?.isFile()&&built.mtimeMs>=Math.max(sourceInfo.mtimeMs,scriptInfo.mtimeMs))return {output};

  await mkdir(path.dirname(output),{recursive:true});
  const temporary=output+'.'+randomUUID();
  try{
    await run('/usr/bin/xcrun',[
      '--sdk','macosx','swiftc','-parse-as-library','-swift-version','6','-O',
      '-target',`${target}-apple-macosx13.0`,source,'-o',temporary,
    ]);
    await run('/usr/bin/codesign',['--force','--sign','-','--identifier','app.sandbook.local-asr',temporary]);
    await rename(temporary,output);
  }finally{
    await rm(temporary,{force:true});
  }
  return {output};
}

if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  const result=await buildLocalAsr();
  if(result.skipped)console.error(result.reason);
  else console.log(result.output);
  if(result.skipped)process.exitCode=1;
}
