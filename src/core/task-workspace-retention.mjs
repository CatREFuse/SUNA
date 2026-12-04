import {lstatSync,mkdirSync,readdirSync,realpathSync,rmSync} from 'node:fs';
import path from 'node:path';

export const DEFAULT_TASK_WORKSPACE_RETENTION_HOURS = 24;
export const validTaskWorkspaceRetention = value => Number.isSafeInteger(value) && value >= 0;
export const taskWorkspaceRetentionHours = value => validTaskWorkspaceRetention(value) ? value : DEFAULT_TASK_WORKSPACE_RETENTION_HOURS;

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const taskId = new RegExp(`^${uuid}$`, 'u');
const directoryName = new RegExp(`^(${uuid})-([1-9][0-9]*)$`, 'u');
const terminal = new Set(['delivered','delivery-unknown','failed','suppressed','cancelled']);
const maxTimerDelay = 2_147_483_647n;
const retryDelay = 60_000n;
const unavailable = () => Object.assign(new Error('任务私有工作区无法安全访问'), {code:'TASK_WORKSPACE_UNAVAILABLE'});
const inode = stat => `${stat.dev}:${stat.ino}`;
function statDirectory(file) {
  try {
    const stat = lstatSync(file,{bigint:true});
    return stat.isDirectory() && !stat.isSymbolicLink() ? stat : null;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}
function workspaceDeadline(task) {
  if (task?.kind !== 'delegated' || !terminal.has(task.status)) return null;
  const finished = Date.parse(task.finishedAt);
  if (!Number.isFinite(finished)) return null;
  return BigInt(finished) + BigInt(taskWorkspaceRetentionHours(task.taskWorkspaceRetentionHours)) * 3_600_000n;
}

export function createTaskWorkspaceRetention({dataDir,readTask,clock,timers={},onError=()=>{}}) {
  const data = realpathSync(dataDir);
  const root = path.join(data,'async-task-workspace');
  const dataIdentity = inode(statDirectory(data));
  const directories = new Map();
  const setTimer = timers.setTimeout ?? setTimeout;
  const clearTimer = timers.clearTimeout ?? clearTimeout;
  let rootIdentity, timer, started = false, closed = false;

  function checkedRoot(create = false) {
    const dataStat = statDirectory(data);
    if (!dataStat || inode(dataStat) !== dataIdentity) throw unavailable();
    let stat = statDirectory(root);
    if (stat === undefined && !rootIdentity) {
      if (!create) return false;
      mkdirSync(root,{mode:0o700});
      stat = statDirectory(root);
    }
    if (!stat || realpathSync(root) !== root || rootIdentity && inode(stat) !== rootIdentity) throw unavailable();
    rootIdentity ??= inode(stat);
    return true;
  }

  function noteTask(task) {
    const deadline = workspaceDeadline(task);
    let tracked = false;
    for (const item of directories.values()) {
      if (item.id !== task?.id) continue;
      item.deadline = deadline;
      tracked = true;
    }
    if (tracked) schedule();
  }

  function schedule() {
    if (!started || closed) return;
    clearTimer(timer);
    timer = undefined;
    const now = Date.parse(clock());
    if (!Number.isFinite(now)) return;
    let earliest;
    for (const item of directories.values()) {
      if (item.pins || item.deadline === null) continue;
      const next = item.retryAt && item.retryAt > item.deadline ? item.retryAt : item.deadline;
      if (earliest === undefined || next < earliest) earliest = next;
    }
    if (earliest === undefined) return;
    const remaining = earliest - BigInt(now);
    timer = setTimer(() => {timer = undefined; sweep();}, Number(remaining < 0n ? 0n : remaining > maxTimerDelay ? maxTimerDelay : remaining));
    timer?.unref?.();
  }

  function sweep() {
    const now = Date.parse(clock());
    if (!Number.isFinite(now)) return;
    const when = BigInt(now);
    for (const [name,item] of directories) {
      if (item.pins || item.deadline === null || item.deadline > when || item.retryAt && item.retryAt > when) continue;
      // Read the committed task again. Aborted runs, updated revisions and
      // records without a proven terminal timestamp are never expired.
      const task = readTask(item.id);
      item.deadline = workspaceDeadline(task);
      if (item.deadline === null || item.deadline > when) continue;
      if (!Number.isSafeInteger(task.revision) || task.revision < item.revision) {
        item.deadline = null;
        continue;
      }
      try {
        if (!checkedRoot()) continue;
        const target = path.join(root,name);
        const stat = statDirectory(target);
        if (stat && inode(stat) === item.identity) rmSync(target,{recursive:true,force:true});
        // A replaced entry is not the workspace that this service owns.
        directories.delete(name);
      } catch (error) {
        item.retryAt = when + retryDelay;
        onError(error.code ?? 'TASK_WORKSPACE_CLEANUP_FAILED');
      }
    }
    schedule();
  }

  function start() {
    if (started || closed) return;
    started = true;
    try {
      if (checkedRoot()) {
        for (const entry of readdirSync(root,{withFileTypes:true})) {
          const match = directoryName.exec(entry.name);
          if (!match || !entry.isDirectory() || entry.isSymbolicLink()) continue;
          const [,id,rawRevision] = match;
          const revision = Number(rawRevision), task = readTask(id);
          if (!Number.isSafeInteger(revision) || task?.kind !== 'delegated' || !Number.isSafeInteger(task.revision) || task.revision < revision) continue;
          const stat = statDirectory(path.join(root,entry.name));
          if (stat) directories.set(entry.name,{id,revision,identity:inode(stat),deadline:workspaceDeadline(task)});
        }
      }
    } catch (error) { onError(error.code ?? 'TASK_WORKSPACE_DISCOVERY_FAILED'); }
    sweep();
  }

  function acquire(task) {
    if (closed || task.kind !== 'delegated' || !taskId.test(task.id) || !Number.isSafeInteger(task.revision) || task.revision < 1) throw unavailable();
    checkedRoot(true);
    const name = `${task.id}-${task.revision}`;
    const workspace = path.join(root,name);
    try { mkdirSync(workspace,{mode:0o700}); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = statDirectory(workspace);
    const recorded = directories.get(name);
    if (!stat || realpathSync(workspace) !== workspace || recorded && recorded.identity !== inode(stat)) throw unavailable();
    const item = recorded ?? {id:task.id,revision:task.revision,identity:inode(stat),deadline:null};
    directories.set(name,item);
    return {workspace,release:pin(item)};
  }

  function pin(item) {
    item.pins = (item.pins ?? 0) + 1;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      item.pins--;
      noteTask(readTask(item.id));
    };
  }

  function protectActiveProject(project) {
    // The caller has already authorized the project. Protect only a known
    // workspace reused as that task's working directory or an ancestor of it.
    const relative = path.relative(root,project);
    const name = relative.split(path.sep)[0];
    const item = directories.get(name);
    if (item && !path.isAbsolute(relative)) return pin(item);
  }

  function close() {
    closed = true;
    clearTimer(timer);
    sweep();
  }

  return {acquire,protectActiveProject,noteTask,start,close};
}
