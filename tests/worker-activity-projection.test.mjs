import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createWorkerTaskQueries} from '../src/core/worker-task-queries.mjs';
import {createBookService} from '../src/core/book-service.mjs';

async function fixture(t){
 const dataDir=await mkdtemp(path.join(tmpdir(),'suna-worker-summary-')),book=createBookService({dataDir}),db=new DatabaseSync(path.join(dataDir,'book.sqlite'));
 t.after(async()=>{db.close();await book.close();await rm(dataDir,{recursive:true,force:true});});
 const insert=db.prepare("INSERT INTO entities(kind,id,version,payload) VALUES('worker-task',?,?,?)");let index=0;
 return {book,db,insert:task=>insert.run('row-'+(++index),3,JSON.stringify(task))};
}
const base=(id,args={characterId:'aiko',conversationId:'welcome'})=>({id,type:'diary_cycle',args,status:'completed',createdAt:'2026-11-05T00:00:00Z'});

test('activity summaries preserve insertion order, undefined own fields, explicit nulls, strict filters and error redaction',async t=>{
 const f=await fixture(t);
 f.insert({...base('z-first'),error:{token:'fixture-token',nested:['Bearer fixture-secret',{message:'password=fixture-password'}],plain:'可见错误'},code:null,finishedAt:null});
 f.insert({...base('a-second',{characterId:'plana'}),error:null});
 f.insert({id:'third',args:[],status:false,type:0,code:{details:'json value'},createdAt:null,error:[null,1,true,'sk-abcdefghijklmnop']});
 const tasks=f.book.listActivities().tasks;assert.deepEqual(tasks.map(t=>t.id),['z-first','a-second','third']);
 assert.deepEqual(tasks[0],{id:'z-first',type:'diary_cycle',characterId:'aiko',conversationId:'welcome',status:'completed',code:null,error:{token:'[已隐藏]',nested:['Bearer [已隐藏]',{message:'password=[已隐藏]'}],plain:'可见错误'},createdAt:'2026-11-05T00:00:00Z',finishedAt:null});
 assert.equal(tasks[1].conversationId,undefined);assert.equal(tasks[1].code,undefined);assert.equal(tasks[1].error,null);assert.equal(Object.hasOwn(tasks[1],'finishedAt'),true);assert.equal(tasks[1].finishedAt,undefined);
 assert.deepEqual(tasks[2],{id:'third',type:0,characterId:undefined,conversationId:undefined,status:false,code:{details:'json value'},error:[null,1,true,'[已隐藏]'],createdAt:null,finishedAt:undefined});
 assert.deepEqual(f.book.listActivities({characterId:'aiko'}).tasks,[tasks[0]]);assert.deepEqual(f.book.listActivities({characterId:'plana'}).tasks,[tasks[1]]);assert.deepEqual(f.book.listActivities({characterId:'absent'}).tasks,[]);assert.deepEqual(f.book.listActivities({characterId:''}).tasks,tasks);
});
test('activity summaries retain missing/null args TypeError semantics and primitive args yield undefined fields',async t=>{
 for(const args of [undefined,null]){
  const f=await fixture(t);f.insert({...base('valid'),...(args===undefined?{args:undefined}:{args})});
  try{assert.throws(()=>f.book.listActivities(),TypeError);assert.throws(()=>f.book.listActivities({characterId:'absent'}),TypeError);}finally{f.db.prepare("DELETE FROM entities WHERE kind='worker-task'").run();} // malformed fixture also prevents the original close() from reading args
 }
 const f=await fixture(t);for(const args of [false,0,'string'])f.insert(base('primitive-'+String(args),args));
 assert.ok(f.book.listActivities().tasks.every(task=>Object.hasOwn(task,'characterId')&&task.characterId===undefined));
});
test('real-scale worker history never crosses JS as full payloads for listActivities or snapshot and stays untouched',async t=>{
 const f=await fixture(t),blob='fixture-large-private-worker-body:'.padEnd(384*1024,'x');
 f.db.exec('BEGIN');try{for(let i=0;i<264;i++)f.insert({...base('large-'+i),args:{characterId:i%2?'aiko':'plana',conversationId:'welcome',input:blob,snapshot:{untouched:true}},result:{keep:'full history'}});f.db.exec('COMMIT');}catch(e){f.db.exec('ROLLBACK');throw e;}
 const before=f.db.prepare("SELECT count(*) count,sum(length(payload)) bytes FROM entities WHERE kind='worker-task'").get();assert.ok(before.bytes>95*1024*1024);
 const original=JSON.parse;let largeParses=0;JSON.parse=function(value,...rest){if(typeof value==='string'&&value.length>64*1024)largeParses++;return original(value,...rest);};
 try{const all=f.book.listActivities().tasks;assert.equal(all.length,264);assert.equal(f.book.listActivities({characterId:'aiko'}).tasks.length,132);assert.equal(f.book.snapshot().background.tasks.length,264);}finally{JSON.parse=original;}
 assert.equal(largeParses,0,'only metadata, never the 95MiB args/result payload set, may cross the JS parser');
 assert.deepEqual(f.db.prepare("SELECT count(*) count,sum(length(payload)) bytes FROM entities WHERE kind='worker-task'").get(),before);
 const retained=JSON.parse(f.db.prepare("SELECT payload FROM entities WHERE kind='worker-task' ORDER BY rowid LIMIT 1").get().payload);assert.equal(retained.args.input,blob);assert.deepEqual(retained.result,{keep:'full history'});
});

