import {DatabaseSync} from 'node:sqlite';
import {createHash, randomUUID} from 'node:crypto';
import {existsSync, lstatSync, realpathSync, readdirSync, readFileSync, mkdirSync, copyFileSync, renameSync, writeFileSync, chmodSync, rmSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const projectDefault=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const removedKinds=['context','conversation-read','trigger','outbox-task','worker-task','test-run'];
const transientFields=['lastMessage','lastMessageAt','runOutcomes','lastRunStatus','lastRunAt','lastError'];
const digest=value=>createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex');
const error=code=>Object.assign(new Error(code),{code});
const open=file=>new DatabaseSync(file,{readOnly:true});
function assertInside(root,target){const rel=path.relative(root,target);if(!rel||rel.startsWith('..')||path.isAbsolute(rel))throw error('RESET_PATH_OUTSIDE_ROOT');}
function assertNoLinks(root,target){assertInside(root,target);let current=root;for(const part of path.relative(root,target).split(path.sep)){current=path.join(current,part);if(existsSync(current)&&lstatSync(current).isSymbolicLink())throw error('RESET_SYMLINK_REFUSED');}}
function scanTree(target){if(!existsSync(target))return;if(lstatSync(target).isSymbolicLink())throw error('RESET_SYMLINK_REFUSED');if(lstatSync(target).isDirectory())for(const item of readdirSync(target))scanTree(path.join(target,item));}
const parse=row=>JSON.parse(row.payload);
function configuration(value){const result={...value};for(const key of [...transientFields,'version','updatedAt'])delete result[key];return result;}
export function inspectHistory(file){const db=open(file);try{
  if(db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok')throw error('RESET_DATABASE_INTEGRITY');
  const kinds=db.prepare('SELECT kind,count(*) AS count FROM entities GROUP BY kind ORDER BY kind').all();
  const counts=Object.fromEntries(['messages','runs','logs','incoming'].map(name=>[name,db.prepare(`SELECT count(*) AS count FROM ${name}`).get().count]));
  for(const name of ['group_dispatch','group_auto_turns'])if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))counts[name]=db.prepare(`SELECT count(*) AS count FROM ${name}`).get().count;
  const protectedEntities=db.prepare('SELECT kind,id,version,payload FROM entities ORDER BY kind,id').all().filter(row=>!removedKinds.includes(row.kind)&&!['conversation','delivery','plugin-delivery'].includes(row.kind)&&!(row.kind==='meta'&&row.id.startsWith('last-dream:')));
  const preservedTables={};for(const name of ['incoming','worker_commits','prompt_revisions','prompt_checkpoints','long_memories','memory_relations'])if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))preservedTables[name]=digest(db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all());
  const conversations=db.prepare("SELECT id,payload FROM entities WHERE kind='conversation' ORDER BY id").all().map(row=>({id:row.id,configuration:configuration(parse(row))}));
  return {counts,kinds,preserved:{entities:digest(protectedEntities),conversations:digest(conversations),tables:preservedTables}};
}finally{db.close();}}

