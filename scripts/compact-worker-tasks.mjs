// With the service stopped: node scripts/compact-worker-tasks.mjs DB --apply --backup NEW_FILE
// Default is a read-only sizing pass. Report contains counts and bytes only.
import {DatabaseSync} from 'node:sqlite';
import {openSync,closeSync,chmodSync} from 'node:fs';
import path from 'node:path';
import {ensureWorkerRecovery,splitWorkerTask} from '../src/core/worker-task-storage.mjs';

const [name,...flags]=process.argv.slice(2);
const apply=flags.length===3&&flags[0]==='--apply'&&flags[1]==='--backup'&&!!flags[2];
if(!name||(flags.length&&!apply))throw new Error('Usage: node scripts/compact-worker-tasks.mjs DB [--apply --backup NEW_FILE]');
const db=new DatabaseSync(name,{readOnly:!apply});
try{
  if(apply){
    const backup=path.resolve(flags[2]);
    closeSync(openSync(backup,'wx',0o600));
    const version=db.prepare('PRAGMA data_version').get().data_version;
    db.prepare('VACUUM INTO ?').run(backup);
    chmodSync(backup,0o600);
    const verified=new DatabaseSync(backup,{readOnly:true});
    try{if(verified.prepare('PRAGMA quick_check').get().quick_check!=='ok')throw new Error('Backup failed integrity check');}finally{verified.close();}
    db.exec('BEGIN EXCLUSIVE');
    if(version!==db.prepare('PRAGMA data_version').get().data_version)throw new Error('Database changed during backup. Stop the service and retry.');
    ensureWorkerRecovery(db);
  }else db.exec('BEGIN');
  let cursor=0,changed=0,bytesBefore=0,bytesAfter=0,checkpointBytes=0;
  const next=db.prepare("SELECT rowid,id,payload FROM entities WHERE kind='worker-task' AND rowid>? ORDER BY rowid LIMIT 1");
  for(let row;(row=next.get(cursor));){
    cursor=row.rowid;const previous=JSON.parse(row.payload),split=splitWorkerTask(previous);
    if(split.task===previous)continue;
    const compact=JSON.stringify(split.task);
    changed++;bytesBefore+=Buffer.byteLength(row.payload);bytesAfter+=Buffer.byteLength(compact);checkpointBytes+=split.checkpoint?.byteLength??0;
    if(apply){
      if(split.checkpoint)db.prepare('INSERT OR REPLACE INTO worker_task_recovery VALUES(?,?)').run(row.id,split.checkpoint);
      db.prepare('UPDATE entities SET payload=? WHERE rowid=?').run(compact,cursor);
    }
  }
  db.exec('COMMIT');
  if(apply)db.exec('VACUUM');
  console.log(JSON.stringify({mode:apply?'applied':'dry-run',changed,bytesBefore,bytesAfter,checkpointBytes}));
}finally{db.close();}
