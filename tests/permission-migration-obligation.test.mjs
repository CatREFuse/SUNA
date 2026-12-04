import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';

test('legacy Client alias edits preserve archived Runtime settings without creating new migration obligations',async t=>{
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'permission-migration-debt-'));
  const book=createBookService({dataDir,runtime:{stop:async()=>{}}});
  const database=new DatabaseSync(path.join(dataDir,'book.sqlite'));
  t.after(async()=>{database.close();await book.close();await rm(dataDir,{recursive:true,force:true});});
  const records=[{characterId:'aiko',tool:'webfetch',scope:'role',policy:{local:'deny'}}];
  database.prepare('INSERT INTO entities(kind,id,version,payload) VALUES(?,?,?,?)').run('tool-permissions','global',7,JSON.stringify({id:'global',version:7,records}));
  const preset={id:'aiko',version:2,preset:'read-only'};
  database.prepare('INSERT INTO entities(kind,id,version,payload) VALUES(?,?,?,?)').run('runtime-permission','aiko',2,JSON.stringify(preset));
  const clear={expectedVersion:7,characterId:'aiko',tool:'webfetch',scope:'role',field:'local',value:null};
  assert.throws(()=>book.setPermission({...clear,expectedVersion:6}),{code:'VERSION_CONFLICT'});
  assert.deepEqual(book.getPermissions().records,records);
  book.setPermission(clear);
  assert.deepEqual(book.getPermissions().records,[]);
  assert.deepEqual(database.prepare("SELECT payload FROM entities WHERE kind LIKE 'runtime-permission%'").all().map(row=>JSON.parse(row.payload)),[preset]);
});
