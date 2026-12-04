import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile,stat,readdir,symlink} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createDshManagementJournal} from '../plugins/suna-dsh/plugin-management-journal.mjs';
const binding={targetId:'fixture-target',generation:'fixture-generation'};
const input=(extra={})=>({method:'dsh.configure',params:{...binding,expectedRevision:'fixture-revision',requestId:'fixture-request-0001',entryId:'include:fixture',changes:[{op:'set',path:['token'],value:'private-fixture-value'}],...extra}});
async function create(options={}){const directory=await mkdtemp(path.join(tmpdir(),'suna-management-journal-'));return{directory,journal:await createDshManagementJournal({directory,...binding,...options}),async remove(){await rm(directory,{recursive:true,force:true})}}}

test('pending summary is durable before dispatch, duplicate bodies execute once and secrets are never journalled',async()=>{
 const f=await create();try{
  let calls=0,finish;
  const settled=new Promise(resolve=>{finish=resolve});
  const dispatch=async()=>{calls++;const pending=JSON.parse(await readFile(path.join(f.directory,'operations.json'),'utf8'));assert.equal(pending.operations[0].state,'pending');await settled;return{application:'restart-required',restartReason:'no-hmr',changed:true,diagnostic:'do not expose'}};
  const initial=await f.journal.start(input(),dispatch);assert.equal(initial.state,'pending');
  assert.deepEqual(await f.journal.start(input(),dispatch),initial);
  await assert.rejects(f.journal.start(input({changes:[{op:'set',path:['token'],value:'other-value'}]}),dispatch),{code:'DSH_PLUGIN_CONFLICT'});
  finish();await f.journal.settled();
  const result=f.journal.read({...binding,requestId:'fixture-request-0001'});assert.equal(result.state,'completed');assert.equal(result.application,'restart-required');assert.equal(calls,1);
  const saved=await readFile(path.join(f.directory,'operations.json'),'utf8');assert(!saved.includes('private-fixture-value'));assert(!saved.includes('fixture-revision'));assert(!saved.includes('diagnostic'));assert(!saved.includes('changes'));assert.equal((await stat(path.join(f.directory,'operations.json'))).mode&0o777,0o600);
 }finally{await f.journal.close();await f.remove()}
});

test('an unconfirmed dispatch recovers as unknown after restart and is not automatically replayed',async()=>{
 const f=await create();try{
  await writeFile(path.join(f.directory,'operations.json'),JSON.stringify({version:1,operations:[{requestId:'fixture-request-0001',method:'dsh.configure',...binding,state:'pending',createdAt:'fixture-time',updatedAt:'fixture-time'}]}));
  const recovered=await createDshManagementJournal({directory:f.directory,...binding,generation:'new-generation'});
  assert.equal(recovered.list()[0].state,'unknown');
  let calls=0;
  await assert.rejects(recovered.start(input({generation:'new-generation'}),async()=>{calls++}),{code:'DSH_PLUGIN_RECEIPT_READ_ONLY'});
  assert.equal(calls,0);
  const unknown=recovered.read({...binding,generation:'new-generation',requestId:'missing-request-0001'});assert.equal(unknown.state,'unknown');assert.equal(unknown.error.code,'DSH_PLUGIN_OPERATION_UNKNOWN');await recovered.close();
 }finally{await f.journal.close();await f.remove()}
});

const bucket=id=>createHash('sha256').update(id).digest('hex')[0];
const request=n=>input({requestId:'fixture-receipt-'+String(n).padStart(5,'0')});
const query=n=>({...binding,requestId:request(n).params.requestId});
async function complete(journal,n){await journal.start(request(n),async()=>({application:'applied',changed:true}));await journal.settled()}
async function archiveFiles(directory){return(await readdir(path.join(directory,'completed'))).filter(n=>/^[0-9a-f]\.json$/.test(n))}

