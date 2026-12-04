import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookServer} from '../src/server.mjs';

test('retired runtime permission API does not mutate presets even with trusted desktop credentials',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'suna-runtime-editor-retired-'));
  await mkdir(path.join(projectRoot,'dist'));
  await writeFile(path.join(projectRoot,'dist/index.html'),'<!doctype html><title>fixture</title>');
  const app=await createBookServer({projectRoot,dataDir:path.join(projectRoot,'data'),port:0,runtime:{stop:async()=>{}}});
  t.after(async()=>{await app.close();await rm(projectRoot,{recursive:true,force:true});});
  const db=new DatabaseSync(path.join(projectRoot,'data/book/book.sqlite'));
  t.after(()=>db.close());
  const saved=JSON.stringify({preset:'read-only',permissionBoundaryVersion:2});
  db.prepare('INSERT INTO entities(kind,id,version,payload) VALUES (?,?,?,?)').run('runtime-permission','aiko',4,saved);
  const api=app.url+'/api';
  const get=await fetch(api+'/permissions/runtime?characterId=aiko');
  assert.equal(get.status,404);
  const save=await fetch(api+'/permissions/runtime',{method:'POST',headers:{...app.nativeHeaders,'content-type':'application/json'},body:JSON.stringify({characterId:'aiko',preset:'danger-full-access',expectedVersion:0,catalogRevision:'fixture'})});
  assert.equal(save.status,404);
  assert.equal((await fetch(api+'/permissions')).status,200);
  const record=db.prepare('SELECT version,payload FROM entities WHERE kind=? AND id=?').get('runtime-permission','aiko');
  assert.equal(record.version,4);
  assert.equal(record.payload,saved);
});
