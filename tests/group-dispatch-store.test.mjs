import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Worker} from 'node:worker_threads';
import {createGroupDispatchStore} from '../src/core/group-dispatch-store.mjs';

const scope={conversationId:'group-a',characterId:'role-a'};
const input=(sourceId,extra={})=>({...scope,sourceId,...extra});
function memory(t,options={}){const db=new DatabaseSync(':memory:');t.after(()=>db.close());return {db,store:createGroupDispatchStore({db,...options})};}
const rows=db=>db.prepare('SELECT * FROM group_dispatch ORDER BY conversation_id,character_id,source_id').all();

test('source admission is durable CAS per role and conversation, including denied admission',t=>{
  const {store}=memory(t);
  assert.deepEqual([store.admit(input('one')).created,store.admit(input('one')).created],[true,false]);
  assert.equal(store.admit(input('one',{characterId:'role-b'})).admitted,true);
  assert.equal(store.admit(input('one',{conversationId:'group-b'})).admitted,true);
  const denied=store.admit(input('denied',{eligible:false,reason:'account-unavailable'}));
  assert.equal(denied.created,true);assert.equal(denied.admitted,false);assert.equal(denied.entry.state,'skipped');
  const retry=store.admit(input('denied',{eligible:true,route:'direct'}));
  assert.equal(retry.created,false);assert.equal(retry.admitted,false);assert.equal(retry.entry.reason,'account-unavailable');
});

test('the first role delivery freezes its exact outlet lease and duplicate receipts cannot refresh it',t=>{
  const {store}=memory(t),old={accountId:'a',generation:'old'};
  store.admit(input('one',{replyLease:old}));
  store.admit(input('one',{replyLease:{accountId:'a',generation:'new'}}));
  assert.deepEqual(JSON.parse(store.get('group-a','role-a','one').reply_lease),old);
  store.admit(input('null',{replyLease:null}));
  assert.equal(store.get('group-a','role-a','null').reply_lease,'null');
});

test('additive migration upgrades early development dispatch records without changing their outcome',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(`CREATE TABLE group_dispatch(conversation_id TEXT,character_id TEXT,source_id TEXT,state TEXT,route TEXT,automatic INTEGER,run_id TEXT,root_id TEXT,reason TEXT,created_at TEXT,updated_at TEXT,PRIMARY KEY(conversation_id,character_id,source_id));
    INSERT INTO group_dispatch VALUES('group-a','role-a','old','skipped','ambient',1,NULL,NULL,'disabled','before','before');`);
  const store=createGroupDispatchStore({db});
  assert.equal(store.get('group-a','role-a','old').state,'skipped');
  assert.equal(store.get('group-a','role-a','old').reply_lease,null);
  assert.equal(store.admit(input('old',{eligible:true})).created,false);
  store.admit(input('new',{replyLease:{generation:'fresh'}}));
  assert.equal(JSON.parse(store.get('group-a','role-a','new').reply_lease).generation,'fresh');
});

test('claim consumes every batch member once, while another role can consume the same source',t=>{
  const {store}=memory(t);
  for(const characterId of ['role-a','role-b'])for(const sourceId of ['first','last'])store.admit(input(sourceId,{characterId}));
  assert.deepEqual(store.claim({...scope,sourceIds:['first','first','missing','last'],runId:'batch'}),['first','last']);
  assert.deepEqual(store.claim({...scope,sourceIds:['first','last'],runId:'duplicate'}),[]);
  assert.deepEqual(store.claim({...scope,characterId:'role-b',sourceIds:['first','last'],runId:'other-role'}),['first','last']);
  assert.equal(store.get('group-a','role-a','first').run_id,'batch');
  assert.equal(store.get('group-a','role-b','first').run_id,'other-role');
});