/** Operates on an isolated staging DB. The public CLI never calls this on the live DB. */
export function rewriteStagedHistory(file,{at=new Date().toISOString()}={}){const before=inspectHistory(file),db=new DatabaseSync(file);try{
  if(db.prepare("SELECT 1 FROM entities WHERE kind='test-session'").get())throw error('RESET_CHILD_TEST_BOOKS_REQUIRE_REVIEW');
  if(db.prepare("SELECT 1 FROM entities WHERE kind='cron' AND json_extract(payload,'$.enable') IS NOT 0 AND json_extract(payload,'$.next_run_at')<=?").get(at))throw error('RESET_OVERDUE_CRON_REQUIRE_REVIEW');
  db.exec('BEGIN IMMEDIATE');
  const update=db.prepare('UPDATE entities SET version=?,payload=? WHERE kind=? AND id=?');
  for(const row of db.prepare("SELECT kind,id,version,payload FROM entities WHERE kind IN ('conversation','delivery','plugin-delivery','meta')").all()){
    let value=parse(row),changed=false;
    if(row.kind==='conversation'){for(const key of transientFields)delete value[key];changed=true;}
    else if(row.kind==='meta'&&row.id.startsWith('last-dream:')){value.cutoffs={};changed=true;}
    else if(row.kind==='delivery'||row.kind==='plugin-delivery'){
      const prior=value.receipt??{};value={...value,historyCleared:true,receipt:{status:'cancelled',historyCleared:true,...(prior.deliveryId?{deliveryId:prior.deliveryId}:{}),reason:'对话历史已清理'}};
      delete value.taskId;changed=true;
    }
    if(changed){value.version=row.version+1;value.updatedAt=at;update.run(value.version,JSON.stringify(value),row.kind,row.id);}
  }
  db.exec('DELETE FROM messages; DELETE FROM runs; DELETE FROM logs;');
  for(const name of ['group_dispatch','group_auto_turns'])if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))db.exec(`DELETE FROM ${name}`);
  const remove=db.prepare('DELETE FROM entities WHERE kind=?');for(const kind of removedKinds)remove.run(kind);
  db.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');
}catch(cause){if(db.isTransaction)db.exec('ROLLBACK');throw cause;}finally{db.close();}
  const after=inspectHistory(file);if(JSON.stringify(before.preserved)!==JSON.stringify(after.preserved))throw error('RESET_PRESERVATION_CHECK_FAILED');
  if(after.counts.messages||after.counts.runs||after.counts.logs||after.counts.group_dispatch||after.counts.group_auto_turns||after.kinds.some(row=>removedKinds.includes(row.kind)))throw error('RESET_HISTORY_REMAINS');
  return {before,after};
}

function assertOffline(root,dbFile){
  const files=[dbFile,dbFile+'-wal',dbFile+'-shm'].filter(existsSync);
  const result=spawnSync('/usr/sbin/lsof',['-t',...files],{encoding:'utf8'});
  if(result.error||![0,1].includes(result.status)||result.stderr.trim())throw error('RESET_CANNOT_VERIFY_DATABASE_IDLE');
  if(result.stdout.trim())throw error('RESET_DATABASE_IN_USE');
  const discovery=path.join(root,'runtime/dsh-home/suna-bridge/connection.json');
  if(existsSync(discovery)){const value=JSON.parse(readFileSync(discovery,'utf8'));if(Number.isInteger(value.pid)&&value.pid>0){try{process.kill(value.pid,0);throw error('RESET_DSH_PROCESS_RUNNING');}catch(cause){if(cause.code!=='ESRCH')throw cause;}}}
  const sessions=path.join(root,'runtime/dsh-home/sessions');if(existsSync(sessions)){
    const result=spawnSync('/usr/sbin/lsof',['-t','+D',sessions],{encoding:'utf8'});
    if(result.error||![0,1].includes(result.status)||result.stderr.trim())throw error('RESET_CANNOT_VERIFY_DSH_IDLE');
    if(result.stdout.trim())throw error('RESET_DSH_SESSIONS_IN_USE');
  }
}
function tombstonePrerequisite(projectRoot){
  const source=readFileSync(path.join(projectRoot,'src/core/book-service.mjs'),'utf8');
  // Human review of the corresponding regression tests is still required.
  if(!source.includes('historyCleared'))throw error('RESET_TOMBSTONE_COMPATIBILITY_NOT_INSTALLED');
}

