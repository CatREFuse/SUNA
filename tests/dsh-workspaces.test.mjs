import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,realpath,symlink,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createWorkspaceMapping} from '../plugins/suna-dsh/workspaces.mjs';
import {createBookService} from '../src/core/book-service.mjs';

test('history backfill uses canonical cwd and managed session identities, without resuming agents',async t=>{
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-workspaces-')));t.after(()=>rm(root,{recursive:true,force:true}));
  const a=path.join(root,'a'),b=path.join(root,'b'),alias=path.join(root,'alias');await mkdir(a);await mkdir(b);await symlink(a,alias);
  const entities=new Map();let writes=0;
  const ctx={workspaceRegistry:{async create(cwd,title){cwd=await realpath(cwd);if(!entities.has(cwd))entities.set(cwd,{id:cwd,path:cwd,title,sessionIds:[],async setTitle(value){this.title=value;writes++;},async attachSession(id){if(!this.sessionIds.includes(id))this.sessionIds.push(id);}});return entities.get(cwd);}},sessionPersistence:{async list(){return ['a1','a2','b1','foreign','missing'].map(id=>({header:{id,cwd:id==='missing'?path.join(root,'deleted'):id==='b1'?b:alias}}));}}};
  const mapping=createWorkspaceMapping(ctx,{one:'a1',two:'a2',three:'b1',deleted:'missing'});
  const specs=[{cwd:a,title:'助手-workbench'},{cwd:b,title:'同行者B-workbench'}];
  await mapping.sync(specs);assert.deepEqual(entities.get(a).sessionIds,['a1','a2']);assert.deepEqual(entities.get(b).sessionIds,['b1']);
  await mapping.sync(specs);assert.equal(writes,0);await mapping.sync([{...specs[0],title:'改名-workbench'},specs[1]]);assert.equal(writes,1);assert.equal(entities.size,2);assert.deepEqual(entities.get(a).sessionIds,['a1','a2']);
});

test('empty characters are registered by the book with stable per-character directories and current names',async t=>{
  const dataDir=await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-book-workspaces-')));const book=createBookService({dataDir});t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  const other=book.createCharacter({name:'新角色'});const first=book.runtimeWorkspaces();assert(first.some(w=>w.title==='新角色-workbench'));assert.equal(new Set(first.map(w=>w.cwd)).size,first.length);
  const before=first.find(w=>w.title==='新角色-workbench');book.updateCharacter(other.id,{name:'新名字'});const after=book.runtimeWorkspaces().find(w=>w.title==='新名字-workbench');assert.equal(after.cwd,before.cwd);assert.equal(await realpath(after.cwd),after.cwd);
});
