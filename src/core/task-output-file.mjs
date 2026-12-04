// A child process pins its cwd before inspecting a task-owned output. The task
// may rename directories while it runs, so an absolute pathname is insufficient.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {lstat, mkdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {copyVerifiedAttachment} from './verified-attachment-copy.mjs';
import {verifiedAttachmentBytes, imageSignature} from './composer-attachments.mjs';

const here=fileURLToPath(import.meta.url), execute=promisify(execFile);
const safe=name=>typeof name==='string'&&name.length>0&&name.length<=255&&!name.startsWith('.')&&!/[\\/\x00-\x1f\x7f]/u.test(name);
const invalid=()=>Object.assign(new Error('请提供任务工作区根目录中的普通文件；文件须在交付前保持不变。'),{code:'TASK_OUTPUT_INVALID'});
export async function taskOutputReader(workspace,signal){
  await mkdir(workspace,{recursive:true,mode:0o700});
  const bound=await lstat(workspace,{bigint:true});
  if(!bound.isDirectory())throw invalid();
  return async(name,expectedHash,{includeImages=false,destination}={})=>{
    if(!safe(name))throw invalid();
    try{
      const {stdout}=await execute(process.execPath,[here,name,String(bound.dev),String(bound.ino),expectedHash??'',includeImages?'media':'file',destination??''],{
        cwd:workspace,env:{},signal,encoding:'buffer',maxBuffer:expectedHash&&!destination?Number.MAX_SAFE_INTEGER:4096,windowsHide:true,
      });
      if(expectedHash)return destination?JSON.parse(stdout):stdout;
      const {size,sha256,image}=JSON.parse(stdout);
      if(image&&!includeImages)throw Object.assign(new Error('图片原件请与项目一起打包为 ZIP；独立图片结果请使用图片工具。'),{code:'TASK_OUTPUT_IMAGE'});
      return {name,size,sha256,...(image?{image:true}:{})};
    }catch(error){signal.throwIfAborted();if(error.code==='TASK_OUTPUT_IMAGE')throw error;throw invalid();}
  };
}

if(process.argv[1]===here){
  const [name,dev,ino,expectedHash,,destination]=process.argv.slice(2);
  try{
    const dir=await lstat('.',{bigint:true});
    if(!safe(name)||String(dir.dev)!==dev||String(dir.ino)!==ino)throw invalid();
    if(expectedHash&&!destination){
      const bytes=await verifiedAttachmentBytes(name,Number.MAX_SAFE_INTEGER,expectedHash);
      try{await new Promise((resolve,reject)=>process.stdout.write(bytes,e=>e?reject(e):resolve()));}finally{bytes.fill(0);}
    }else{
      const {size,sha256,header}=await copyVerifiedAttachment(name,{destination,expected:expectedHash});
      if(!size)throw invalid();
      process.stdout.write(JSON.stringify({size,sha256,image:imageSignature(header)}));
    }
  }catch{process.exitCode=1;}
}
