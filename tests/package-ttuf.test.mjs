import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {packageTtuf} from '../scripts/package-ttuf.mjs';
import {readTtufPackage} from '../src/plugins/ttuf-package.mjs';

test('TTUF packaging is deterministic, validates its archive and preserves identical existing bytes',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'suna-ttuf-package-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const first=await packageTtuf(directory),archive=await fs.readFile(first[0].path);
  assert.doesNotThrow(()=>readTtufPackage(archive));
  const statBefore=await fs.stat(first[0].path);
  const copies=await Promise.all([packageTtuf(directory),packageTtuf(directory)]);
  for(const copy of copies)assert.deepEqual(copy,first);
  assert.deepEqual(await fs.readFile(first[0].path),archive);
  assert.equal((await fs.stat(first[0].path)).mtimeMs,statBefore.mtimeMs);
});

test('TTUF packaging refuses same-version byte conflicts without modifying any published archive',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'suna-ttuf-version-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const [archive]=await packageTtuf(directory),prior=path.join(directory,'suna-ttuf-example-0.0.1.zip');
  await fs.writeFile(prior,'prior-version');
  await fs.writeFile(archive.path,'published-conflicting-bytes');
  await assert.rejects(packageTtuf(directory),/PACKAGE_VERSION_CONFLICT.*bump the plugin version/);
  assert.equal(await fs.readFile(archive.path,'utf8'),'published-conflicting-bytes');
  assert.equal(await fs.readFile(prior,'utf8'),'prior-version');
});