test('a direct run absorbs pending ambient sources without stealing an already queued batch',t=>{
  const {store}=memory(t);
  for(const sourceId of ['old','recent'])store.admit(input(sourceId));
  store.admit(input('mention',{route:'direct'}));
  assert.deepEqual(store.claim({...scope,sourceIds:['old','recent','mention'],runId:'direct',route:'direct'}),['old','recent','mention']);
  for(const sourceId of ['old','recent','mention'])assert.equal(store.get('group-a','role-a',sourceId).route,'direct');
  store.admit(input('already-queued'));
  store.claim({...scope,sourceIds:['already-queued'],runId:'ambient'});
  assert.deepEqual(store.claim({...scope,sourceIds:['already-queued'],runId:'later-direct',route:'direct'}),[]);
  assert.equal(store.get('group-a','role-a','already-queued').run_id,'ambient');
});

test('terminal consumption never revives through admission, claim, transition or recovery',t=>{
  const {store}=memory(t);
  for(const state of ['completed','silent','failed','cancelled','interrupted','skipped']){
    store.admit(input(state));store.claim({...scope,sourceIds:[state],runId:state});
    assert.equal(store.transition(state,'running'),1);assert.equal(store.transition(state,state,'finished'),1);
    assert.equal(store.transition(state,'running'),0);assert.equal(store.admit(input(state,{route:'direct'})).created,false);
    assert.deepEqual(store.claim({...scope,sourceIds:[state],runId:`retry-${state}`}),[]);
    assert.equal(store.get('group-a','role-a',state).state,state);
  }
  assert.equal(store.cancel({}),0);assert.equal(store.recover(),0);
  assert.throws(()=>store.transition('completed','pending'),TypeError);
});

test('cancel filters compose across conversation, role, ambient route and automatic origin',t=>{
  const {store}=memory(t);
  const cases=[
    input('pending'),input('queued'),input('running'),
    input('direct',{route:'direct'}),input('manual',{automatic:false}),
    input('other-role',{characterId:'role-b'}),input('other-group',{conversationId:'group-b'}),input('done')
  ];
  for(const value of cases)store.admit(value);
  for(const sourceId of ['queued','running','done'])store.claim({...scope,sourceIds:[sourceId],runId:sourceId});
  store.transition('running','running');store.transition('done','completed');
  assert.equal(store.cancel({...scope,ambientOnly:true,automaticOnly:true,reason:'disabled'}),3);
  for(const sourceId of ['pending','queued','running']){
    const entry=store.get('group-a','role-a',sourceId);assert.equal(entry.state,'cancelled');assert.equal(entry.reason,'disabled');
  }
  assert.equal(store.get('group-a','role-a','direct').state,'pending');
  assert.equal(store.get('group-a','role-a','manual').state,'pending');
  assert.equal(store.get('group-a','role-b','other-role').state,'pending');
  assert.equal(store.get('group-b','role-a','other-group').state,'pending');
  assert.equal(store.get('group-a','role-a','done').state,'completed');
  assert.equal(store.cancel({conversationId:'group-a'}),3);
  assert.equal(store.cancel({characterId:'role-a'}),1);
  assert.equal(store.cancel({}),0);
});

test('recovery interrupts every unfinished phase once while preserving completed consumption',t=>{
  const {store}=memory(t);
  for(const sourceId of ['pending','queued','running','complete'])store.admit(input(sourceId));
  for(const sourceId of ['queued','running','complete'])store.claim({...scope,sourceIds:[sourceId],runId:sourceId});
  store.transition('running','running');store.transition('complete','completed');
  assert.equal(store.recover(),3);assert.equal(store.recover(),0);
  for(const sourceId of ['pending','queued','running']){
    const entry=store.get('group-a','role-a',sourceId);assert.equal(entry.state,'interrupted');assert.equal(entry.reason,'process_interrupted');
    assert.deepEqual(store.claim({...scope,sourceIds:[sourceId],runId:'retry'}),[]);
  }
  assert.equal(store.get('group-a','role-a','complete').state,'completed');
});

