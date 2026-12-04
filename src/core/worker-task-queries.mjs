// Heavy snapshots remain in SQLite. Normal lifecycle queries only need identifiers.
export function createWorkerTaskQueries(db) {
  const status = "json_extract(payload,'$.status')";
  const type = "json_extract(payload,'$.type')";
  const role = "json_extract(payload,'$.args.characterId')";
  const conversation = "json_extract(payload,'$.args.conversationId')";
  const active = `${status} IN ('queued','running')`;
  const table = "FROM entities WHERE kind='worker-task'";
  const activeTable = "FROM entities INDEXED BY worker_task_status_role WHERE kind='worker-task'";
  const dreamTypes = `${type} IN ('dream','dream_cycle')`;
  db.exec(`CREATE INDEX IF NOT EXISTS worker_task_scope ON entities(${conversation}) WHERE kind='worker-task';
    CREATE INDEX IF NOT EXISTS worker_task_status_role ON entities(${status},${role}) WHERE kind='worker-task';
    CREATE INDEX IF NOT EXISTS worker_dream_role ON entities(${role}) WHERE kind='worker-task' AND ${dreamTypes};`);
  const activeIds = (condition,...args) => db.prepare(`SELECT id ${activeTable} AND ${active} AND ${condition} ORDER BY rowid`).all(...args);
  const trigger = "json_extract(payload,'$.args.source.triggerId')";
  const paths=['$.id','$.type','$.args.characterId','$.args.conversationId','$.status','$.code','$.error','$.createdAt','$.finishedAt'];
  const activityProjection=prefix=>[
    prefix+'id',`json_extract(${prefix}payload,'$.args.characterId')`,`json_type(${prefix}payload,'$.args')`,
    `json_extract(${prefix}payload,${paths.map(path=>"'"+path+"'").join(',')})`,
    `json_array(${paths.map(path=>`json_type(${prefix}payload,'${path}') IS NOT NULL`).join(',')})`
  ].join(',');
  // Populate once, atomically with trigger installation. Raw SQL writers and
  // imports receive the same projection as the normal Worker checkpoint path.
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_activity_summary'").get()){
    db.exec('SAVEPOINT worker_activity_install');
    try{
      db.exec(`CREATE TABLE IF NOT EXISTS worker_activity_summary(seq INTEGER PRIMARY KEY,entity_id TEXT UNIQUE,role,args_type,fields TEXT,present TEXT);
        CREATE INDEX IF NOT EXISTS worker_activity_by_role ON worker_activity_summary(role,seq);
        CREATE TRIGGER IF NOT EXISTS worker_activity_insert AFTER INSERT ON entities WHEN NEW.kind='worker-task' BEGIN
          INSERT INTO worker_activity_summary(entity_id,role,args_type,fields,present) VALUES(${activityProjection('NEW.')}); END;
        CREATE TRIGGER IF NOT EXISTS worker_activity_update AFTER UPDATE ON entities WHEN NEW.kind='worker-task' OR OLD.kind='worker-task' BEGIN
          DELETE FROM worker_activity_summary WHERE entity_id=OLD.id AND OLD.kind='worker-task' AND (NEW.kind!=OLD.kind OR NEW.id!=OLD.id);
          INSERT INTO worker_activity_summary(entity_id,role,args_type,fields,present) SELECT ${activityProjection('NEW.')} WHERE NEW.kind='worker-task'
            ON CONFLICT(entity_id) DO UPDATE SET role=excluded.role,args_type=excluded.args_type,fields=excluded.fields,present=excluded.present; END;
        CREATE TRIGGER IF NOT EXISTS worker_activity_delete AFTER DELETE ON entities WHEN OLD.kind='worker-task' BEGIN
          DELETE FROM worker_activity_summary WHERE entity_id=OLD.id; END;
        INSERT OR IGNORE INTO worker_activity_summary(entity_id,role,args_type,fields,present) SELECT ${activityProjection('')} FROM entities WHERE kind='worker-task' ORDER BY rowid;`);
      db.exec('RELEASE worker_activity_install');
    }catch(error){db.exec('ROLLBACK TO worker_activity_install; RELEASE worker_activity_install');throw error;}
  }
  return {
    activity: characterId => db.prepare('SELECT args_type,fields,present FROM worker_activity_summary '+(characterId?'WHERE role=? OR args_type IS NULL OR args_type=\'null\' ':'')+'ORDER BY seq').all(...(characterId?[characterId]:[])),
    hasConversation: id => !!db.prepare(`SELECT 1 ${table} AND ${conversation}=? LIMIT 1`).get(id),
    recoveryIds: () => db.prepare(`SELECT id ${activeTable} AND ${status} IN ('queued','running','interrupted') AND (${active} OR (${type}='periodic_review' AND NOT COALESCE(json_extract(payload,'$.cancelRequested'),0))) AND json_extract(payload,'$.engine')='suna-worker-v1' ORDER BY rowid`).all(),
    byRoleTrigger: (id,triggerId) => triggerId===undefined
      ? activeIds(`${role}=? AND ${trigger} IS NOT NULL AND ${trigger}!='' AND ${trigger}!=0`,id)
      : activeIds(`${role}=? AND ${trigger}=?`,id,triggerId),
    byConversation: (id,{automatic=false,shutdown=false}={}) => activeIds(`${conversation}=?${automatic?" AND json_extract(payload,'$.args.source.automatic')=1":''}${shutdown?` AND ${type} IS NOT 'periodic_review'`:''}`,id),
    activeForRole: (characterId,taskType) => db.prepare(`SELECT id,${conversation} AS conversationId ${activeTable} AND ${active} AND ${role}=? AND ${type}=? ORDER BY rowid LIMIT 1`).get(characterId,taskType),
    dreamSummaries: characterId => db.prepare(`SELECT json_extract(payload,'$.id') AS id,${type} AS type,${status} AS status,
      json_extract(payload,'$.createdAt') AS createdAt,json_extract(payload,'$.startedAt') AS startedAt,json_extract(payload,'$.finishedAt') AS finishedAt,
      (SELECT json_group_array(json_object('name',json_extract(step.value,'$.name'),'status',json_extract(step.value,'$.status'),
        'startedAt',json_extract(step.value,'$.startedAt'),'finishedAt',json_extract(step.value,'$.finishedAt')))
        FROM json_each(entities.payload,'$.steps') AS step WHERE json_type(entities.payload,'$.steps')='array' AND step.type='object') AS steps
      FROM entities INDEXED BY worker_dream_role WHERE kind='worker-task' AND ${role}=? AND ${dreamTypes} ORDER BY rowid`).all(characterId).map(item=>({...item,steps:JSON.parse(item.steps)})),
  };
}
