import {createHash,randomUUID} from 'node:crypto';
export const LEGACY_AUTO_RESTORE_ERROR='permission: cannot restore preset "auto" without its active integration';
export const LEGACY_AUTO_RECORD='plugin:suna/legacy-auto-recovery';
const fail=(code)=>{throw Object.assign(new Error(code),{code});};
export const legacyAutoRestoreFailure=error=>error?.message===LEGACY_AUTO_RESTORE_ERROR;
export function describeLegacyAutoRestore(error){
  return legacyAutoRestoreFailure(error)?Object.assign(new Error(LEGACY_AUTO_RESTORE_ERROR,{cause:error}),{code:'LEGACY_AUTO_RESTORE_REQUIRED'}):error;
}
function knobs(events){
 const state={preset:null,sandbox:null,approval:null};
 for(const event of events){
  if(event.type==='permission/preset')state.preset=event.data?.preset;
  else if(event.type==='sandbox/mode')state.sandbox=event.data?.mode;
  else if(event.type==='approval/policy')state.approval=event.data?.policy;
 }
 return state;
}
export function legacyAutoRevision(header,events,inheritedEventCount=0){return createHash('sha256').update(JSON.stringify({header,inheritedEventCount,events})).digest('hex');}
const validateBinding=binding=>{
 if(!binding||!/^ctx_[a-zA-Z0-9-]{1,250}$/.test(binding.contextId??'')||!/^suna-[a-f0-9]{32}$/.test(binding.sessionId??'')||typeof binding.characterId!=='string'||typeof binding.conversationId!=='string'||binding.channel!=='onebot'||binding.kind!=='group')fail('LEGACY_AUTO_SCOPE_INVALID');
};
const sameBinding=(a,b)=>['contextId','sessionId','characterId','conversationId','channel','kind'].every(key=>a[key]===b[key]);
function recoveryRecord(events){return events.findLast(event=>event.type===LEGACY_AUTO_RECORD);}
function validateRecord(record,binding){
 const data=record?.data;
 if(record?.ignorable!==true||data?.version!==1||data.target?.sandbox!=='workspace-write'||data.target?.approval!=='ask'||data.target?.preset!=='workspace-write'||!sameBinding(data.binding??{},binding)||!/^[a-f0-9]{64}$/.test(data.beforeRevision??''))fail('LEGACY_AUTO_RECOVERY_CONFLICT');
 return data;
}
export function preservedLegacyAutoPolicy(session,contextId,effective){
 const events=session.snapshotEvents();
 const record=events.findLast(event=>{if(event.type!==LEGACY_AUTO_RECORD)return false;if(!event.data?.binding?.sessionId)fail('LEGACY_AUTO_RECOVERY_CONFLICT');return event.data.binding.sessionId===session.id;});if(!record)return false;
 const data=record.data;
 if(data?.binding?.sessionId!==session.id||data.binding.contextId!==contextId)fail('LEGACY_AUTO_RECOVERY_CONFLICT');
 validateRecord(record,data.binding);
 if(!['workspace-write','read-only'].includes(effective.sandbox)||effective.approval!=='ask')fail('LEGACY_AUTO_RECOVERY_CONFLICT');
 return {sandbox:effective.sandbox,approval:effective.approval};
}

