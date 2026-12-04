// Read model for evidence in the last 100 visible messages. Cache writes and
// invalidation triggers are connection-local and never modify the Book file.
export function createRecentChannelAliases(db,visibleMessage){
  db.exec(`CREATE TEMP TABLE recent_channel_aliases(conversation_id TEXT PRIMARY KEY,accounts TEXT NOT NULL);
    CREATE TEMP TRIGGER alias_insert AFTER INSERT ON main.messages BEGIN
      DELETE FROM recent_channel_aliases WHERE conversation_id=NEW.conversation_id; END;
    CREATE TEMP TRIGGER alias_update AFTER UPDATE ON main.messages BEGIN
      DELETE FROM recent_channel_aliases WHERE conversation_id IN (OLD.conversation_id,NEW.conversation_id); END;
    CREATE TEMP TRIGGER alias_delete AFTER DELETE ON main.messages BEGIN
      DELETE FROM recent_channel_aliases WHERE conversation_id=OLD.conversation_id; END;
    CREATE TEMP TRIGGER alias_hide AFTER INSERT ON main.local_message_deletions BEGIN
      DELETE FROM recent_channel_aliases WHERE conversation_id=(SELECT conversation_id FROM messages WHERE id=NEW.message_id); END;
    CREATE TEMP TRIGGER alias_restore AFTER DELETE ON main.local_message_deletions BEGIN
      DELETE FROM recent_channel_aliases WHERE conversation_id=(SELECT conversation_id FROM messages WHERE id=OLD.message_id); END;
    CREATE TEMP TRIGGER alias_edit AFTER UPDATE ON main.local_message_deletions BEGIN
      DELETE FROM recent_channel_aliases WHERE conversation_id IN (SELECT conversation_id FROM messages WHERE id IN (OLD.message_id,NEW.message_id)); END;`);
  const lookup=db.prepare('SELECT accounts FROM recent_channel_aliases WHERE conversation_id=?');
  const save=db.prepare('INSERT OR REPLACE INTO recent_channel_aliases VALUES(?,?)');
  const dataVersion=db.prepare('PRAGMA main.data_version');
  const evidenceWhere="(json_type(payload,'$.admissionAccountId')='text' OR json_type(payload,'$.replyLeases')='object')";
  db.exec(`CREATE INDEX IF NOT EXISTS channel_recent_alias_evidence ON messages(conversation_id,sequence DESC) WHERE ${evidenceWhere}`);
  const hasEvidence=db.prepare(`SELECT 1 FROM messages INDEXED BY channel_recent_alias_evidence WHERE conversation_id=? AND ${evidenceWhere} LIMIT 1`);
  const narrow=db.prepare(`SELECT json_extract(payload,'$.admissionAccountId') AS account,
    CASE WHEN json_type(payload,'$.replyLeases')='object' THEN json_extract(payload,'$.replyLeases') END AS leases
    FROM messages INDEXED BY channel_recent_alias_evidence
    WHERE conversation_id=?1 AND ${evidenceWhere} AND ${visibleMessage} AND sequence>=COALESCE(
      (SELECT sequence FROM messages WHERE conversation_id=?1 AND ${visibleMessage} ORDER BY sequence DESC LIMIT 1 OFFSET 99),0)
    ORDER BY sequence DESC`);
  let version=dataVersion.get().data_version;
  function aliases(conv,page,pageVersion){
    const latest=dataVersion.get().data_version;
    if(latest!==version){db.exec('DELETE FROM recent_channel_aliases');version=latest;}
    const hit=lookup.get(conv.id),ids=new Set(Array.isArray(conv.channelAccountIds)?conv.channelAccountIds:[]);
    let evidence;
    if(hit)evidence=JSON.parse(hit.accounts);
    else{
      const seen=new Set();
      const add=(account,leases)=>{
        if(typeof account==='string')seen.add(account);
        if(leases&&typeof leases==='object'&&!Array.isArray(leases))for(const lease of Object.values(leases))if(typeof lease?.accountId==='string')seen.add(lease.accountId);
      };
      if(page&&pageVersion===latest)for(const message of page)add(message.admissionAccountId,message.replyLeases);
      else if(hasEvidence.get(conv.id))for(const row of narrow.iterate({'1':conv.id}))add(row.account,row.leases?JSON.parse(row.leases):null);
      evidence=[...seen];save.run(conv.id,JSON.stringify(evidence));
    }
    for(const account of evidence)ids.add(account);
    return [...ids];
  }
  aliases.version=()=>dataVersion.get().data_version;
  return aliases;
}
