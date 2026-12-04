import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,rm} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';

test('archived role permissions and migration rows survive reopen without entering runtime requests',async t=>{
  const dataDir=await mkdtemp(path.join(os.tmpdir(),'role-runtime-permission-'));
  const seen=[];
  const runtime={run:async request=>{seen.push(request);await request.tools.no_reply({});return {status:'completed'};}};
  let book=createBookService({dataDir,runtime});
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  book.setSettings({toneEnabled:false,background:{enabled:false,diaryEnabled:false}});
  const database=new DatabaseSync(path.join(dataDir,'book.sqlite'));
  const rows=[['runtime-permission','aiko',3,{preset:'read-only',permissionBoundaryVersion:2}],['runtime-permission-migration','aiko',2,{required:true}]];
  for(const [kind,id,version,payload] of rows)database.prepare('INSERT INTO entities(kind,id,version,payload) VALUES(?,?,?,?)').run(kind,id,version,JSON.stringify(payload));
  database.close();
  await book.close();
  book=createBookService({dataDir,runtime});
  await book.sendMessage({conversationId:'welcome',text:'Current requester instruction'});
  assert.equal(book.setRuntimePermission,undefined);
  assert.equal(seen[0].runtimePermissionPreset,undefined);
  assert.equal(seen[0].runtimePermissionExplicit,undefined);
  assert.equal(seen[0].runtimeNative.confirmed,true);
  assert.deepEqual(seen[0].runtimeReviewInstruction,{id:seen[0].messages.at(-1).id,text:'Current requester instruction'});
  const verify=new DatabaseSync(path.join(dataDir,'book.sqlite'),{readOnly:true});
  try{
    assert.deepEqual(verify.prepare("SELECT kind,id,version,payload FROM entities WHERE kind LIKE 'runtime-permission%' ORDER BY kind").all()
      .map(row=>[row.kind,row.id,row.version,JSON.parse(row.payload)]),rows);
  }finally{verify.close();}
});
