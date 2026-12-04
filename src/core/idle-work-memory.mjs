import {formatEventMessageXml} from './event-message.mjs';

export const IDLE_MEMORY_SOURCE = 'idle-work-memory';
export const IDLE_MEMORY_EVENT_MESSAGE = formatEventMessageXml({
  kind: IDLE_MEMORY_SOURCE,
  source: 'system',
  body: '根据刚才的对话内容，新增加一条工作记忆',
});
export const IDLE_MEMORY_TTM = IDLE_MEMORY_EVENT_MESSAGE;

export function createIdleWorkMemory({db, clock, timers = {}, dispatch, onError}) {
  // Separate column so final run snapshots cannot overwrite an earlier committed write.
  if (!db.prepare('PRAGMA table_info(runs)').all().some(column => column.name === 'work_memory_id'))
    db.exec('ALTER TABLE runs ADD COLUMN work_memory_id TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS idle_work_memory(
    character_id TEXT NOT NULL, conversation_id TEXT NOT NULL, run_id TEXT NOT NULL, message_id TEXT NOT NULL,
    sequence INTEGER NOT NULL, due_at INTEGER NOT NULL, state TEXT NOT NULL,
    PRIMARY KEY(character_id, conversation_id),
    FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE
  )`);
  const get = db.prepare('SELECT * FROM idle_work_memory WHERE character_id=? AND conversation_id=?');
  const memory = db.prepare('SELECT work_memory_id AS id FROM runs WHERE id=?');
  const save = db.prepare(`INSERT INTO idle_work_memory VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(character_id,conversation_id) DO UPDATE SET run_id=excluded.run_id,message_id=excluded.message_id,
    sequence=excluded.sequence,due_at=excluded.due_at,state=excluded.state
    WHERE excluded.sequence>=idle_work_memory.sequence AND excluded.message_id!=idle_work_memory.message_id`);
  const setState = db.prepare('UPDATE idle_work_memory SET state=? WHERE character_id=? AND conversation_id=? AND message_id=?');
  const alarms = new Map(), arm = timers.setTimeout ?? setTimeout, disarm = timers.clearTimeout ?? clearTimeout;
  let closed = false;
  function sync(role, conv) {
    if (closed) return;
    const key = JSON.stringify([role,conv]), old = alarms.get(key);
    if (old !== undefined) {disarm(old); alarms.delete(key);}
    const row = get.get(role,conv);
    if (row?.state !== 'pending') return;
    const timer = arm(() => {
      alarms.delete(key);
      if (closed) return;
      const live = get.get(role,conv);
      if (live?.state !== 'pending') return;
      if (Date.parse(clock()) < live.due_at) return sync(role,conv);
      try {
        dispatch(live);
        setState.run('dispatched',role,conv,live.message_id);
      } catch (error) {
        setState.run('failed',role,conv,live.message_id);
        onError(error, live);
      }
    }, Math.max(0,row.due_at-Date.parse(clock())));
    timer?.unref?.();
    alarms.set(key,timer);
  }
  function received(message) {
    if (closed || message.role !== 'assistant' || message.sender?.type !== 'character' || !message.runId ||
        message.status !== 'delivered' || ['manual','plugin','system-error'].includes(message.source?.type)) return;
    const role=message.sender.id, conv=message.conversationId;
    const row=save.run(role,conv,message.runId,message.id,message.sequence,Date.parse(clock())+120_000,
      memory.get(message.runId)?.id?'written':'pending');
    if (row.changes) queueMicrotask(()=>sync(role,conv));
  }
  function wrote(role,conv,runId,memoryId) {
    if (!runId || !conv) return;
    db.prepare('UPDATE runs SET work_memory_id=COALESCE(work_memory_id,?) WHERE id=? AND character_id=? AND conversation_id=?')
      .run(memoryId,runId,role,conv);
    const row=get.get(role,conv);
    if (row?.run_id!==runId) return;
    setState.run('written',role,conv,row.message_id);
    queueMicrotask(()=>sync(role,conv));
  }
  function current(role,conv,source) {
    const row=get.get(role,conv);
    return source?.type===IDLE_MEMORY_SOURCE && !!row && row.message_id===source.originMessageId &&
      row.run_id===source.originRunId && row.sequence===source.originSequence &&
      ['pending','dispatched'].includes(row.state) && !memory.get(row.run_id)?.id;
  }
  return {received,wrote,current,writtenId:runId=>memory.get(runId)?.id, start(){
    for (const row of db.prepare("SELECT character_id,conversation_id FROM idle_work_memory WHERE state='pending'").all())
      sync(row.character_id,row.conversation_id);
  }, close(){closed=true;for (const timer of alarms.values())disarm(timer);alarms.clear();}};
}
