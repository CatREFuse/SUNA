import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,rmSync,existsSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {inspectHistory,rewriteStagedHistory,resetConversationHistory} from '../scripts/reset-conversation-history.mjs';

function fixture(t){
  const root=mkdtempSync(path.join(tmpdir(),'suna-history-reset-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(path.join(root,'package.json'),JSON.stringify({name:'sandbook'}));mkdirSync(path.join(root,'src/core'),{recursive:true});writeFileSync(path.join(root,'src/core/book-service.mjs'),'// historyCleared compatibility fixture');
  const data=path.join(root,'.suna-dev'),file=path.join(data,'book/book.sqlite');mkdirSync(path.dirname(file),{recursive:true});
  const db=new DatabaseSync(file);
  db.exec(`CREATE TABLE entities(kind TEXT,id TEXT,version INTEGER,payload TEXT,PRIMARY KEY(kind,id));
    CREATE TABLE messages(id TEXT PRIMARY KEY,conversation_id TEXT,sequence INTEGER,payload TEXT);
    CREATE TABLE incoming(dedupe_key TEXT PRIMARY KEY,message_id TEXT);
    CREATE TABLE runs(id TEXT PRIMARY KEY,payload TEXT);
    CREATE TABLE logs(sequence INTEGER PRIMARY KEY,payload TEXT);
    CREATE TABLE worker_commits(task_id TEXT PRIMARY KEY,name TEXT,payload TEXT);
    CREATE TABLE prompt_revisions(key TEXT,revision INTEGER,payload TEXT);
    CREATE TABLE prompt_checkpoints(id TEXT,payload TEXT);
    CREATE TABLE long_memories(id TEXT,payload TEXT);
    CREATE TABLE memory_relations(id TEXT,payload TEXT);`);
  const insert=(kind,id,value)=>db.prepare('INSERT INTO entities VALUES(?,?,?,?)').run(kind,id,3,JSON.stringify({id,version:3,...value}));
  insert('conversation','c',{title:'Keep',participantIds:['p'],channel:'onebot',channelTarget:{accountId:'a'},replyEnabled:true,scheduler:{enabled:false},lastMessage:'old',lastMessageAt:'old',runOutcomes:{p:{status:'failed'}},lastError:'old'});
  for(const kind of ['character','memory','dream','diary','sunabot-user-profile','prompt','settings','unknown-future-kind'])insert(kind,kind,{data:'preserved'});
  for(const kind of ['context','conversation-read','trigger','outbox-task','worker-task','test-run'])insert(kind,kind,{status:'queued',content:'old',sequence:50});
  insert('meta','last-dream:p',{at:'2026-01-01',cutoffs:{c:50}});
  insert('delivery','d',{fingerprint:'fingerprint',taskId:'outbox-task'});
  insert('plugin-delivery','pd',{fingerprint:'plugin-fingerprint',receipt:{task_id:'outbox-task',deliveryId:'old-plugin',status:'accepted'}});
  db.exec(`INSERT INTO messages VALUES('m','c',50,'{"text":"old"}');INSERT INTO runs VALUES('r','{}');INSERT INTO logs VALUES(1,'old');INSERT INTO incoming VALUES('onebot:test:old','m');INSERT INTO incoming VALUES('desktop:c:old','m');INSERT INTO worker_commits VALUES('task','memory_dream','{"preserved":true}');INSERT INTO long_memories VALUES('memory','{"evidence":"preserved"}');`);
  db.close();return {root,data,file};
}
function entity(file,kind,id){const db=new DatabaseSync(file,{readOnly:true});try{const row=db.prepare('SELECT payload FROM entities WHERE kind=? AND id=?').get(kind,id);return row?JSON.parse(row.payload):null;}finally{db.close();}}

test('staged reset removes history and resets cursors, retaining configuration and memory',t=>{
  const f=fixture(t),before=inspectHistory(f.file),report=rewriteStagedHistory(f.file);
  assert.deepEqual(report.after.preserved,before.preserved);
  assert.equal(report.after.counts.messages,0);assert.equal(report.after.counts.incoming,2);
  const conv=entity(f.file,'conversation','c');assert.equal(conv.title,'Keep');assert.deepEqual(conv.channelTarget,{accountId:'a'});assert.equal(conv.lastMessage,undefined);assert.equal(conv.lastError,undefined);
  assert.deepEqual(entity(f.file,'meta','last-dream:p').cutoffs,{});
  assert.equal(entity(f.file,'meta','last-dream:p').at,'2026-01-01');
  assert.equal(entity(f.file,'delivery','d').fingerprint,'fingerprint');assert.equal(entity(f.file,'delivery','d').taskId,undefined);
  for(const [kind,id] of [['delivery','d'],['plugin-delivery','pd']]){const value=entity(f.file,kind,id);assert.equal(value.historyCleared,true);assert.equal(value.receipt.status,'cancelled');assert.equal(value.receipt.task_id,undefined);}
});

test('staged reset also removes role consumption, admission leases and automatic turn references',t=>{
  const f=fixture(t),db=new DatabaseSync(f.file);
  db.exec(`CREATE TABLE group_dispatch(source_id TEXT,reply_lease TEXT,admission_id TEXT);CREATE TABLE group_auto_turns(run_id TEXT,root_id TEXT);
    INSERT INTO group_dispatch VALUES('old-message','old-lease','old-admission');INSERT INTO group_auto_turns VALUES('old-run','old-root');`);
  db.close();
  const report=rewriteStagedHistory(f.file);
  assert.equal(report.before.counts.group_dispatch,1);assert.equal(report.before.counts.group_auto_turns,1);
  assert.equal(report.after.counts.group_dispatch,0);assert.equal(report.after.counts.group_auto_turns,0);
  assert.equal(entity(f.file,'conversation','c').scheduler.enabled,false);
});
test('dry run changes no bytes or directory entries',t=>{
  const f=fixture(t),before=readFileSync(f.file),names=readdirSync(path.dirname(f.file));
  const result=resetConversationHistory({projectRoot:f.root});assert.equal(result.mode,'dry-run');assert.equal(result.counts.messages,1);
  assert.deepEqual(readFileSync(f.file),before);assert.deepEqual(readdirSync(path.dirname(f.file)),names);assert.equal(existsSync(path.join(f.data,'maintenance-backups')),false);
});
test('non-SUNA roots, symlinks and external runtime are refused',t=>{
  const f=fixture(t);
  assert.throws(()=>resetConversationHistory({projectRoot:f.root,dataDir:path.join(f.root,'neighbor')}),{code:'RESET_NOT_SUNA_DATA_ROOT'});
  mkdirSync(path.join(f.data,'runtime'),{recursive:true});writeFileSync(path.join(f.data,'runtime/runtime-external.json'),JSON.stringify({mode:'external'}));
  assert.throws(()=>resetConversationHistory({projectRoot:f.root}),{code:'RESET_EXTERNAL_DSH_REQUIRE_REVIEW'});
  rmSync(path.join(f.data,'runtime/runtime-external.json'));symlinkSync(path.dirname(f.file),path.join(f.data,'runtime/dsh-home'));
  assert.throws(()=>resetConversationHistory({projectRoot:f.root}),{code:'RESET_SYMLINK_REFUSED'});
});
test('queued child test books and overdue cron block staging instead of partial clearing',t=>{
  const f=fixture(t),db=new DatabaseSync(f.file);db.prepare('INSERT INTO entities VALUES(?,?,?,?)').run('test-session','test',1,'{}');db.close();
  assert.throws(()=>rewriteStagedHistory(f.file),{code:'RESET_CHILD_TEST_BOOKS_REQUIRE_REVIEW'});assert.equal(inspectHistory(f.file).counts.messages,1);
  const next=new DatabaseSync(f.file);next.exec("DELETE FROM entities WHERE kind='test-session'");next.prepare('INSERT INTO entities VALUES(?,?,?,?)').run('cron','cron',1,JSON.stringify({enable:true,next_run_at:'2020-01-01'}));next.close();
  assert.throws(()=>rewriteStagedHistory(f.file),{code:'RESET_OVERDUE_CRON_REQUIRE_REVIEW'});
});
test('apply refuses a live SQLite owner and never creates backup', {skip:process.platform!=='darwin'},t=>{
  const f=fixture(t),db=new DatabaseSync(f.file);try{
    assert.throws(()=>resetConversationHistory({projectRoot:f.root,apply:true}),{code:'RESET_DATABASE_IN_USE'});
    assert.equal(existsSync(path.join(f.data,'maintenance-backups')),false);
  }finally{db.close();}
});
test('offline isolated apply backs up original and removes only named histories', {skip:process.platform!=='darwin'},t=>{
  const f=fixture(t),paths=['runtime/dsh-home/sessions/workspace/session-test/history','runtime/dsh-home/storages/session_projcache/sessions/test.json','runtime/dsh-home/suna-bridge/contexts.json','logs/server.json','runtime/client-auth/client-openai.json','channels/accounts.json'];
  for(const rel of paths){const target=path.join(f.data,rel);mkdirSync(path.dirname(target),{recursive:true});writeFileSync(target,rel.endsWith('contexts.json')?'{}':'preserve-or-archive');}
  const before=inspectHistory(f.file),result=resetConversationHistory({projectRoot:f.root,apply:true});
  assert.equal(result.mode,'applied');assert.deepEqual(inspectHistory(path.join(result.backup,'book.sqlite')),before);assert.deepEqual(inspectHistory(f.file).preserved,before.preserved);
  assert.equal(existsSync(path.join(f.data,paths[0])),false);assert.equal(existsSync(path.join(result.backup,'files',paths[0])),true);
  assert.equal(readFileSync(path.join(f.data,'runtime/client-auth/client-openai.json'),'utf8'),'preserve-or-archive');assert.equal(readFileSync(path.join(f.data,'channels/accounts.json'),'utf8'),'preserve-or-archive');
  assert.deepEqual(JSON.parse(readFileSync(path.join(f.data,'runtime/dsh-home/suna-bridge/contexts.json'),'utf8')),{});
  assert.equal(JSON.parse(readFileSync(path.join(result.backup,'manifest.json'),'utf8')).status,'completed');
});
test('failed apply restores original DB and removes newly created context file', {skip:process.platform!=='darwin'},t=>{
  const f=fixture(t),before=inspectHistory(f.file);
  // Deliberately prevent logs/server.json creation, after the staged DB swap.
  writeFileSync(path.join(f.data,'logs'),'sentinel');
  assert.throws(()=>resetConversationHistory({projectRoot:f.root,apply:true}));
  assert.deepEqual(inspectHistory(f.file),before);
  assert.equal(existsSync(path.join(f.data,'runtime/dsh-home/suna-bridge/contexts.json')),false);
  assert.equal(readFileSync(path.join(f.data,'logs'),'utf8'),'sentinel');
  const backup=path.join(f.data,'maintenance-backups',readdirSync(path.join(f.data,'maintenance-backups'))[0]);
  assert.equal(JSON.parse(readFileSync(path.join(backup,'manifest.json'),'utf8')).status,'rolled-back');
});
test('live dedicated DSH pid blocks apply even if no database is open', {skip:process.platform!=='darwin'},t=>{
  const f=fixture(t),discovery=path.join(f.data,'runtime/dsh-home/suna-bridge/connection.json');mkdirSync(path.dirname(discovery),{recursive:true});writeFileSync(discovery,JSON.stringify({pid:process.pid}));
  assert.throws(()=>resetConversationHistory({projectRoot:f.root,apply:true}),{code:'RESET_DSH_PROCESS_RUNNING'});
  assert.equal(existsSync(path.join(f.data,'maintenance-backups')),false);
});
