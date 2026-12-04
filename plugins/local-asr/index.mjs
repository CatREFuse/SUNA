import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {access} from 'node:fs/promises';
import {release} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const run=promisify(execFile);
const supportedLanguages=new Set(['zh','en','ja']);
const resultCodes={
  unavailable:new Set(['ASR_PLATFORM_UNAVAILABLE','ASR_LANGUAGE_UNAVAILABLE','ASR_LANGUAGE_ASSET_UNAVAILABLE']),
  failed:new Set(['ASR_INVALID_ARGUMENTS','ASR_AUDIO_UNREADABLE','ASR_TRANSCRIPTION_FAILED']),
};
const executableName=`suna-local-asr-${process.arch}`;
const executableCandidates=[
  fileURLToPath(new URL(`./bin/${executableName}`,import.meta.url)),
  fileURLToPath(new URL(`../../.cache/native/${executableName}`,import.meta.url)),
];
let queued=Promise.resolve();

async function transcribe(filePath,language,signal){
  if(signal?.aborted)return {status:'failed',code:'ASR_CANCELLED'};
  if(process.platform!=='darwin'||parseInt(release(),10)<25){
    return {status:'unavailable',code:'ASR_PLATFORM_UNAVAILABLE'};
  }
  let executable;
  for(const candidate of executableCandidates){
    if(await access(candidate,constants.X_OK).then(()=>true,()=>false)){
      executable=candidate;
      break;
    }
  }
  if(!executable)return {status:'unavailable',code:'ASR_HELPER_UNAVAILABLE'};

  try{
    const {stdout}=await run(executable,[language,filePath],{signal});
    const result=JSON.parse(stdout);
    if(result.status==='completed'&&typeof result.text==='string'&&result.text.trim()&&result.language===language){
      return {status:'completed',text:result.text.trim(),language};
    }
    if(result.status==='empty'&&result.language===language)return {status:'empty',language};
    if(resultCodes[result.status]?.has(result.code))return {status:result.status,code:result.code};
    return {status:'failed',code:'ASR_INVALID_RESULT'};
  }catch(error){
    return {status:'failed',code:signal?.aborted||error.code==='ABORT_ERR'?'ASR_CANCELLED':'ASR_HELPER_FAILED'};
  }
}

export function transcribeLocalAudio(filePath,{language='zh',signal}={}){
  if(!supportedLanguages.has(language))return Promise.resolve({status:'unavailable',code:'ASR_LANGUAGE_UNAVAILABLE'});
  if(typeof filePath!=='string'||!path.isAbsolute(filePath)||filePath.includes('\0')){
    return Promise.resolve({status:'failed',code:'ASR_INVALID_ARGUMENTS'});
  }

  // Let one child at a time use Apple's shared speech service and install language assets.
  const request=queued.then(()=>transcribe(filePath,language,signal));
  queued=request.catch(()=>{});
  return request;
}