export function resetConversationHistory({projectRoot=projectDefault,dataDir,apply=false}={}){
  const originalRoot=path.resolve(projectRoot),relativeData=path.relative(originalRoot,path.resolve(dataDir??path.join(originalRoot,'.suna-dev')));
  projectRoot=realpathSync(projectRoot);dataDir=path.resolve(projectRoot,relativeData);
  if(!['.suna-dev','.suna'].some(name=>dataDir===path.join(projectRoot,name)))throw error('RESET_NOT_SUNA_DATA_ROOT');
  if(JSON.parse(readFileSync(path.join(projectRoot,'package.json'),'utf8')).name!=='sandbook')throw error('RESET_NOT_SUNA_PROJECT');
  assertNoLinks(projectRoot,dataDir);const database=path.join(dataDir,'book/book.sqlite');assertNoLinks(dataDir,database);
  const relativePaths=['runtime/dsh-home/sessions','runtime/dsh-home/storages/session_projcache','runtime/dsh-home/suna-bridge/contexts.json','logs/server.json'];
  for(const relative of [...relativePaths,'maintenance-backups','runtime/runtime-external.json']){assertNoLinks(dataDir,path.join(dataDir,relative));if(relative!=='maintenance-backups')scanTree(path.join(dataDir,relative));}
  const external=path.join(dataDir,'runtime/runtime-external.json');if(existsSync(external)&&JSON.parse(readFileSync(external,'utf8')).mode==='external')throw error('RESET_EXTERNAL_DSH_REQUIRE_REVIEW');
  const inspection=inspectHistory(database);if(!apply)return {mode:'dry-run',...inspection,paths:relativePaths};
  tombstonePrerequisite(projectRoot);assertOffline(dataDir,database);
  const backup=path.join(dataDir,'maintenance-backups',`history-reset-${Date.now()}-${randomUUID().slice(0,8)}`);mkdirSync(backup,{recursive:true,mode:0o700});
  const snapshot=path.join(backup,'book.sqlite'),staging=path.join(backup,'staged.sqlite');
  const live=new DatabaseSync(database);try{if(live.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy)throw error('RESET_DATABASE_BUSY');live.prepare('VACUUM INTO ?').run(snapshot);}finally{live.close();}
  chmodSync(snapshot,0o600);copyFileSync(snapshot,staging);chmodSync(staging,0o600);
  const report=rewriteStagedHistory(staging);
  if(JSON.stringify(inspection)!==JSON.stringify(report.before))throw error('RESET_SOURCE_CHANGED');
  assertOffline(dataDir,database);
  if(existsSync(database+'-wal')||existsSync(database+'-shm'))throw error('RESET_SQLITE_SIDECARS_REMAIN');
  const moved=[];let swapped=false;
  const generatedFiles=[];
  const manifest=path.join(backup,'manifest.json');
  const save=status=>writeFileSync(manifest,JSON.stringify({status,at:new Date().toISOString(),...report,moved:moved.map(entry=>entry.relative)},null,2),{mode:0o600});
  save('prepared');
  try{
    renameSync(database,path.join(backup,'original.sqlite'));swapped=true;renameSync(staging,database);
    for(const relative of relativePaths){const from=path.join(dataDir,relative);if(!existsSync(from))continue;const to=path.join(backup,'files',relative);mkdirSync(path.dirname(to),{recursive:true,mode:0o700});renameSync(from,to);moved.push({relative,from,to});save('applying');}
    const contexts=path.join(dataDir,'runtime/dsh-home/suna-bridge/contexts.json');mkdirSync(path.dirname(contexts),{recursive:true,mode:0o700});generatedFiles.push(contexts);writeFileSync(contexts,'{}\n',{mode:0o600});
    const logs=path.join(dataDir,'logs/server.json');mkdirSync(path.dirname(logs),{recursive:true,mode:0o700});generatedFiles.push(logs);writeFileSync(logs,'[]\n',{mode:0o600});
    if(JSON.stringify(inspectHistory(database))!==JSON.stringify(report.after))throw error('RESET_FINAL_VERIFY_FAILED');
    save('completed');return {mode:'applied',backup,...report};
  }catch(cause){
    for(const file of generatedFiles)rmSync(file,{force:true});
    for(const entry of moved.reverse()){rmSync(entry.from,{recursive:true,force:true});renameSync(entry.to,entry.from);}
    if(swapped){rmSync(database,{force:true});renameSync(path.join(backup,'original.sqlite'),database);}
    save('rolled-back');throw cause;
  }
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{const args=process.argv.slice(2);if(args.some(arg=>arg!=='--apply'&&!arg.startsWith('--data-dir=')))throw error('RESET_INVALID_ARGUMENT');const dataArg=args.find(arg=>arg.startsWith('--data-dir='));console.log(JSON.stringify(resetConversationHistory({...(dataArg?{dataDir:dataArg.slice(11)}:{}),apply:args.includes('--apply')}),null,2));}
  catch(cause){console.error(cause.code??'RESET_FAILED');process.exitCode=1;}
}
