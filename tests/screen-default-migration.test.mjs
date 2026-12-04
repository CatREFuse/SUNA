import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
for(const scenario of ['untouched','user-disabled','draft-edited'])test(`screen default migration preserves ${scenario}`,async()=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'suna-screen-upgrade-'));let book;
 try{
  book=createBookService({dataDir:directory});await book.close();book=null;
  const db=new DatabaseSync(path.join(directory,'book.sqlite')),row=db.prepare("SELECT payload FROM entities WHERE kind='prompt' AND id='*:tool:screenshot'").get(),value=JSON.parse(row.payload);
  value.metadata.enabled=false;value.draftMetadata.enabled=false;
  if(scenario==='user-disabled'){value.revision=2;value.version=2;}
  if(scenario==='draft-edited'){value.draft+='\n用户未发布的修改';value.version=2;}
  db.prepare("UPDATE entities SET version=?,payload=? WHERE kind='prompt' AND id='*:tool:screenshot'").run(value.version,JSON.stringify(value));db.close();
  book=createBookService({dataDir:directory});const result=book.snapshot().prompts.find(entry=>entry.name==='screenshot');
  assert.equal(result.metadata.enabled,scenario==='untouched');if(scenario==='draft-edited')assert.match(result.draft,/用户未发布的修改/);
  if(scenario==='untouched')assert.equal(result.revision,2);
 }finally{await book?.close();await fs.rm(directory,{recursive:true,force:true})}
});