test('more than 256 completed operations continue through bounded archives; old IDs remain idempotent and queryable after restart',async()=>{
 const f=await create();let reopened;
 try{
  for(let i=0;i<300;i++)await complete(f.journal,i);
  assert.equal(f.journal.list().length,256);assert.equal(f.journal.read(query(0)).application,'applied');assert.equal(f.journal.read(query(299)).application,'applied');
  let replays=0;assert.equal((await f.journal.start(request(0),async()=>{replays++})).application,'applied');
  await assert.rejects(f.journal.start(input({...request(0).params,changes:[{path:['token'],op:'set',value:'changed-private-value'}]}),async()=>{replays++}),{code:'DSH_PLUGIN_CONFLICT'});
  const files=await archiveFiles(f.directory);assert(files.length>0&&files.length<=16);
  for(const name of ['operations.json',...(await readdir(path.join(f.directory,'completed'))).map(n=>'completed/'+n)]){
   const saved=await readFile(path.join(f.directory,name),'utf8');assert(!saved.includes('private-fixture-value'));assert(!saved.includes('changed-private-value'));assert(!saved.includes('fingerprint'));assert(!saved.includes('fixture-revision'));assert.equal((await stat(path.join(f.directory,name))).mode&0o777,0o600);
  }
  await f.journal.close();reopened=await createDshManagementJournal({directory:f.directory,...binding,generation:'next-generation'});
  assert.equal(reopened.read({...query(0),generation:'next-generation'}).state,'completed');
  await assert.rejects(reopened.start(input({...request(0).params,generation:'next-generation'}),async()=>{replays++}),{code:'DSH_PLUGIN_RECEIPT_READ_ONLY'});
  await reopened.start(input({...request(301).params,generation:'next-generation'}),async()=>({application:'applied'}));await reopened.settled();assert.equal(reopened.read({...query(301),generation:'next-generation'}).application,'applied');assert.equal(replays,0);
 }finally{await reopened?.close();await f.journal.close();await f.remove()}
});

test('a legacy v1 journal already containing 256 completed receipts migrates without deleting IDs or retaining unprovable mutation fingerprints',async()=>{
 const f=await create();let migrated;
 try{
  const timestamp='2026-11-08T00:00:00.000Z';const operations=Array.from({length:256},(_,n)=>({requestId:request(n).params.requestId,method:'dsh.configure',...binding,state:'completed',application:'applied',createdAt:timestamp,updatedAt:timestamp}));
  await writeFile(path.join(f.directory,'operations.json'),JSON.stringify({version:1,operations}),{mode:0o600});
  migrated=await createDshManagementJournal({directory:f.directory,...binding});await complete(migrated,300);assert.equal(migrated.list().length,256);assert.equal(migrated.read(query(0)).application,'applied');
  let calls=0;await assert.rejects(migrated.start(request(0),async()=>{calls++}),{code:'DSH_PLUGIN_RECEIPT_READ_ONLY'});assert.equal(calls,0);assert.equal(migrated.read(query(300)).state,'completed');
 }finally{await migrated?.close();await f.journal.close();await f.remove()}
});

test('unknown and pending receipts are never archived or evicted; only their real hot capacity blocks admission',async()=>{
 const f=await create({maximumOperations:2});let release;
 try{
  await f.journal.start(request(0),async()=>({state:'unknown'}));await f.journal.settled();
  const gate=new Promise(resolve=>{release=resolve});await f.journal.start(request(1),async()=>{await gate;return{application:'applied'}});
  let calls=0;await assert.rejects(f.journal.start(request(2),async()=>{calls++}),{code:'DSH_PLUGIN_BUSY'});assert.equal(calls,0);assert.equal(f.journal.read(query(0)).state,'unknown');assert.equal(f.journal.read(query(1)).state,'pending');assert.equal((await archiveFiles(f.directory)).length,0);
  release();await f.journal.settled();await complete(f.journal,2);assert.equal(f.journal.read(query(0)).state,'unknown');assert.equal(f.journal.read(query(1)).state,'completed');
  assert(JSON.parse(await readFile(path.join(f.directory,'operations.json'),'utf8')).operations.some(x=>x.requestId===query(0).requestId&&x.state==='unknown'));
 }finally{release?.();await f.journal.close();await f.remove()}
});

test('concurrent admissions archive serially, preserve prior receipts and dispatch each ID once',async()=>{
 const f=await create({maximumOperations:2});let release;
 try{
  await complete(f.journal,0);await complete(f.journal,1);const gate=new Promise(resolve=>{release=resolve});let calls=0;
  const run=async()=>{calls++;await gate;return{application:'applied'}};
  const values=await Promise.all([f.journal.start(request(2),run),f.journal.start(request(3),run),f.journal.start(request(2),run)]);assert(values.every(x=>x.state==='pending'));
  assert.equal(f.journal.list().length,2);assert.equal(f.journal.read(query(0)).state,'completed');assert.equal(f.journal.read(query(1)).state,'completed');release();await f.journal.settled();assert.equal(calls,2);
 }finally{release?.();await f.journal.close();await f.remove()}
});

