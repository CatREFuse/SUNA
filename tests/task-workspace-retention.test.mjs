import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {access,lstat,mkdir,mkdtemp,readFile,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as sleep} from 'node:timers/promises';
import test from 'node:test';
import {createBookService} from '../src/core/book-service.mjs';
import {createTaskWorkspaceRetention} from '../src/core/task-workspace-retention.mjs';

const hour = 3_600_000;
const settle = async check => {
  for (let index = 0; index < 400; index++) {
    const result = check();
    if (result) return result;
    await sleep(5);
  }
  assert.fail('background task did not settle');
};
const missing = file => assert.rejects(access(file),{code:'ENOENT'});
const reply = req => req.tools.send_message({content:'Synthetic task result',terminate:true});
function timeFixture() {
  let current = Date.parse('2026-12-04T00:00:00Z');
  const pending = new Map();
  return {
    clock:()=>new Date(current).toISOString(),
    timers:{
      setTimeout(handler,ms){const key=Symbol();pending.set(key,{handler,at:current+ms});return key;},
      clearTimeout(key){pending.delete(key);},
      setInterval(){return Symbol();},clearInterval(){},
    },
    advance(ms) {
      current += ms;
      // Run only timers already due. Newly scheduled ones are handled by the
      // next call, including when the task releases a cleanup pin at time 0.
      for (const [key,slot] of [...pending]) if (slot.at <= current && pending.delete(key)) slot.handler();
    },
  };
}

async function fixture(t,runner) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(),'suna-task-retention-')));
  const time = timeFixture();
  const directInputTimers = {now:()=>Date.now()*1000,setTimeout:(callback,ms)=>setTimeout(callback,Math.ceil(ms/1000))};
  const makeBook = () => createBookService({dataDir:root,runtime:{run:runner},clock:time.clock,builtinTimers:time.timers,directInputTimers});
  let book = makeBook();
  book.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false},groupScheduler:{enabled:false}});
  await book.start();
  const data = path.join(root,'book.sqlite');
  t.after(async () => {await book.close();await rm(root,{recursive:true,force:true});});
  return {
    get book(){return book;},root,time,
    task(uid) {
      const database = new DatabaseSync(data,{readOnly:true});
      try {
        const row=database.prepare("SELECT payload FROM entities WHERE kind='async-role-task' AND id=?").get(uid);
        return row && JSON.parse(row.payload);
      } finally {database.close();}
    },
    async restart(beforeOpen) {await book.close();beforeOpen?.(data);book=makeBook();await book.start();},
    send(text){return book.sendMessage({conversationId:'welcome',text});},
  };
}

test('accepted tasks snapshot the global setting and expire from their own persisted completion time', async t => {
  const accepted = [], workspaces = new Map();
  const f = await fixture(t,async req => {
    if (req.delegatedTask) {
      const {prompt,taskWorkspace} = JSON.parse(req.inputPrompt);
      workspaces.set(prompt,taskWorkspace);
      await writeFile(path.join(taskWorkspace,'proof.txt'),prompt);
      return req.tools.submit_task_result({text:'done'});
    }
    if (!req.tools.start_task) return reply(req);
    const prompt = `task-${accepted.length}`;
    accepted.push(await req.tools.start_task({prompt,callback_msg:'reply with result'}));
  });
  const initial = f.book.getSettings();
  assert.equal(initial.taskWorkspaceRetentionHours,24);
  assert.equal(f.book.snapshot().settings.taskWorkspaceRetentionHours,24);
  for (const invalid of [-1,1.5,'1',null,Number.MAX_SAFE_INTEGER+1])
    assert.throws(()=>f.book.setSettings({taskWorkspaceRetentionHours:invalid,expectedVersion:initial.version}),{code:'INVALID_SETTINGS'});
  const first = f.book.setSettings({taskWorkspaceRetentionHours:1,expectedVersion:initial.version});
  assert.throws(()=>f.book.setSettings({taskWorkspaceRetentionHours:0,expectedVersion:initial.version}),{code:'VERSION_CONFLICT'});
  await f.send('begin first task');
  await settle(()=>accepted[0] && f.task(accepted[0].uid)?.status==='delivered');
  assert.equal(f.task(accepted[0].uid).taskWorkspaceRetentionHours,1);
  f.book.setSettings({taskWorkspaceRetentionHours:0,expectedVersion:first.version});
  await f.send('begin second task');
  await settle(()=>accepted[1] && f.task(accepted[1].uid)?.status==='delivered');
  assert.equal(f.task(accepted[1].uid).taskWorkspaceRetentionHours,0);
  const older = workspaces.get('task-0'), newer = workspaces.get('task-1');
  f.time.advance(0);
  await missing(newer);
  assert.equal(await readFile(path.join(older,'proof.txt'),'utf8'),'task-0');
  f.time.advance(hour-1);
  await access(older);
  f.time.advance(1);
  await missing(older);
  assert.equal(f.task(accepted[0].uid).status,'delivered');
});