test('automatic roots have a hard budget, idempotent run charges and independent conversation scopes',t=>{
  const {db,store}=memory(t);
  const turn=(runId,extra={})=>({conversationId:'group-a',rootId:'human-message',runId,limit:2,...extra});
  assert.equal(store.reserveAutoTurn(turn('one')),true);assert.equal(store.reserveAutoTurn(turn('one')),true);
  assert.equal(store.reserveAutoTurn(turn('one',{rootId:'different'})),false);
  assert.equal(store.reserveAutoTurn(turn('one',{conversationId:'group-b'})),false);
  assert.equal(store.reserveAutoTurn(turn('two')),true);assert.equal(store.reserveAutoTurn(turn('three')),false);
  assert.equal(store.reserveAutoTurn(turn('other-root',{rootId:'other'})),true);
  assert.equal(store.reserveAutoTurn(turn('other-group',{conversationId:'group-b'})),true);
  assert.equal(store.reserveAutoTurn(turn('zero',{rootId:'zero',limit:0})),false);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM group_auto_turns').get().count,4);
  for(const limit of [-1,1.5,NaN,Infinity,'2',Number.MAX_SAFE_INTEGER+1])assert.throws(()=>store.reserveAutoTurn(turn('invalid',{limit})),TypeError);
});

test('DSH admission records only the actual source IDs and cannot be overwritten by another admission',t=>{
  const {store}=memory(t);
  for(const sourceId of ['seen','not-in-input'])store.admit(input(sourceId));
  store.claim({...scope,sourceIds:['seen','not-in-input'],runId:'run'});
  store.markRuntimeStarted('run');
  assert.equal(store.markAdmitted('run',{admissionId:'dsh-message',sourceIds:['seen']}),1);
  assert.equal(store.get('group-a','role-a','seen').admission_id,'dsh-message');
  assert.equal(store.get('group-a','role-a','not-in-input').admission_id,null);
  assert.equal(store.markAdmitted('run',{admissionId:'other',sourceIds:['seen']}),0);
  store.transition('run','cancelled');
  assert.equal(store.markAdmitted('run',{admissionId:'late',sourceIds:['not-in-input']}),0);
});

test('only certainly unstarted automatic reservations can be released',t=>{
  const {store}=memory(t),reserve=runId=>store.reserveAutoTurn({conversationId:'group-a',rootId:'root',runId,limit:1});
  store.admit(input('queued'));store.claim({...scope,sourceIds:['queued'],runId:'queued'});
  assert.equal(reserve('queued'),true);store.transition('queued','cancelled');
  assert.equal(store.releaseUnstartedAutoTurn('queued'),true);
  store.admit(input('started'));store.claim({...scope,sourceIds:['started'],runId:'started'});
  assert.equal(reserve('started'),true);store.markRuntimeStarted('started');store.transition('started','failed');
  assert.equal(store.releaseUnstartedAutoTurn('started'),false);
  assert.equal(reserve('another'),false,'uncertain runtime admission keeps its budget');
});

test('store savepoints participate in an outer application rollback without leaking claims or budget',t=>{
  const {db,store}=memory(t);
  store.admit(input('existing'));
  db.exec('BEGIN');
  store.admit(input('new'));
  store.claim({...scope,sourceIds:['existing','new'],runId:'rolled-back'});
  store.transition('rolled-back','running');
  store.reserveAutoTurn({conversationId:'group-a',rootId:'root',runId:'rolled-back',limit:1});
  db.exec('ROLLBACK');
  assert.equal(store.get('group-a','role-a','new'),null);
  assert.equal(store.get('group-a','role-a','existing').state,'pending');
  assert.equal(store.get('group-a','role-a','existing').run_id,null);
  assert.equal(store.reserveAutoTurn({conversationId:'group-a',rootId:'root',runId:'replacement',limit:1}),true);
});

test('a failure halfway through a batch rolls back all its claims and leaves the outer transaction usable',t=>{
  let calls=0,throwAt=Infinity;
  const {db,store}=memory(t,{clock:()=>{if(++calls===throwAt)throw Error('fixture clock failure');return '2026-10-31T00:00:00.000Z';}});
  for(const sourceId of ['one','two'])store.admit(input(sourceId));
  db.exec('BEGIN');throwAt=calls+2;
  assert.throws(()=>store.claim({...scope,sourceIds:['one','two'],runId:'partial'}),/fixture clock failure/);
  assert(rows(db).every(row=>row.state==='pending'&&row.run_id===null));
  throwAt=Infinity;store.admit(input('outer-still-valid'));db.exec('COMMIT');
  assert.equal(store.get('group-a','role-a','outer-still-valid').state,'pending');
});