// This is an explicit local maintenance operation, never a resume/probe hook.
// All comparison and append occur while the official persistence owns its writer.
export async function maintainLegacyAuto({persistence,binding,validateCurrent,verifyNative,action,expectedRevision,signal}){
 validateBinding(binding);if(!['inspect','migrate'].includes(action))fail('LEGACY_AUTO_ACTION_INVALID');
 if(action==='migrate'&&!/^[a-f0-9]{64}$/.test(expectedRevision??''))fail('LEGACY_AUTO_REVISION_REQUIRED');
 if(typeof verifyNative!=='function')fail('LEGACY_AUTO_FORMAT_UNVERIFIED');
 await validateCurrent();signal?.throwIfAborted();let handle;
 // A read open cannot publish historical format migrations. Reject non-native
 // artifacts and stale revisions before requesting the official writer.
 const open=async access=>{try{return await persistence.open(binding.sessionId,access,{signal});}catch(error){if(['SessionAlreadyOwnedError','SessionBusyError','SessionPersistenceBusyError'].includes(error.name))fail('LEGACY_AUTO_SESSION_BUSY');throw error;}};
 const preview=await open('read');
 try{const read=await preview.read(0,undefined,{signal});await verifyNative(preview,read);
  const revision=legacyAutoRevision(preview.header,read.events,preview.inheritedEventCount);
  if(action==='migrate'&&revision!==expectedRevision&&!recoveryRecord(read.events))fail('LEGACY_AUTO_REVISION_CONFLICT');
 }finally{await preview.close();}
 try{
  handle=await open(action==='migrate'?'write':'read');
  const read=await handle.read(0,undefined,{signal}),events=read.events;
  const revision=legacyAutoRevision(handle.header,events,handle.inheritedEventCount),state=knobs(events);
  const marker=recoveryRecord(events);
  if(marker){
   const prior=validateRecord(marker,binding),prefix=events.slice(0,marker.seq);
   if(legacyAutoRevision(handle.header,prefix,handle.inheritedEventCount)!==prior.beforeRevision)fail('LEGACY_AUTO_RECOVERY_CONFLICT');
   if(expectedRevision&&prior.beforeRevision!==expectedRevision&&revision!==expectedRevision)fail('LEGACY_AUTO_REVISION_CONFLICT');
   const target={preset:'workspace-write',sandbox:'workspace-write',approval:'ask'};
   if(state.preset===target.preset&&state.sandbox===target.sandbox&&state.approval===target.approval)return {status:'already-migrated',revision,permission:state,binding};
   // Only our exact partial suffix may be completed. New conversation/policy
   // events after an interrupted operation are a conflict, never discarded.
   const tail=events.slice(marker.seq+1);
   if(tail.some((event,index)=>index!==0||event.type!=='sandbox/mode'||event.data?.mode!=='workspace-write'))fail('LEGACY_AUTO_RECOVERY_CONFLICT');
   if(action==='inspect')return {status:'incomplete',revision,expectedRevision:prior.beforeRevision,permission:state,binding};
  }else{
   if(state.preset!=='auto'||!['danger-full-access','workspace-write'].includes(state.sandbox)||state.approval!=='ask')fail('LEGACY_AUTO_POLICY_UNPROVEN');
   if(action==='inspect')return {status:'eligible',revision,permission:state,target:{preset:'workspace-write',sandbox:'workspace-write',approval:'ask'},binding};
   if(revision!==expectedRevision)fail('LEGACY_AUTO_REVISION_CONFLICT');
  }
  await validateCurrent();signal?.throwIfAborted();
  const append=[];const push=(type,data,extra={})=>append.push({type,seq:events.length+append.length,time:Date.now(),data,...extra});
  if(!marker)push(LEGACY_AUTO_RECORD,{version:1,operationId:randomUUID(),binding,beforeRevision:revision,target:{preset:'workspace-write',sandbox:'workspace-write',approval:'ask'}},{ignorable:true});
  if(state.sandbox!=='workspace-write')push('sandbox/mode',{mode:'workspace-write'});
  push('permission/preset',{preset:'workspace-write'});
  try{await handle.append(append,{signal});await handle.flush({signal});}
  catch(cause){throw Object.assign(new Error('LEGACY_AUTO_COMMIT_UNCERTAIN',{cause}),{code:'LEGACY_AUTO_COMMIT_UNCERTAIN'});}
  return {status:'migrated',revision:legacyAutoRevision(handle.header,[...events,...append],handle.inheritedEventCount),permission:{preset:'workspace-write',sandbox:'workspace-write',approval:'ask'},binding,appended:append.length};
 }catch(error){
  if(['SessionAlreadyOwnedError','SessionBusyError','SessionPersistenceBusyError'].includes(error.name))throw Object.assign(new Error('LEGACY_AUTO_SESSION_BUSY',{cause:error}),{code:'LEGACY_AUTO_SESSION_BUSY'});
  throw error;
 }finally{await handle?.close();}
}