test('update_task keeps the same UID retention for all revisions, and failure retains the files until expiry', async t => {
  const paths = [];
  let accepted, releaseFirst;
  const oldActive = new Promise(resolve=>{releaseFirst=resolve;});
  const f = await fixture(t,async req => {
    if (req.delegatedTask) {
      const {prompt,taskWorkspace}=JSON.parse(req.inputPrompt);
      await writeFile(path.join(taskWorkspace,'revision.txt'),prompt);
      paths.push(taskWorkspace);
      if (prompt==='first') await oldActive;
      throw Object.assign(new Error('synthetic child failed'),{code:'FIXTURE_FAILURE'});
    }
    if (!req.tools.start_task) return reply(req);
    if (!accepted) accepted=await req.tools.start_task({prompt:'first',callback_msg:'reply with failure'});
    else {
      accepted=await req.tools.update_task({uid:accepted.uid,revision:1,prompt:'second'});
      return reply(req);
    }
  });
  t.after(releaseFirst);
  f.book.setSettings({taskWorkspaceRetentionHours:2});
  await f.send('begin original task');
  await settle(()=>paths[0]);
  const id=accepted.uid;
  f.book.setSettings({taskWorkspaceRetentionHours:0});
  await f.send('update the task');
  await settle(()=>accepted.revision===2);
  assert.equal(accepted.uid,id);
  assert.equal(f.task(id).taskWorkspaceRetentionHours,2);
  releaseFirst();
  await settle(()=>f.task(id)?.status==='failed');
  assert.equal(f.task(id).result.failure,'FIXTURE_FAILURE');
  assert.equal(paths.length,2);
  for (const workspace of paths) await access(workspace);
  f.time.advance(2*hour-1);
  for (const workspace of paths) await access(workspace);
  f.time.advance(1);
  for (const workspace of paths) await missing(workspace);
});

test('cancellation at zero hours cannot collect a running workspace until its executor settles', async t => {
  let accepted, workspace, releaseChild, canceled;
  const child = new Promise(resolve=>{releaseChild=resolve;});
  const f = await fixture(t,async req => {
    if (req.delegatedTask) {
      workspace=JSON.parse(req.inputPrompt).taskWorkspace;
      await writeFile(path.join(workspace,'still-active.txt'),'active');
      await child;
      req.signal.throwIfAborted();
    } else if (!accepted) accepted=await req.tools.start_task({prompt:'hold',callback_msg:'return'});
    else {
      canceled=await req.tools.cancel_task({uid:accepted.uid,revision:1});
      return reply(req);
    }
  });
  t.after(releaseChild);
  f.book.setSettings({taskWorkspaceRetentionHours:0});
  await f.send('hold the task');
  await settle(()=>workspace);
  await f.send('cancel it');
  await settle(()=>canceled);
  assert.equal(f.task(accepted.uid).status,'cancelled');
  f.time.advance(0);
  await access(workspace);
  releaseChild();
  for (let attempt=0;attempt<50;attempt++) {
    f.time.advance(0);
    if (!await access(workspace).then(()=>true,()=>false)) return;
    await sleep(5);
  }
  await missing(workspace);
});

