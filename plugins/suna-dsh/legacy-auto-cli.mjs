import {DatabaseSync} from 'node:sqlite';
import {readFile,lstat,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {zstdDecompressSync} from 'node:zlib';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {LEGACY_AUTO_RESTORE_ERROR,maintainLegacyAuto} from './legacy-auto-maintenance.mjs';
const fail=code=>{throw Object.assign(new Error(code),{code});};
export function legacyAutoArguments(args){
 const values={};
 for(let i=0;i<args.length;i+=2){const key=args[i];if(!['--action','--book','--home','--runtime','--context','--session','--revision','--to'].includes(key)||key in values||!args[i+1]||args[i+1].startsWith('--'))fail('LEGACY_AUTO_ARGUMENT_INVALID');values[key]=args[i+1];}
 if(!['inspect','migrate'].includes(values['--action'])||!['--book','--home','--runtime','--context','--session'].every(key=>values[key]))fail('LEGACY_AUTO_ARGUMENT_REQUIRED');
 if(values['--action']==='migrate'&&(values['--to']!=='workspace-write/ask'||!values['--revision']))fail('LEGACY_AUTO_EXPLICIT_TARGET_REQUIRED');
 return values;
}
export function loadLegacyAutoBinding(database,contexts,contextId,sessionId){
 const rows=database.prepare("SELECT json_extract(payload,'$.contextId') contextId,json_extract(payload,'$.sessionId') sessionId,json_extract(payload,'$.characterId') characterId,json_extract(payload,'$.conversationId') conversationId FROM entities WHERE kind='context' AND json_extract(payload,'$.contextId')=?").all(contextId);
 if(rows.length!==1)fail('LEGACY_AUTO_CONTEXT_UNBOUND');const row=rows[0];
 if(row.sessionId!==sessionId||contexts[contextId]!==sessionId||Object.values(contexts).filter(value=>value===sessionId).length!==1)fail('LEGACY_AUTO_BINDING_CONFLICT');
 if(database.prepare("SELECT COUNT(*) n FROM entities WHERE kind='context' AND json_extract(payload,'$.characterId')=? AND json_extract(payload,'$.conversationId')=?").get(row.characterId,row.conversationId).n!==1)fail('LEGACY_AUTO_BINDING_CONFLICT');
 const character=database.prepare("SELECT id FROM entities WHERE kind='character' AND id=?").get(row.characterId);
 const conversation=database.prepare("SELECT json_extract(payload,'$.channel') channel,json_extract(payload,'$.kind') kind,json_extract(payload,'$.participantIds') participants FROM entities WHERE kind='conversation' AND id=?").get(row.conversationId);
 if(!character||!conversation||conversation.channel!=='onebot'||conversation.kind!=='group'||!JSON.parse(conversation.participants??'[]').includes(row.characterId))fail('LEGACY_AUTO_SCOPE_INVALID');
 const last=database.prepare("SELECT status,json_extract(payload,'$.code') code,json_extract(payload,'$.route') route,json_extract(payload,'$.contextId') contextId,json_extract(payload,'$.sessionId') sessionId,json_extract(payload,'$.startedAt') startedAt,id runId,(json_extract(payload,'$.error')=?) exactError FROM runs WHERE character_id=? AND conversation_id=? ORDER BY json_extract(payload,'$.startedAt') DESC,rowid DESC LIMIT 1").get(LEGACY_AUTO_RESTORE_ERROR,row.characterId,row.conversationId);
 if(!last||last.status!=='failed'||!['RUNTIME_ERROR','LEGACY_AUTO_RESTORE_REQUIRED'].includes(last.code)||!last.exactError||!['direct','ambient'].includes(last.route))fail('LEGACY_AUTO_FAILURE_NOT_CURRENT');
 if(last.contextId!=null&&last.contextId!==row.contextId||last.sessionId!=null&&last.sessionId!==row.sessionId)fail('LEGACY_AUTO_FAILURE_BINDING_CONFLICT');
 const needsHeaderProof=last.contextId==null||last.sessionId==null;
 if(needsHeaderProof&&row.sessionId!=='suna-'+createHash('sha256').update(row.contextId).digest('hex').slice(0,32))fail('LEGACY_AUTO_FAILURE_BINDING_UNPROVEN');
 if(!Number.isFinite(Date.parse(last.startedAt)))fail('LEGACY_AUTO_FAILURE_BINDING_UNPROVEN');
 return {...row,channel:conversation.channel,kind:conversation.kind,failureRunId:last.runId,failureStartedAt:last.startedAt,needsHeaderProof};
}
export async function legacyAutoHostProof(home,runtime,{fetchImpl=fetch}={}){
 const connection=JSON.parse(await readFile(path.join(home,'suna-bridge/connection.json'),'utf8'));
 let endpoint;try{endpoint=new URL(connection.endpoint);}catch{fail('LEGACY_AUTO_HOST_UNVERIFIED');}
 if(endpoint.protocol!=='http:'||!['127.0.0.1','[::1]'].includes(endpoint.hostname)||endpoint.username||endpoint.password||endpoint.search||endpoint.hash||endpoint.pathname!=='/'||typeof connection.token!=='string'||!connection.token||!Number.isSafeInteger(connection.pid))fail('LEGACY_AUTO_HOST_UNVERIFIED');
 const request=async route=>{const response=await fetchImpl(new URL(route,endpoint),{headers:{authorization:'Bearer '+connection.token},signal:AbortSignal.timeout(5000),redirect:'error'});if(!response.ok)fail('LEGACY_AUTO_HOST_UNVERIFIED');return response.json();};
 const health=await request('/health'),catalog=await request('/permission-presets');
 const sdk=JSON.parse(await readFile(path.join(runtime,'node_modules/@deepseek-ai/dsh-permission-presets/package.json'),'utf8'));
 if(health.legacyAutoHomeIdentity!==createHash('sha256').update(await realpath(home)).digest('hex')||health.pid!==connection.pid||health.runtimeVersion!==sdk.version||!health.capabilities?.includes('legacy-auto-conservative-recovery-v1')||catalog.status!=='connected'||catalog.protocol!=='SUNA_RUNTIME_PERMISSIONS_V1'||typeof catalog.revision!=='string'||!Array.isArray(catalog.options))fail('LEGACY_AUTO_HOST_UNVERIFIED');
 if(catalog.options.some(option=>option.value==='auto'))fail('LEGACY_AUTO_INTEGRATION_ACTIVE');
 const target=catalog.options.filter(option=>option.value==='workspace-write');
 if(target.length!==1||target[0].sandbox!=='workspace-write'||target[0].approval!=='ask')fail('LEGACY_AUTO_TARGET_UNSUPPORTED');
 return {pid:health.pid,homeIdentity:health.legacyAutoHomeIdentity,runtimeVersion:health.runtimeVersion,pluginVersion:health.pluginVersion,catalogRevision:catalog.revision,endpointHash:createHash('sha256').update(endpoint.href).digest('hex')};
}
export async function proveNativeV4(persistence,handle,binding){
 const artifact=persistence.locate?.(handle.header);if(artifact?.kind!=='jsonl'||!artifact.path.endsWith('/session.v4.jsonl.zstd'))fail('LEGACY_AUTO_FORMAT_UNVERIFIED');
 let info,bytes;try{info=await lstat(artifact.path);if(!info.isFile()||info.isSymbolicLink())fail('LEGACY_AUTO_FORMAT_UNVERIFIED');bytes=await readFile(artifact.path);}catch{fail('LEGACY_AUTO_FORMAT_UNVERIFIED');}
 let text,header;try{text=zstdDecompressSync(bytes).toString('utf8');header=JSON.parse(text.slice(0,text.indexOf('\n')));}catch{fail('LEGACY_AUTO_FORMAT_UNVERIFIED');}
 if(binding?.needsHeaderProof&&(!Number.isSafeInteger(header.createdAt)||header.createdAt>Date.parse(binding.failureStartedAt)))fail('LEGACY_AUTO_FAILURE_BINDING_UNPROVEN');
 if(!text.endsWith('\n')||header.type!=='session'||header.version!==4||header.id!==handle.header.id)fail('LEGACY_AUTO_FORMAT_UNVERIFIED');
 return {format:4,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
}
export async function runLegacyAutoCli(args){
 const values=legacyAutoArguments(args);
 const book=path.resolve(values['--book']),home=path.resolve(values['--home']),runtime=path.resolve(values['--runtime']);
 const database=new DatabaseSync(path.join(book,'book.sqlite'),{readOnly:true});let context;
 try{
  const getBinding=async()=>{
   const binding=loadLegacyAutoBinding(database,JSON.parse(await readFile(path.join(home,'suna-bridge/contexts.json'),'utf8')),values['--context'],values['--session']);
   const journal=path.join(home,'suna-bridge/administrator-permissions',binding.sessionId+'.json');
   try{await lstat(journal);fail('LEGACY_AUTO_RESTORATION_PENDING');}catch(error){if(error.code!=='ENOENT')throw error;}
   return binding;
  };
  const binding=await getBinding(),hostProof=await legacyAutoHostProof(home,runtime);
  const sdkRoot=path.join(runtime,'node_modules/@deepseek-ai');
  const {Context}=await import(pathToFileURL(path.join(sdkRoot,'cordis/lib/index.js')).href);
  const official=await import(pathToFileURL(path.join(sdkRoot,'dsh-session-persistence-jsonl/lib/index.js')).href);
  context=new Context();await official.apply(context,{root:path.join(home,'sessions'),compression:'zstd'});
  const result=await maintainLegacyAuto({persistence:context.get('sessionPersistence'),binding,validateCurrent:async()=>{
   const current=await getBinding();if(JSON.stringify(current)!==JSON.stringify(binding))fail('LEGACY_AUTO_BINDING_CONFLICT');
   if(JSON.stringify(await legacyAutoHostProof(home,runtime))!==JSON.stringify(hostProof))fail('LEGACY_AUTO_HOST_CHANGED');
  },verifyNative:handle=>proveNativeV4(context.get('sessionPersistence'),handle,binding),action:values['--action'],expectedRevision:values['--revision']});
  return {...result,hostProof};
 }finally{await context?.fiber.dispose();database.close();}
}
