import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';

async function fixture(t){
 const dataDir=await mkdtemp(path.join(os.tmpdir(),'suna-accent-settings-'));
 let book=createBookService({dataDir,testMode:true});
 t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
 return {dataDir,get book(){return book},async reopen(){await book.close();book=createBookService({dataDir,testMode:true});return book;}};
}
function rawSettings(dataDir){const db=new DatabaseSync(path.join(dataDir,'book.sqlite'),{readOnly:true});try{return db.prepare("SELECT version,payload FROM entities WHERE kind='settings' AND id='app'").get();}finally{db.close();}}

test('new settings use sky blue; accent saves normalize uppercase and enforce CAS without losing appearance',async t=>{
 const f=await fixture(t),initial=f.book.snapshot().settings;
 assert.equal(initial.accentColor,'#38bdf8');assert.equal(JSON.parse(rawSettings(f.dataDir).payload).accentColor,'#38bdf8');
 const saved=f.book.setSettings({accentColor:'#A855F7',expectedVersion:initial.version});
 assert.equal(saved.accentColor,'#a855f7');assert.equal(saved.version,initial.version+1);assert.deepEqual(saved.appearance,initial.appearance);
 assert.throws(()=>f.book.setSettings({accentColor:'#000000',expectedVersion:initial.version}),{code:'VERSION_CONFLICT'});
 assert.deepEqual(f.book.snapshot().settings,saved);
 const partial=f.book.setSettings({appearance:{transparency:35},expectedVersion:saved.version});
 assert.equal(partial.accentColor,'#a855f7');assert.deepEqual(partial.appearance,{transparency:35,blur:saved.appearance.blur});
 await f.reopen();assert.deepEqual(f.book.snapshot().settings,partial);
});

test('custom black and white remain valid exact colors through persistence',async t=>{
 const f=await fixture(t);
 for(const accentColor of ['#000000','#FFFFFF']){
  const before=f.book.snapshot().settings;
  const saved=f.book.setSettings({accentColor,expectedVersion:before.version});
  assert.equal(saved.accentColor,accentColor.toLowerCase());
  await f.reopen();assert.equal(f.book.snapshot().settings.accentColor,accentColor.toLowerCase());assert.equal(f.book.snapshot().settings.version,saved.version);
 }
});

test('invalid accent values cannot mutate settings, persisted payload or settings version',async t=>{
 const f=await fixture(t);f.book.setSettings({theme:'dark',appearance:{transparency:70,blur:'off'},accentColor:'#22c55e'});
 const before=f.book.snapshot().settings,stored=rawSettings(f.dataDir);
 const values=[null,{},[],['#38bdf8'],1,true,'','#fff','38bdf8','#12345678','rgb(56,189,248)','red','var(--text)',' #38bdf8','#38bdf8 ','#38bdf8\n','#38bdf8; color:red','url(https://example.invalid)','</style><script>alert(1)</script>'];
 for(const accentColor of values){
  assert.throws(()=>f.book.setSettings({accentColor,expectedVersion:before.version}),{code:'INVALID_SETTINGS'},`invalid ${JSON.stringify(accentColor)}`);
  assert.deepEqual(f.book.snapshot().settings,before);
  assert.deepEqual(rawSettings(f.dataDir),stored);
 }
 await f.reopen();assert.deepEqual(f.book.snapshot().settings,before);
});

test('legacy missing accent is a read projection only, with no version/theme/appearance migration write',async t=>{
 const f=await fixture(t);f.book.setSettings({theme:'light',appearance:{transparency:23,blur:'off'},background:{diaryEnabled:false}});await f.book.close();
 const db=new DatabaseSync(path.join(f.dataDir,'book.sqlite'));
 const row=db.prepare("SELECT version,payload FROM entities WHERE kind='settings' AND id='app'").get();
 const legacy=JSON.parse(row.payload);delete legacy.accentColor;
 db.prepare("UPDATE entities SET payload=? WHERE kind='settings' AND id='app'").run(JSON.stringify(legacy));db.close();
 const stored=rawSettings(f.dataDir);
 await f.reopen();
 const projected=f.book.snapshot().settings;
 assert.equal(projected.accentColor,'#38bdf8');assert.equal(projected.version,row.version);assert.equal(projected.theme,'light');assert.deepEqual(projected.appearance,{transparency:23,blur:'off'});assert.equal(projected.background.diaryEnabled,false);
 assert.deepEqual(rawSettings(f.dataDir),stored);f.book.snapshot();assert.deepEqual(rawSettings(f.dataDir),stored);
 await f.reopen();assert.equal(f.book.snapshot().settings.version,row.version);assert.deepEqual(rawSettings(f.dataDir),stored);
 const upgraded=f.book.setSettings({accentColor:'#EC4899',expectedVersion:row.version});assert.equal(upgraded.accentColor,'#ec4899');assert.equal(upgraded.version,row.version+1);assert.equal(upgraded.theme,'light');assert.deepEqual(upgraded.appearance,{transparency:23,blur:'off'});
 const payload=JSON.parse(rawSettings(f.dataDir).payload);assert.equal(payload.accentColor,'#ec4899');
 await f.reopen();assert.equal(f.book.snapshot().settings.accentColor,'#ec4899');assert.equal(f.book.snapshot().settings.version,upgraded.version);
});