test('startup, role withdrawal, conversation cancellation, dream history and shutdown leave terminal Worker bodies on disk',async t=>{
 const dataDir=await mkdtemp(path.join(tmpdir(),'suna-worker-lifecycle-'));
 const seed=createBookService({dataDir,testMode:true});await seed.close();
 const db=new DatabaseSync(path.join(dataDir,'book.sqlite'));
 let book;
 t.after(async()=>{await book?.close();db.close();await rm(dataDir,{recursive:true,force:true});});
 const insert=db.prepare("INSERT INTO entities(kind,id,version,payload) VALUES('worker-task',?,1,?)");
 const marker='large-frozen-worker-snapshot:',body=marker.padEnd(256*1024,'x');
 for(let i=0;i<32;i++){
   const id='stored-'+i;
   insert.run(id,JSON.stringify({id,engine:'suna-worker-v1',type:i===0?'dream':'tone',args:{characterId:'aiko',conversationId:'welcome'},
     status:'completed',steps:[{name:'dream',status:'completed',source:{body}}]}));
 }
 const original=JSON.parse;let fullParses=0;
 JSON.parse=function(value,...args){if(typeof value==='string'&&value.includes(marker))fullParses++;return original(value,...args);};
 try{
   // The previous startup listing alone parsed every historical row.
   for(const row of db.prepare("SELECT payload FROM entities WHERE kind='worker-task'").iterate())JSON.parse(row.payload);
   assert.equal(fullParses,32);fullParses=0;
   book=createBookService({dataDir,testMode:true});await book.start();
   book.revokeToolPermissions({characterId:'aiko'});book.cancelConversation('welcome');
   const dreams=book.getCharacterDreams({characterId:'aiko'});
   assert.equal(dreams.tasks[0].steps[0].name,'dream');
   await book.close();
   assert.equal(fullParses,0);
 }finally{JSON.parse=original;}
});

test('worker ID queries select only the requested authority and restart scopes',t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec('CREATE TABLE entities(kind TEXT,id TEXT,version INTEGER,payload TEXT,PRIMARY KEY(kind,id))');
 const tasks=createWorkerTaskQueries(db),insert=db.prepare("INSERT INTO entities VALUES('worker-task',?,1,?)");
 const put=(id,{type='tone',status='running',characterId='a',conversationId='c',triggerId='t',automatic=true,cancelRequested=false}={})=>
   insert.run(id,JSON.stringify({id,engine:'suna-worker-v1',type,status,args:{characterId,conversationId,source:{triggerId,automatic}},cancelRequested}));
 put('a');put('b',{characterId:'b'});put('manual',{automatic:false,triggerId:null});put('other',{conversationId:'another',triggerId:'other'});
 put('review',{type:'periodic_review'});put('resume',{type:'periodic_review',status:'interrupted'});
 put('do-not-resume',{type:'periodic_review',status:'interrupted',cancelRequested:true});put('history',{status:'completed'});
 const ids=rows=>rows.map(r=>r.id);
 assert.deepEqual(ids(tasks.byRoleTrigger('a')),['a','other','review']);
 assert.deepEqual(ids(tasks.byRoleTrigger('a','t')),['a','review']);
 assert.deepEqual(ids(tasks.byConversation('c',{automatic:true})),['a','b','review']);
 assert.deepEqual(ids(tasks.byConversation('c',{shutdown:true})),['a','b','manual']);
 assert.deepEqual(ids(tasks.recoveryIds()),['a','b','manual','other','review','resume']);
});