test('archive count and byte budgets fail with a dedicated capacity result before dispatch and keep old receipts',async()=>{
 const ids=Array.from({length:100},(_,n)=>n).filter(n=>bucket(query(n).requestId)===bucket(query(0).requestId));assert(ids.length>=3);
 const f=await create({maximumOperations:1,maximumArchiveBucketOperations:1});
 try{
  await complete(f.journal,ids[0]);await complete(f.journal,ids[1]);let calls=0;
  await assert.rejects(f.journal.start(request(ids[2]),async()=>{calls++}),{code:'DSH_PLUGIN_RECEIPT_CAPACITY'});assert.equal(calls,0);assert.equal(f.journal.read(query(ids[0])).state,'completed');assert.equal(f.journal.read(query(ids[1])).state,'completed');
 }finally{await f.journal.close();await f.remove()}
 const small=await create({maximumOperations:1,maximumArchiveBucketBytes:1});try{await complete(small.journal,0);await assert.rejects(small.journal.start(request(1),async()=>assert.fail('must not dispatch')),{code:'DSH_PLUGIN_RECEIPT_CAPACITY'});assert.equal((await archiveFiles(small.directory)).length,0)}finally{await small.journal.close();await small.remove()}
});

test('archive write failure and hot-journal write failure retain reserved IDs and recover without redispatch',async()=>{
 for(const phase of ['archive','catalog-after-archive','hot-after-archive']){
  let armed=false,failed=false;
  const f=await create({maximumOperations:1,write:async(file,content)=>{
   const isArchive=/\/completed\/[0-9a-f]\.json$/.test(file),isCatalog=file.endsWith('/completed/index.json');
   const selected=phase==='archive'?isArchive:phase==='catalog-after-archive'?isCatalog&&Object.values(JSON.parse(content).buckets).some(x=>x.count>0):file.endsWith('/operations.json')&&JSON.parse(content).operations.length===0;
   if(armed&&!failed&&selected){failed=true;throw Error('synthetic archive failure')}
   await writeFile(file,content,{mode:0o600});
  }});let reopened;
  try{
   await complete(f.journal,0);armed=true;let calls=0;await assert.rejects(f.journal.start(request(1),async()=>{calls++}),{code:'DSH_PLUGIN_PROFILE_WRITE_FAILED'});assert.equal(calls,0);assert.equal(f.journal.read(query(0)).state,'completed');
   await f.journal.close();reopened=await createDshManagementJournal({directory:f.directory,...binding,generation:'restart-after-failure',maximumOperations:1});assert.equal(reopened.read({...query(0),generation:'restart-after-failure'}).state,'completed');
   await assert.rejects(reopened.start(input({...request(0).params,generation:'restart-after-failure'}),async()=>{calls++}),{code:'DSH_PLUGIN_RECEIPT_READ_ONLY'});
   await reopened.start(input({...request(1).params,generation:'restart-after-failure'}),async()=>{calls++;return{application:'applied'}});await reopened.settled();assert.equal(calls,1);
  }finally{await reopened?.close();await f.journal.close();await f.remove()}
 }
});

test('lost or inconsistent archive indexes and missing shards fail closed instead of releasing old IDs',async()=>{
 for(const damage of ['lost-index','lost-shard','changed-shard','changed-index']){
  const f=await create({maximumOperations:1});let reopened;
  try{
   await complete(f.journal,0);await complete(f.journal,1);await f.journal.close();const index=path.join(f.directory,'completed/index.json'),shard=path.join(f.directory,'completed',bucket(query(0).requestId)+'.json');
   if(damage==='lost-index')await rm(index);else if(damage==='lost-shard')await rm(shard);else if(damage==='changed-shard'){const v=JSON.parse(await readFile(shard,'utf8'));v.operations[0].changed=false;await writeFile(shard,JSON.stringify(v))}else{const v=JSON.parse(await readFile(index,'utf8'));v.buckets[bucket(query(0).requestId)].count++;await writeFile(index,JSON.stringify(v))}
   if(damage==='lost-index')await assert.rejects(createDshManagementJournal({directory:f.directory,...binding,maximumOperations:1}),{code:'DSH_PLUGIN_PROFILE_INVALID'});
   else{reopened=await createDshManagementJournal({directory:f.directory,...binding,maximumOperations:1});assert.throws(()=>reopened.read(query(0)),{code:'DSH_PLUGIN_PROFILE_INVALID'});await assert.rejects(reopened.start(request(0),async()=>assert.fail('old ID must never dispatch')),{code:'DSH_PLUGIN_PROFILE_INVALID'})}
  }finally{await reopened?.close();await f.journal.close();await f.remove()}
 }
});