test('consumption and automatic root charges survive closing and reopening a real SQLite file',async t=>{
  const directory=await mkdtemp(path.join(tmpdir(),'group-dispatch-store-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));const file=path.join(directory,'book.sqlite');
  let db=new DatabaseSync(file),store=createGroupDispatchStore({db});
  store.admit(input('finished'));store.admit(input('unfinished'));
  store.claim({...scope,sourceIds:['finished'],runId:'finished-run'});store.transition('finished-run','silent');
  store.reserveAutoTurn({conversationId:'group-a',rootId:'root',runId:'charged',limit:1});db.close();
  db=new DatabaseSync(file);t.after(()=>db.close());store=createGroupDispatchStore({db});
  assert.equal(store.admit(input('finished')).created,false);assert.equal(store.get('group-a','role-a','finished').state,'silent');
  assert.equal(store.recover(),1);assert.equal(store.get('group-a','role-a','unfinished').state,'interrupted');
  assert.equal(store.reserveAutoTurn({conversationId:'group-a',rootId:'root',runId:'charged',limit:1}),true);
  assert.equal(store.reserveAutoTurn({conversationId:'group-a',rootId:'root',runId:'extra',limit:1}),false);
});

test('independent SQLite connections cannot overspend a shared automatic root under concurrent admission',async t=>{
  const directory=await mkdtemp(path.join(tmpdir(),'group-dispatch-concurrency-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));const file=path.join(directory,'book.sqlite'),db=new DatabaseSync(file);
  t.after(()=>db.close());db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');createGroupDispatchStore({db});
  const moduleUrl=new URL('../src/core/group-dispatch-store.mjs',import.meta.url).href;
  const code=`const {parentPort,workerData}=require('node:worker_threads');
    const {DatabaseSync}=require('node:sqlite');
    (async()=>{const {createGroupDispatchStore}=await import(workerData.moduleUrl);
      const db=new DatabaseSync(workerData.file);db.exec('PRAGMA busy_timeout=5000;');
      const store=createGroupDispatchStore({db});parentPort.postMessage({ready:true});
      parentPort.once('message',()=>{const accepted=[],errors=[];
        for(let i=0;i<12;i++){const runId='worker-'+workerData.index+'-'+i;
          try{if(store.reserveAutoTurn({conversationId:'group-a',rootId:'shared-root',runId,limit:5})){
            accepted.push(runId);if(!store.reserveAutoTurn({conversationId:'group-a',rootId:'shared-root',runId,limit:5}))errors.push('duplicate charge rejected');
          }}catch(error){errors.push(error.code+': '+error.message);}}
        db.close();parentPort.postMessage({accepted,errors});parentPort.close();});
    })().catch(error=>{parentPort.postMessage({fatal:error.message});parentPort.close();});`;
  const workers=Array.from({length:4},(_,index)=>new Worker(code,{eval:true,workerData:{file,moduleUrl,index}}));
  t.after(()=>Promise.all(workers.map(worker=>worker.terminate())));
  const completions=workers.map(worker=>new Promise((resolve,reject)=>{
    worker.on('error',reject);worker.on('message',message=>{if(message.fatal)reject(Error(message.fatal));else if(message.accepted)resolve(message);});
  }));
  await Promise.all(workers.map(worker=>new Promise((resolve,reject)=>{
    worker.on('error',reject);worker.on('message',message=>{if(message.ready)resolve();else if(message.fatal)reject(Error(message.fatal));});
  })));
  for(const worker of workers)worker.postMessage('start');
  const results=await Promise.all(completions);
  assert.deepEqual(results.flatMap(result=>result.errors),[]);
  assert.equal(results.flatMap(result=>result.accepted).length,5);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM group_auto_turns').get().count,5);
});
