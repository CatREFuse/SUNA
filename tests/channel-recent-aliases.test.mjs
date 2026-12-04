import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createRecentChannelAliases} from '../src/core/channel-recent-aliases.mjs';

test('visible 100-message alias cache invalidates on edit, eviction, local hide/restore and external writes',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'suna-channel-alias-')),file=path.join(dir,'book.sqlite');
  const db=new DatabaseSync(file),peer=new DatabaseSync(file);
  t.after(async()=>{db.close();peer.close();await rm(dir,{recursive:true,force:true});});
  db.exec('CREATE TABLE messages(id INTEGER PRIMARY KEY,conversation_id TEXT,sequence INTEGER,payload TEXT); CREATE TABLE local_message_deletions(message_id INTEGER PRIMARY KEY);');
  const get=createRecentChannelAliases(db,'NOT EXISTS(SELECT 1 FROM local_message_deletions WHERE message_id=messages.id)');
  const conv={id:'g',channelAccountIds:['primary']};
  const insert=db.prepare("INSERT INTO messages VALUES(?,'g',?,?)");
  for(let i=1;i<=100;i++)insert.run(i,i,JSON.stringify(i===1?{admissionAccountId:'old'}:{}));
  assert.deepEqual(get(conv),['primary','old']);
  insert.run(101,101,JSON.stringify({replyLeases:{a:{accountId:'new'}}}));
  assert.deepEqual(get(conv),['primary','new']);
  db.exec('INSERT INTO local_message_deletions VALUES(101)');
  assert.deepEqual(get(conv),['primary','old']);
  db.exec('DELETE FROM local_message_deletions');
  assert.deepEqual(get(conv),['primary','new']);
  peer.prepare('UPDATE messages SET payload=? WHERE id=101').run(JSON.stringify({admissionAccountId:'external'}));
  assert.deepEqual(get(conv),['primary','external']);
  db.exec('DELETE FROM messages WHERE id=101');
  assert.deepEqual(get(conv),['primary','old']);
});
