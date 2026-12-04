import {albumPage, albumRow, conversationImages, publishedImages} from './role-album.mjs';

// Older versions and imports may write the same tables without running Book's JS.
// Keep pending source IDs in the source transaction. Empty/text-only histories never
// enter the queue. Reconcile actual media with the same URL and visibility rules as Book.
const messageCandidate = payload => `(
  EXISTS (SELECT 1 FROM json_each(${payload}, '$.blocks') WHERE type='object' AND json_extract(value,'$.type')='image')
  OR EXISTS (SELECT 1 FROM json_each(${payload}, '$.attachments') WHERE type='object' AND json_extract(value,'$.kind')='image'))`;

export function createRoleAlbumIndex(db, transaction) {
  const installed = () => db.prepare("SELECT 1 FROM sqlite_schema WHERE name='album_sources' AND type='table'").get();
  if (!installed()) transaction(() => {
    if (installed()) return;
    db.exec(`CREATE TABLE album_sources (
      kind TEXT NOT NULL, record TEXT NOT NULL, scope TEXT NOT NULL, digest TEXT NOT NULL,
      time INTEGER NOT NULL, tie BLOB NOT NULL, url TEXT NOT NULL, source TEXT NOT NULL,
      UNIQUE(kind,record,tie));
      CREATE INDEX album_source_winner ON album_sources(scope,digest,time DESC,tie);
      CREATE TABLE album_heads (source_row INTEGER PRIMARY KEY, scope TEXT NOT NULL, digest TEXT NOT NULL,
        time INTEGER NOT NULL, tie BLOB NOT NULL, UNIQUE(scope,digest));
      CREATE INDEX album_scope_page ON album_heads(scope,time DESC,digest DESC);
      CREATE INDEX album_digest_winner ON album_heads(digest,time DESC,tie,scope);
      CREATE TABLE album_pending (kind TEXT NOT NULL,record TEXT NOT NULL,PRIMARY KEY(kind,record)) WITHOUT ROWID;`);
    for (const [kind, table, admission] of [
      ['message','messages',messageCandidate('NEW.payload')],
      ['moment','entities',"NEW.kind='moment-post' AND json_array_length(NEW.payload,'$.images')>0"]
    ]) {
      const indexed = `EXISTS(SELECT 1 FROM album_sources WHERE kind='${kind}' AND record=OLD.id)`;
      const oldSource = kind === 'moment' ? "OLD.kind='moment-post'" : '1';
      const mark = id => `INSERT INTO album_pending VALUES('${kind}',${id}) ON CONFLICT DO NOTHING;`;
      db.exec(`CREATE TRIGGER album_${kind}_insert AFTER INSERT ON ${table} WHEN ${admission}
        BEGIN ${mark('NEW.id')} END;
        CREATE TRIGGER album_${kind}_update AFTER UPDATE ON ${table} WHEN (${oldSource} AND ${indexed}) OR (${admission})
        BEGIN ${mark('OLD.id')} ${mark('NEW.id')} END;
        CREATE TRIGGER album_${kind}_delete AFTER DELETE ON ${table} WHEN ${oldSource} AND ${indexed}
        BEGIN ${mark('OLD.id')} END;`);
    }
    db.exec(`INSERT INTO album_pending SELECT 'message',id FROM messages WHERE ${messageCandidate('payload')};
      INSERT INTO album_pending SELECT 'moment',id FROM entities WHERE kind='moment-post' AND json_array_length(payload,'$.images')>0;`);
  });
  const pending = db.prepare('SELECT kind,record FROM album_pending LIMIT 256');
  const hasPending = db.prepare('SELECT 1 FROM album_pending LIMIT 1');
  const processed = db.prepare('DELETE FROM album_pending WHERE kind=? AND record=?');
  const oldRows = db.prepare('SELECT scope,digest,source,url,time FROM album_sources WHERE kind=? AND record=? ORDER BY tie');
  const clear = db.prepare('DELETE FROM album_sources WHERE kind=? AND record=?');
  const insert = db.prepare('INSERT INTO album_sources(kind,record,scope,digest,time,tie,url,source) VALUES(?,?,?,?,?,?,?,?)');
  const message = db.prepare('SELECT id,conversation_id,sequence,payload FROM messages WHERE id=? AND NOT EXISTS (SELECT 1 FROM local_message_deletions WHERE message_id=messages.id)');
  const moment = db.prepare("SELECT payload FROM entities WHERE kind='moment-post' AND id=?");

  const dropHead = db.prepare('DELETE FROM album_heads WHERE scope=? AND digest=?');
  const setHead = db.prepare(`INSERT INTO album_heads(source_row,scope,digest,time,tie)
    SELECT rowid,scope,digest,time,tie FROM album_sources WHERE scope=? AND digest=? ORDER BY time DESC,tie LIMIT 1`);

  function readSource(kind, record) {
    if (kind === 'message') {
      const row = message.get(record);
      if (row) {
        const value = JSON.parse(row.payload);
        if (value?.id === record && value.conversationId === row.conversation_id && value.sequence === row.sequence)
          return {scope:'c:'+row.conversation_id, images:conversationImages([value], new Set([row.conversation_id]))};
      }
    } else {
      const row = moment.get(record);
      if (row) {
        const post = JSON.parse(row.payload);
        if (post.id === record && typeof post.characterId === 'string' && !post.hidden && !post.deletedAt && post.status !== 'deleted')
          return {scope:'p:'+post.characterId, images:publishedImages({...post, postId:record,
            images:Array.isArray(post.images) ? post.images.map(image => ({url:image?.url})) : []})};
      }
    }
    return {scope:null, images:[]};
  }

  function reconcile() {
    const changes = new Map();
    if (!hasPending.get()) return changes;
    const apply = () => {
      let rows;
      while ((rows = pending.all()).length) {
        for (const {kind,record} of rows) {
          const {scope, images} = readSource(kind,record);
          const unique = new Map();
          for (const candidate of images) {
            const row = albumRow(candidate);
            if (row) unique.set(row.tie,row);
          }
          const next = [...unique.values()].sort((a,b) => a.tie<b.tie?-1:a.tie>b.tie?1:0);
          const prior = oldRows.all(kind,record);
          if (prior.length !== next.length || next.some(({item,key},i) =>
            prior[i].scope !== scope || prior[i].source !== JSON.stringify(item.source) || prior[i].url !== item.url || prior[i].time !== key[0])) {
            const affected = new Map();
            const mark = (scope,digest) => {
              if (!affected.has(scope)) affected.set(scope,new Set());
              affected.get(scope).add(digest);
            };
            for (const row of prior) mark(row.scope,row.digest);
            for (const {item} of next) mark(scope,item.id);
            // Clear heads before inserting new rows; SQLite can reuse the removed rowids.
            for (const [key,ids] of affected) for (const digest of ids) dropHead.run(key,digest);
            clear.run(kind,record);
            for (const {item,key,tie} of next) {
              // The previous JS tie-break compares UTF-16 code units, including non-ASCII source IDs.
              insert.run(kind,record,scope,item.id,key[0],Buffer.from(tie,'utf16le').swap16(),item.url,JSON.stringify(item.source));
            }
            for (const [key,ids] of affected) for (const digest of ids) setHead.run(key,digest);
            for (const row of prior) changes.set(row.scope,true);
            if (next.length && !changes.has(scope)) changes.set(scope,false);
          }
          processed.run(kind,record);
        }
      }
    };
    if (db.isTransaction) apply();
    else transaction(apply);
    return changes;
  }
  reconcile();

  const nonempty = db.prepare(`SELECT value AS scope FROM json_each(?) a
    WHERE EXISTS(SELECT 1 FROM album_heads WHERE scope=a.value)`);
  const page = db.prepare(`SELECT i.digest,i.time,s.url,s.source FROM album_heads i INDEXED BY album_scope_page
    JOIN album_sources s ON s.rowid=i.source_row
    WHERE i.scope=? AND (i.time,i.digest)<(?,?) AND i.rowid=(
      SELECT w.rowid FROM album_heads w WHERE w.digest=i.digest
      AND w.scope IN (SELECT value FROM json_each(?)) ORDER BY w.time DESC,w.tie LIMIT 1)
    ORDER BY i.time DESC,i.digest DESC LIMIT ?`);
  function list(query, conversations) {
    const readable = ['p:'+query.characterId, ...conversations.map(id=>'c:'+id)];
    const scopes = nonempty.all(JSON.stringify(readable)).map(row=>row.scope);
    const allowed = JSON.stringify(scopes);
    const [time, digest] = query.after ?? [8640000000000001,''];
    const rows = scopes.flatMap(scope=>page.all(scope,time,digest,allowed,query.limit+1));
    rows.sort((a,b)=>b.time-a.time || (a.digest<b.digest?1:a.digest>b.digest?-1:0));
    return albumPage(query, rows.slice(0,query.limit+1).map(row=>({key:[row.time,row.digest],
      item:{id:row.digest,url:row.url,createdAt:new Date(row.time).toISOString(),source:JSON.parse(row.source)}})));
  }
  return {list,reconcile};
}