test('archive symlinks cannot redirect receipt reads or writes outside the owned journal',async()=>{
 const f=await create({maximumOperations:1});try{
  await complete(f.journal,0);await complete(f.journal,1);const shard=path.join(f.directory,'completed',bucket(query(0).requestId)+'.json'),outside=path.join(f.directory,'outside.json');await writeFile(outside,'{}');await rm(shard);await symlink(outside,shard);
  assert.throws(()=>f.journal.read(query(0)),{code:'DSH_PLUGIN_PROFILE_INVALID'});await assert.rejects(f.journal.start(request(0),async()=>assert.fail('must not dispatch')),{code:'DSH_PLUGIN_PROFILE_INVALID'});assert.equal(await readFile(outside,'utf8'),'{}');
 }finally{await f.journal.close();await f.remove()}
});

test('failed initial journal write prevents dispatch; a failed completion write remains unknown',async()=>{
 let writes=0,calls=0;
 const first=await create({write:async()=>{throw new Error('private-path secret-token')}});
 try{await assert.rejects(first.journal.start(input(),async()=>{calls++}),{code:'DSH_PLUGIN_PROFILE_WRITE_FAILED'});assert.equal(calls,0)}finally{await first.journal.close();await first.remove()}
 const second=await create({write:async(file,content)=>{writes++;if(writes===2)throw new Error('private completion failure');await writeFile(file,content,{mode:0o600})}});
 try{await second.journal.start(input(),async()=>({application:'applied'}));await second.journal.settled();const result=second.journal.read({...binding,requestId:'fixture-request-0001'});assert.equal(result.state,'unknown');assert.equal(result.error.code,'DSH_PLUGIN_OPERATION_UNKNOWN');assert.equal(JSON.parse(await readFile(path.join(second.directory,'operations.json'),'utf8')).operations[0].state,'pending')}finally{await second.journal.close();await second.remove()}
});

test('arbitrary SDK exceptions become unknown with fixed text; known precommit conflicts are failed results',async()=>{
 const f=await create();try{
  await f.journal.start(input(),async()=>{throw new Error('Authorization Bearer private-token /private/path')});await f.journal.settled();
  const unknown=f.journal.read({...binding,requestId:'fixture-request-0001'});assert.equal(unknown.state,'unknown');assert(!JSON.stringify(unknown).includes('private-token'));assert(!JSON.stringify(unknown).includes('/private/path'));
  await f.journal.start(input({requestId:'fixture-request-0002'}),async()=>{throw Object.assign(new Error('private details'),{code:'DSH_PLUGIN_CONFLICT'})});await f.journal.settled();const conflict=f.journal.read({...binding,requestId:'fixture-request-0002'});assert.equal(conflict.state,'completed');assert.equal(conflict.application,'failed');assert.equal(conflict.error.code,'DSH_PLUGIN_CONFLICT');
 }finally{await f.journal.close();await f.remove()}
});

test('queued cancellation keeps the original request and skips dispatch; active cancellation reports only the original real result',async()=>{
 const f=await create();try{
  let release,entered;const gate=new Promise(resolve=>{release=resolve}),began=new Promise(resolve=>{entered=resolve});
  await f.journal.start(input(),async()=>{entered();await gate;return{application:'applied'}});await began;
  let secondCalls=0,cancelCalls=0;
  await f.journal.start(input({requestId:'fixture-request-0002'}),async()=>{secondCalls++;return{application:'applied'}});
  const queued=await f.journal.cancel({...binding,requestId:'fixture-request-0002'},async()=>{cancelCalls++});assert.equal(queued.requestId,'fixture-request-0002');assert.equal(queued.state,'pending');
  const active=await f.journal.cancel({...binding,requestId:'fixture-request-0001'},async()=>{cancelCalls++});assert.equal(active.state,'pending','cancel dispatch does not claim restoration');
  release();await f.journal.settled();assert.equal(secondCalls,0);assert.equal(cancelCalls,1);assert.equal(f.journal.read({...binding,requestId:'fixture-request-0002'}).application,'cancelled');assert.equal(f.journal.read({...binding,requestId:'fixture-request-0001'}).application,'applied');assert.equal(f.journal.list().length,2);
 }finally{await f.journal.close();await f.remove()}
});
