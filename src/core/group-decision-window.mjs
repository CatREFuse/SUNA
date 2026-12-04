const fail=message=>{throw Object.assign(new Error(message),{code:'GROUP_DECISION_INPUT'});};
const precedingMessages = 16;

function validateWindow({conversationId,anchorIds,upperSequence}={}) {
  if(typeof conversationId!=='string'||!conversationId||!Array.isArray(anchorIds)||!anchorIds.length||anchorIds.some(id=>typeof id!=='string'||!id)||!Number.isSafeInteger(upperSequence)||upperSequence<0)fail('群聊调度输入窗口无效');
}

/** Freeze public context independently of the character reply history limit. */
export function selectGroupDecisionWindow(messages,{conversationId,anchorIds,upperSequence}={}){
  if(!Array.isArray(messages))fail('群聊调度输入窗口无效');
  validateWindow({conversationId,anchorIds,upperSequence});
  const byId=new Map();
  for(const message of messages){
    if(!message||message.conversationId!==conversationId||!Number.isSafeInteger(message.sequence)||message.sequence<0||message.sequence>upperSequence||message.status==='failed'||!['human','character'].includes(message.sender?.type)||message.source?.internal===true||['ttm','event-message','hook-message','system'].includes(message.source?.type)||typeof message.id!=='string'||!message.id)continue;
    const previous=byId.get(message.id);
    if(previous&&previous.sequence!==message.sequence)fail('群聊调度消息标识重复');
    byId.set(message.id,structuredClone(message));
  }
  const ordered=[...byId.values()].sort((a,b)=>a.sequence-b.sequence||a.id.localeCompare(b.id));
  if(new Set(ordered.map(message=>message.sequence)).size!==ordered.length)fail('群聊调度消息序号重复');
  if(anchorIds.some(id=>!byId.has(id)))fail('群聊调度触发消息不在冻结窗口');
  const anchorSequence=Math.min(...anchorIds.map(id=>byId.get(id).sequence));
  const index=ordered.findIndex(message=>message.sequence===anchorSequence);
  return {anchorMessageId:ordered[index].id,upperSequence,messages:ordered.slice(Math.max(0,index-precedingMessages))};
}

// Row identity is indexed separately from the historical JSON representation.
// A legacy mismatch can reorder even the pre-anchor history or create a duplicate
// outside the selected range. Preserve the original selector for that group/cutoff.
const legacyIdentity = `CASE WHEN json_valid(payload) THEN (
  json_type(payload,'$.id') IS NOT 'text' OR json_extract(payload,'$.id') IS NOT id
  OR json_type(payload,'$.conversationId') IS NOT 'text' OR json_extract(payload,'$.conversationId') IS NOT conversation_id
  OR json_type(payload,'$.sequence') IS NOT 'integer' OR json_extract(payload,'$.sequence') IS NOT sequence
) ELSE 1 END`;
const publicRow = `CASE WHEN json_valid(payload) THEN (
  id != '' AND sequence BETWEEN 0 AND 9007199254740991
  AND json_extract(payload,'$.status') IS NOT 'failed'
  AND json_extract(payload,'$.sender.type') IN ('human','character')
  AND json_type(payload,'$.source.internal') IS NOT 'true'
  AND COALESCE(json_extract(payload,'$.source.type'),'') NOT IN ('ttm','event-message','hook-message')
  AND json_extract(payload,'$.source.type') IS NOT 'system'
) ELSE 0 END`;

export function createGroupDecisionWindowReader(db) {
  db.exec(`CREATE INDEX IF NOT EXISTS messages_decision_legacy ON messages(conversation_id,sequence) WHERE ${legacyIdentity};
    CREATE INDEX IF NOT EXISTS messages_decision_public ON messages(conversation_id,sequence) WHERE ${publicRow}`);
  const legacy = db.prepare(`SELECT 1 FROM messages WHERE conversation_id=? AND sequence<=? AND ${legacyIdentity} LIMIT 1`);
  const full = db.prepare('SELECT payload FROM messages WHERE conversation_id=? AND sequence<=? ORDER BY sequence');
  const anchor = db.prepare('SELECT sequence FROM messages WHERE conversation_id=? AND id=? AND sequence<=?');
  const before = db.prepare(`SELECT payload FROM messages WHERE conversation_id=? AND sequence<? AND ${publicRow}
    ORDER BY sequence DESC LIMIT ?`);
  const tail = db.prepare(`SELECT payload FROM messages WHERE conversation_id=? AND sequence BETWEEN ? AND ? AND ${publicRow}
    ORDER BY sequence`);
  return function readWindow(options) {
    validateWindow(options);
    const {conversationId,anchorIds,upperSequence} = options;
    // All four reads observe one SQLite snapshot, including when a second connection writes.
    db.exec('SAVEPOINT group_decision_window');
    try {
      let rows;
      if (legacy.get(conversationId,upperSequence)) {
        rows = full.all(conversationId,upperSequence);
      } else {
        let first = Infinity;
        for (const id of anchorIds) {
          const row = anchor.get(conversationId,id,upperSequence);
          if (!row) fail('群聊调度触发消息不在冻结窗口');
          first = Math.min(first,row.sequence);
        }
        rows = before.all(conversationId,first,precedingMessages).reverse()
          .concat(tail.all(conversationId,first,upperSequence));
      }
      return selectGroupDecisionWindow(rows.map(row=>JSON.parse(row.payload)),options);
    } finally {
      db.exec('RELEASE group_decision_window');
    }
  };
}