test('restart recovers legacy default and protects unrelated, symlinked and future-revision entries', async t => {
  let accepted, workspace;
  const f=await fixture(t,async req=>{
    if (req.delegatedTask) {
      workspace=JSON.parse(req.inputPrompt).taskWorkspace;
      await writeFile(path.join(workspace,'original.txt'),'stored');
      return req.tools.submit_task_result({text:'done'});
    }
    if (!req.tools.start_task) return reply(req);
    accepted=await req.tools.start_task({prompt:'hold for restart',callback_msg:'return'});
  });
  f.book.setSettings({taskWorkspaceRetentionHours:0});
  await f.send('begin legacy workspace fixture');
  await settle(()=>accepted && f.task(accepted.uid)?.status==='delivered');
  const root=path.dirname(workspace), unrelated=path.join(root,'shared-search-cache');
  const future=path.join(root,accepted.uid+'-99'), orphan=path.join(root,randomUUID()+'-1');
  const target=path.join(f.root,'other-files'), link=path.join(workspace,'project-link');
  for (const folder of [unrelated,future,orphan,target]) await mkdir(folder);
  await writeFile(path.join(target,'untouched'),'outside');
  await symlink(target,link);
  // Modify only synthetic SQLite and restart from a record that predates the
  // retention preference; the current setting must not retroactively apply.
  f.book.setSettings({taskWorkspaceRetentionHours:24});
  await f.restart(data=>{
    const db=new DatabaseSync(data);
    try {db.prepare("UPDATE entities SET payload=json_remove(payload,'$.taskWorkspaceRetentionHours') WHERE kind='async-role-task' AND id=?").run(accepted.uid);}
    finally {db.close();}
    // Graceful shutdown respects the previous zero setting. Simulate a
    // legacy directory left by a prior interrupted process at its exact path.
  });
  await mkdir(workspace,{recursive:true});
  await writeFile(path.join(workspace,'original.txt'),'stored');
  await symlink(target,link);
  f.book.setSettings({taskWorkspaceRetentionHours:0});
  f.time.advance(24*hour-1);
  await f.restart();
  await access(workspace);
  f.time.advance(1);
  await missing(workspace);
  for (const folder of [unrelated,future,orphan]) await access(folder);
  assert.equal(await readFile(path.join(target,'untouched'),'utf8'),'outside');
});

test('an expired intentionally replaced workspace symlink is left alone', async t => {
  const dataDir=await realpath(await mkdtemp(path.join(tmpdir(),'suna-task-path-fence-')));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const time=timeFixture();
  let row={kind:'delegated',id:randomUUID(),revision:1,status:'running'};
  const retention=createTaskWorkspaceRetention({dataDir,readTask:()=>row,clock:time.clock,timers:time.timers});
  retention.start();
  const {workspace,release}=retention.acquire(row);
  await rm(workspace,{recursive:true});
  const outside=path.join(dataDir,'preserve');await mkdir(outside);
  await writeFile(path.join(outside,'marker'),'keep');
  await symlink(outside,workspace);
  row={...row,status:'failed',finishedAt:time.clock(),taskWorkspaceRetentionHours:0};
  retention.noteTask(row);release();time.advance(0);retention.close();
  assert((await lstat(workspace)).isSymbolicLink());
  assert.equal(await readFile(path.join(outside,'marker'),'utf8'),'keep');
});

test('shutdown preserves an interrupted active task and restart resumes its original workspace', async t => {
  let accepted, firstPath, resumedPath, interrupted;
  const f=await fixture(t,async req=>{
    if (req.delegatedTask) {
      const {taskWorkspace}=JSON.parse(req.inputPrompt);
      if (!firstPath) {
        firstPath=taskWorkspace;
        await writeFile(path.join(firstPath,'before-shutdown.txt'),'checkpoint');
        interrupted=new Promise(resolve=>req.signal.addEventListener('abort',resolve,{once:true}));
        await interrupted;
        req.signal.throwIfAborted();
      }
      resumedPath=taskWorkspace;
      assert.equal(await readFile(path.join(resumedPath,'before-shutdown.txt'),'utf8'),'checkpoint');
      return req.tools.submit_task_result({text:'resumed'});
    }
    if (!req.tools.start_task) return reply(req);
    accepted=await req.tools.start_task({prompt:'resume work',callback_msg:'return'});
  });
  f.book.setSettings({taskWorkspaceRetentionHours:1});
  await f.send('start background work');
  await settle(()=>Boolean(interrupted));
  f.book.setSettings({taskWorkspaceRetentionHours:0});
  await f.restart();
  await settle(()=>accepted&&f.task(accepted.uid)?.status==='delivered');
  assert.equal(resumedPath,firstPath);
  assert.equal(f.task(accepted.uid).taskWorkspaceRetentionHours,1);
  await access(resumedPath);
  f.time.advance(hour);
  await missing(resumedPath);
});

