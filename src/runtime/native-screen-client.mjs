import {randomUUID} from 'node:crypto';

export const MAX_NATIVE_SCREEN_BYTES=8*1024*1024;
export const MAX_NATIVE_SCREEN_SIDE=4096;
export const MAX_NATIVE_SCREEN_IMAGES=16;
export const MAX_NATIVE_SCREEN_TOTAL_BYTES=24*1024*1024;
const fields=['runId','characterId','conversationId','triggerId','provider','model'];
const text=value=>typeof value==='string'&&Boolean(value.trim())&&value.length<=512&&!/[\u0000-\u001f\u007f]/.test(value);
const pairKey=value=>JSON.stringify([value.characterId,value.conversationId]);
const failure=(code,reason)=>Object.assign(new Error(code==='permission.denied'?'此角色与会话当前不允许屏幕读取':code==='run.cancelled'?'本次屏幕读取已取消或结束':code==='tool.disabled'?'原生屏幕读取服务未启用':'当前无法读取显示器画面'),{code,reason});
const unavailable=reason=>failure('capture.unavailable',reason);
const safeReasons=new Set(['permission.required','context.invalid','context.changed','context.invalid_signal','grant.invalid','grant.missing','grant.changed','grant.revoked','system.permission_denied','system.permission_required','system.permission_unavailable','display.unavailable','display.changed','source.ambiguous','source.not_found','image.empty','image.invalid','image.aspect_mismatch','image.resize_unavailable','image.resize_invalid','image.encoding_unavailable','image.encoding_invalid','image.encoding_mismatch','image.too_large','caller.cancelled','capture.timeout','run.released','host.capacity','host.closed','host.failed']);
function bindingFor(input){
  if(input?.permissionGranted!==true)throw failure('permission.denied','permission.required');
  if(!fields.every(field=>text(input[field])))throw unavailable('context.invalid');
  if(!Number.isSafeInteger(input.grantRevision)||input.grantRevision<0)throw failure('permission.denied','grant.invalid');
  return Object.freeze({permissionGranted:true,...Object.fromEntries(fields.map(field=>[field,input[field]])),grantRevision:input.grantRevision});
}
function sameAspect(value,reference){return Math.abs(value.width*reference.height-value.height*reference.width)<=2*Math.max(reference.width,reference.height)}
function isoTimestamp(value){
  if(typeof value!=='string'||value.length>64)return false;
  const match=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(value);
  if(!match||!Number.isFinite(Date.parse(value)))return false;
  const [year,month,day,hour,minute,second]=match.slice(1,7).map(Number),zoneHour=Number(match[8]??0),zoneMinute=Number(match[9]??0);
  const days=[31,year%4===0&&(year%100!==0||year%400===0)?29:28,31,30,31,30,31,31,30,31,30,31];
  return month>=1&&month<=12&&day>=1&&day<=days[month-1]&&hour<24&&minute<60&&second<60&&zoneHour<24&&zoneMinute<60;
}
function pngSize(bytes){
  if(bytes.length<57||!bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))throw unavailable('image.encoding_invalid');
  let offset=8,first=true,idat=false,ended=false,size;
  while(offset+12<=bytes.length){
    const length=bytes.readUInt32BE(offset),type=bytes.toString('ascii',offset+4,offset+8),end=offset+12+length;
    if(end>bytes.length||!/^[A-Za-z]{4}$/.test(type))throw unavailable('image.encoding_invalid');
    if(first){if(type!=='IHDR'||length!==13)throw unavailable('image.encoding_invalid');size={width:bytes.readUInt32BE(offset+8),height:bytes.readUInt32BE(offset+12)};first=false;}
    else if(type==='IHDR')throw unavailable('image.encoding_invalid');
    if(type==='IDAT')idat=true;
    if(type==='IEND'){if(length!==0||end!==bytes.length||!idat)throw unavailable('image.encoding_invalid');ended=true;break;}
    offset=end;
  }
  if(!ended)throw unavailable('image.encoding_invalid');return size;
}
function captureImage(result,binding){
  if(!result||result.mime!=='image/png'||typeof result.data!=='string')throw unavailable('image.encoding_invalid');
  if(result.data.length>Math.ceil(MAX_NATIVE_SCREEN_BYTES/3)*4)throw unavailable('image.too_large');
  if(result.data.length%4!==0||!/^[A-Za-z0-9+/]*={0,2}$/.test(result.data))throw unavailable('image.encoding_invalid');
  const bytes=Buffer.from(result.data,'base64');
  if(bytes.length>MAX_NATIVE_SCREEN_BYTES||bytes.toString('base64')!==result.data)throw unavailable('image.too_large');
  if(![result.width,result.height].every(value=>Number.isSafeInteger(value)&&value>0&&value<=MAX_NATIVE_SCREEN_SIDE))throw unavailable('image.invalid');
  const encoded=pngSize(bytes);
  if(encoded.width!==result.width||encoded.height!==result.height)throw unavailable('image.encoding_mismatch');
  if(result.grantRevision!==binding.grantRevision)throw failure('permission.denied','grant.changed');
  if(!text(result.displayId)||result.displayId==='-1'||!isoTimestamp(result.capturedAt))throw unavailable('image.invalid');
  const source=result.source;
  if(!source||source.fullDisplay!==true||![source.displayWidth,source.displayHeight,source.thumbnailWidth,source.thumbnailHeight].every(value=>Number.isSafeInteger(value)&&value>0&&value<=1048576)||!Number.isFinite(source.scaleFactor)||source.scaleFactor<=0||typeof source.downscaled!=='boolean')throw unavailable('image.invalid');
  if(!sameAspect(result,{width:source.displayWidth,height:source.displayHeight})||!sameAspect(result,{width:source.thumbnailWidth,height:source.thumbnailHeight}))throw unavailable('image.aspect_mismatch');
  const downscaled=result.width!==source.thumbnailWidth||result.height!==source.thumbnailHeight||result.width<source.displayWidth||result.height<source.displayHeight;
  if(source.downscaled!==downscaled)throw unavailable('image.invalid');
  // Copy only the contracted metadata: an IPC peer cannot accidentally add paths, logs or attachments.
  return {byteLength:bytes.length,image:{mime:'image/png',data:result.data,width:result.width,height:result.height,capturedAt:result.capturedAt,displayId:result.displayId,grantRevision:result.grantRevision,source:{fullDisplay:true,displayWidth:source.displayWidth,displayHeight:source.displayHeight,scaleFactor:source.scaleFactor,thumbnailWidth:source.thumbnailWidth,thumbnailHeight:source.thumbnailHeight,downscaled:source.downscaled}}};
}
function captureResult(result,binding){
  if(!result||typeof result!=='object'||Array.isArray(result))throw unavailable('image.invalid');
  // Older hosts return one image. The private client always exposes one atomic collection.
  const entries=Object.hasOwn(result,'images')?result.images:[result];
  if(!Array.isArray(entries)||!entries.length)throw unavailable('image.invalid');
  if(entries.length>MAX_NATIVE_SCREEN_IMAGES)throw unavailable('image.too_large');
  if(result.grantRevision!==binding.grantRevision)throw failure('permission.denied','grant.changed');
  if(!isoTimestamp(result.capturedAt))throw unavailable('image.invalid');
  const images=[],ids=new Set();let totalBytes=0;
  for(const entry of entries){
    const {image,byteLength}=captureImage(entry,binding);
    if(ids.has(image.displayId)||image.capturedAt!==result.capturedAt)throw unavailable('image.invalid');
    totalBytes+=byteLength;if(totalBytes>MAX_NATIVE_SCREEN_TOTAL_BYTES)throw unavailable('image.too_large');
    ids.add(image.displayId);images.push(image);
  }
  return {images,grantRevision:result.grantRevision,capturedAt:result.capturedAt};
}

