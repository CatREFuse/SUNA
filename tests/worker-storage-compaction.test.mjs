import test from 'node:test';
import assert from 'node:assert/strict';
import {splitWorkerTask,restoreWorkerTask} from '../src/core/worker-task-storage.mjs';

const task={engine:'suna-worker-v1',args:{characterId:'a',input:'input'},request:{messages:[{role:'user',content:'private'}]},steps:[{name:'dream',status:'ready',source:{characterId:'a',sourceMessages:[{id:'trigger'}],frozenConvolution:'prior'},result:{saved:true},persistedResult:{saved:true}}],frozenSnapshot:{versions:{memory:1},evidence:['trigger']},diarySnapshots:{date:{state:'old'}},result:{message:'confirmed'}};
test('terminal storage preserves explicit retry checkpoints including failed and cancelled jobs',()=>{
  for(const status of ['failed','cancelled']){
    const source={...task,status},saved=splitWorkerTask(source);
    assert.equal(saved.task.frozenSnapshot,undefined);assert.deepEqual(restoreWorkerTask(saved.task,saved.checkpoint),source);
  }
  for(const status of ['running','queued','interrupted']){const source={...task,status};assert.equal(splitWorkerTask(source).task,source);}
});
test('completed job retains inspectable results and request while discarding completed-only frozen source',()=>{
  const source={...task,status:'completed'},saved=splitWorkerTask(source),restored=restoreWorkerTask(saved.task,saved.checkpoint);
  assert.equal(restored.frozenSnapshot,undefined);assert.deepEqual(restored.steps[0].source,{characterId:'a'});
  assert.deepEqual(restored.steps[0].result,source.steps[0].result);
  assert.deepEqual(restored.request,source.request);assert.deepEqual(restored.args,source.args);assert.deepEqual(restored.result,source.result);
  assert.equal(splitWorkerTask(saved.task).task,saved.task);
});

test('offline migration is read-only by default, backs up closed data and leaves no work on a second pass',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {spawnSync}=await import('node:child_process');
  const {mkdtemp,rm,readFile,stat}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {fileURLToPath}=await import('node:url');
  const dir=await mkdtemp(join(tmpdir(),'suna-offline-worker-')),file=join(dir,'book.sqlite'),backup=join(dir,'before.sqlite');
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const db=new DatabaseSync(file);db.exec('CREATE TABLE entities(kind TEXT,id TEXT,version INTEGER,payload TEXT,PRIMARY KEY(kind,id))');
  const value={...task,id:'failed',status:'failed'};
  db.prepare("INSERT INTO entities VALUES('worker-task','failed',1,?)").run(JSON.stringify(value));db.close();
  const run=(...flags)=>{const r=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/compact-worker-tasks.mjs',import.meta.url)),file,...flags],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);};
  const before=await readFile(file);assert.equal(run().changed,1);assert.deepEqual(await readFile(file),before);
  assert.equal(run('--apply','--backup',backup).changed,1);assert.equal((await stat(backup)).mode&0o077,0);
  const original=new DatabaseSync(backup,{readOnly:true}),after=new DatabaseSync(file,{readOnly:true});
  try{
    assert.deepEqual(JSON.parse(original.prepare('SELECT payload FROM entities').get().payload),value);
    const compact=JSON.parse(after.prepare('SELECT payload FROM entities').get().payload);
    assert.equal(compact.frozenSnapshot,undefined);
    assert.deepEqual(restoreWorkerTask(compact,after.prepare('SELECT checkpoint FROM worker_task_recovery').get().checkpoint),value);
  }finally{original.close();after.close();}
  assert.equal(run().changed,0);
});