test('the workbench root must be a real managed directory, and very long durations remain representable', async t => {
  const dataDir=await realpath(await mkdtemp(path.join(tmpdir(),'suna-task-root-fence-')));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const time=timeFixture();
  let row={kind:'delegated',id:randomUUID(),revision:1,status:'running'};
  const options={dataDir,readTask:()=>row,clock:time.clock,timers:time.timers};
  const root=path.join(dataDir,'async-task-workspace');
  const other=path.join(dataDir,'other');await mkdir(other);
  await symlink(other,root);
  const blocked=createTaskWorkspaceRetention(options);
  blocked.start();
  assert.throws(()=>blocked.acquire(row),{code:'TASK_WORKSPACE_UNAVAILABLE'});
  blocked.close();
  assert((await lstat(root)).isSymbolicLink());
  await rm(root);
  const retention=createTaskWorkspaceRetention(options);
  retention.start();
  const {workspace,release}=retention.acquire(row);
  row={...row,status:'delivered',finishedAt:time.clock(),taskWorkspaceRetentionHours:Number.MAX_SAFE_INTEGER};
  release();
  time.advance(2_147_483_647);
  await access(workspace);
  retention.close();
});

test('expiry follows the completion timestamp and does not touch a concurrent task', async t => {
  const accepted=[], active=new Map(), releases=new Map();
  const f=await fixture(t, async req=>{
    if (req.delegatedTask) {
      const {prompt,taskWorkspace}=JSON.parse(req.inputPrompt);
      await new Promise(resolve=>{active.set(prompt,taskWorkspace);releases.set(prompt,resolve);});
      return req.tools.submit_task_result({text:'done'});
    }
    if (!req.tools.start_task) return reply(req);
    accepted.push(await req.tools.start_task({prompt:`parallel-${accepted.length}`,callback_msg:'return'}));
  });
  t.after(()=>{for(const release of releases.values())release();});
  f.book.setSettings({taskWorkspaceRetentionHours:1});
  await f.send('start parallel task one');
  await settle(()=>active.has('parallel-0'));
  await f.send('start parallel task two');
  await settle(()=>active.has('parallel-1'));
  f.time.advance(3*hour);
  releases.get('parallel-0')();
  await settle(()=>f.task(accepted[0].uid)?.status==='delivered');
  assert.equal(new Date(f.task(accepted[0].uid).finishedAt).valueOf()-new Date(f.task(accepted[0].uid).acceptedAt).valueOf(),3*hour);
  f.time.advance(hour-1);
  await access(active.get('parallel-0'));
  f.time.advance(1);
  await missing(active.get('parallel-0'));
  await access(active.get('parallel-1'));
  releases.get('parallel-1')();
  await settle(()=>f.task(accepted[1].uid)?.status==='delivered');
});

test('an already-authorized task reusing a retained project protects it while active', async t => {
  const dataDir=await realpath(await mkdtemp(path.join(tmpdir(),'suna-shared-task-path-')));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const time=timeFixture();
  let row={kind:'delegated',id:randomUUID(),revision:1,status:'running'};
  const retention=createTaskWorkspaceRetention({dataDir,readTask:()=>row,clock:time.clock,timers:time.timers});
  retention.start();
  const {workspace,release}=retention.acquire(row);
  const nested=path.join(workspace,'project');await mkdir(nested);
  const endUse=retention.protectActiveProject(nested);
  assert.equal(typeof endUse,'function');
  row={...row,status:'delivered',finishedAt:time.clock(),taskWorkspaceRetentionHours:0};
  release();time.advance(0);
  await access(nested);
  endUse();time.advance(0);
  await missing(workspace);
  retention.close();
});