/** Private backend-child <-> Electron-main IPC; never expose this transport in preload or HTTP.
 * createNativeScreenClient({transport=process,timeoutMs=45000,maxPending=4,maxTrackedRuns=16384})
 *   -> {captureScreen({...binding,signal?}),releaseRun(runId),revoke({characterId,conversationId}),close()}
 * binding = {permissionGranted:true,runId,characterId,conversationId,triggerId,provider,model,grantRevision}.
 * Outgoing: {type:'screen-capture',id,binding}; {type:'screen-capture-cancel',id};
 *   {type:'screen-capture-release-run',runId}; {type:'screen-capture-revoke',characterId,conversationId}.
 * Reply: {type:'screen-capture-result',id,binding,ok:true,result:<host capture output>}, or
 *   {type:'screen-capture-result',id,binding,ok:false,error:{code,reason}}.
 * Main must echo the exact trusted binding and check the persistent grant before/after capture.
 * Success always returns {images:[...],grantRevision,capturedAt}, preserving host display order.
 * This client enforces atomic PNG-only collections, run/pair cancellation, fixed subjects and revision.
 * No images are retained in its registry, persisted, logged or sent to a model by this module.
 * release/revoke control messages are fire-and-forget; the outer grant store remains authoritative.
 */
export function createNativeScreenClient({transport=process,timeoutMs=45000,maxPending=4,maxTrackedRuns=16384}={}){
  if(typeof transport?.on!=='function'||typeof transport?.off!=='function'||!Number.isFinite(timeoutMs)||timeoutMs<=0||!Number.isSafeInteger(maxPending)||maxPending<1||!Number.isSafeInteger(maxTrackedRuns)||maxTrackedRuns<1)throw new TypeError('Native screen client requires a private IPC transport');
  const pending=new Map(),runs=new Map();let closed=false;
  const bestEffort=message=>{if(transport.connected&&typeof transport.send==='function'){try{transport.send(message,()=>{})}catch{}}};
  function stopRun(entry,error){
    if(!entry.error)entry.error=error;
    for(const [id,task] of pending)if(task.entry===entry){bestEffort({type:'screen-capture-cancel',id});task.finish(entry.error)}
  }
  function shutdown(error){
    if(closed)return;closed=true;
    for(const entry of runs.values())stopRun(entry,error);
    pending.clear();runs.clear();transport.off('message',onMessage);transport.off('disconnect',disconnect);
  }
  function disconnect(){shutdown(unavailable('transport.disconnected'))}
  function post(message){
    if(closed||!transport.connected||typeof transport.send!=='function')throw unavailable('transport.disconnected');
    try{transport.send(message,error=>{if(error)disconnect()})}catch{throw unavailable('transport.failed')}
  }
  function onMessage(message){
    if(closed||message?.type!=='screen-capture-result'||!pending.has(message.id))return;
    const task=pending.get(message.id);
    try{
      if(JSON.stringify(bindingFor(message.binding))!==task.entry.signature)throw failure('permission.denied','context.changed');
      if(message.ok!==true){
        const code=['permission.denied','run.cancelled','tool.disabled','capture.unavailable'].includes(message.error?.code)?message.error.code:'capture.unavailable';
        throw failure(code,safeReasons.has(message.error?.reason)?message.error.reason:'host.failed');
      }
      task.finish(null,captureResult(message.result,task.entry.binding));
    }catch(error){stopRun(task.entry,error?.code?error:unavailable('response.invalid'))}
  }
  function captureScreen(input={}){
    if(closed)return Promise.reject(failure('tool.disabled','client.closed'));
    let binding;
    try{binding=bindingFor(input)}catch(error){if(text(input?.runId)){let entry=runs.get(input.runId);if(!entry&&runs.size<maxTrackedRuns){entry={};runs.set(input.runId,entry)}if(entry)stopRun(entry,error)}return Promise.reject(error)}
    const signature=JSON.stringify(binding);let entry=runs.get(binding.runId);
    if(entry?.error)return Promise.reject(entry.error);
    if(entry&&entry.signature!==signature){const error=failure('permission.denied','context.changed');stopRun(entry,error);return Promise.reject(error)}
    if(!entry){if(runs.size>=maxTrackedRuns)return Promise.reject(unavailable('client.capacity'));entry={binding,signature,pair:pairKey(binding)};runs.set(binding.runId,entry)}
    const signal=input.signal;
    if(signal&&(typeof signal.addEventListener!=='function'||typeof signal.removeEventListener!=='function'||typeof signal.aborted!=='boolean')){const error=unavailable('context.invalid_signal');stopRun(entry,error);return Promise.reject(error)}
    if(signal?.aborted){const error=failure('run.cancelled','caller.cancelled');stopRun(entry,error);return Promise.reject(error)}
    if(pending.size>=maxPending)return Promise.reject(unavailable('client.busy'));
    const current=entry;
    return new Promise((resolve,reject)=>{
      const id=randomUUID();let timer;
      const finish=(error,value)=>{if(!pending.delete(id))return;clearTimeout(timer);signal?.removeEventListener('abort',abort);error?reject(error):resolve(value)};
      const abort=()=>stopRun(current,failure('run.cancelled','caller.cancelled'));
      pending.set(id,{entry:current,finish});signal?.addEventListener('abort',abort,{once:true});
      timer=setTimeout(()=>stopRun(current,failure('run.cancelled','capture.timeout')),timeoutMs);
      if(signal?.aborted){abort();return}
      try{post({type:'screen-capture',id,binding})}catch(error){stopRun(current,error);disconnect()}
    });
  }
  function releaseRun(runId){
    if(!text(runId))throw unavailable('context.invalid');if(closed)return;
    let entry=runs.get(runId);if(!entry&&runs.size<maxTrackedRuns){entry={};runs.set(runId,entry)}
    if(entry)stopRun(entry,failure('run.cancelled','run.released'));
    try{post({type:'screen-capture-release-run',runId})}catch{disconnect()}
  }
  function revoke(pair){
    if(!text(pair?.characterId)||!text(pair?.conversationId))throw unavailable('context.invalid');if(closed)return;
    const key=pairKey(pair);for(const entry of runs.values())if(entry.pair===key)stopRun(entry,failure('permission.denied','grant.revoked'));
    try{post({type:'screen-capture-revoke',characterId:pair.characterId,conversationId:pair.conversationId})}catch{disconnect()}
  }
  function close(){shutdown(failure('tool.disabled','client.closed'))}
  transport.on('message',onMessage);transport.on('disconnect',disconnect);
  return {captureScreen,releaseRun,revoke,close};
}
