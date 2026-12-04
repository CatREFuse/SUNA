import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';

async function fixture(t){const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-appearance-'));let book=createBookService({dataDir});t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});return {dataDir,get book(){return book},async reopen(){await book.close();book=createBookService({dataDir});return book;}};}
test('appearance defaults persist and partial changes merge under settings CAS',async t=>{
 const f=await fixture(t),initial=f.book.snapshot().settings;assert.deepEqual(initial.appearance,{transparency:50,blur:'system'});
 const first=f.book.setSettings({expectedVersion:initial.version,appearance:{transparency:0}});assert.deepEqual(first.appearance,{transparency:0,blur:'system'});
 assert.throws(()=>f.book.setSettings({expectedVersion:initial.version,appearance:{blur:'off'}}),{code:'VERSION_CONFLICT'});assert.deepEqual(f.book.snapshot().settings.appearance,first.appearance);
 const second=f.book.setSettings({expectedVersion:first.version,appearance:{blur:'off'}});assert.deepEqual(second.appearance,{transparency:0,blur:'off'});
 const third=f.book.setSettings({expectedVersion:second.version,appearance:{transparency:100},theme:'dark'});assert.deepEqual(third.appearance,{transparency:100,blur:'off'});
 await f.reopen();assert.deepEqual(f.book.snapshot().settings.appearance,third.appearance);assert.equal(f.book.snapshot().settings.theme,'dark');assert.equal(f.book.snapshot().settings.version,third.version);
});
test('invalid appearance input never changes settings or version',async t=>{
 const f=await fixture(t),initial=f.book.snapshot().settings;
 for(const appearance of [null,[],1,'system',{transparency:-1},{transparency:101},{transparency:2.5},{transparency:'50'},{transparency:NaN},{transparency:Infinity},{blur:12},{blur:'heavy'},{blur:'SYSTEM'},{blur:null},{blur:undefined},{transparency:50,blur:'system',radius:20},{opacity:0.5}]){assert.throws(()=>f.book.setSettings({appearance}),{code:'INVALID_SETTINGS'});assert.deepEqual(f.book.snapshot().settings,initial);}
});
test('legacy settings get appearance defaults once without changing prior choices',async t=>{
 const f=await fixture(t);f.book.setSettings({theme:'dark',developerMode:true,background:{diaryEnabled:false}});await f.book.close();
 const db=new DatabaseSync(path.join(f.dataDir,'book.sqlite')),row=db.prepare("SELECT payload,version FROM entities WHERE kind='settings' AND id='app'").get(),old=JSON.parse(row.payload);delete old.appearance;db.prepare("UPDATE entities SET payload=? WHERE kind='settings' AND id='app'").run(JSON.stringify(old));db.close();
 await f.reopen();const migrated=f.book.snapshot().settings;assert.deepEqual(migrated.appearance,{transparency:50,blur:'system'});assert.equal(migrated.theme,'dark');assert.equal(migrated.developerMode,true);assert.equal(migrated.background.diaryEnabled,false);assert.equal(migrated.version,row.version+1);
 await f.reopen();assert.equal(f.book.snapshot().settings.version,migrated.version);
});
