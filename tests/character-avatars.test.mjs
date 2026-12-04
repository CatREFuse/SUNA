import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,symlink,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createCharacterAvatars} from '../src/plugins/character-avatars.mjs';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64');
test('role avatar projection uses controlled local bytes and never accepts arbitrary URLs or paths',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-role-avatar-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'characters'));await writeFile(path.join(root,'characters/aiko.png'),png);
 const calls=[],service=createCharacterAvatars({uiDir:root,resolveAsset:async url=>{calls.push(url);return path.join(root,'characters/aiko.png')},resolveMedia:async url=>{calls.push(url);return path.join(root,'characters/aiko.png')}});
 const expected={dataUrl:'data:image/png;base64,'+png.toString('base64')};assert.deepEqual(await service.get({avatarUrl:'/characters/aiko.png'}),expected);
 for(const avatarUrl of ['https://q.qlogo.cn/secret','file:///etc/passwd','/characters/../aiko.png','/characters/%61iko.png','/characters/aiko.png?token=secret','data:image/png;base64,abc','/assets-local/../../secret.png'])assert.deepEqual(await service.get({avatarUrl}),{dataUrl:null});
 assert.equal(calls.length,0);
 assert.deepEqual(await service.get({avatarUrl:'/media-local/'+ 'a'.repeat(64)+'.png'}),expected);
 assert.deepEqual(await service.get({avatarUrl:'/assets-local/avatar/aiko.png'}),expected);assert.equal(calls.length,2);
 await writeFile(path.join(root,'outside.png'),png);await symlink(path.join(root,'outside.png'),path.join(root,'characters/link.png'));assert.deepEqual(await service.get({avatarUrl:'/characters/link.png'}),{dataUrl:null});
 for(const data of [Buffer.from('<svg onload="secret"/>'),Buffer.alloc(2*1024*1024+1)]){await writeFile(path.join(root,'characters/bad.png'),data);assert.deepEqual(await service.get({avatarUrl:'/characters/bad.png'}),{dataUrl:null});}
 assert.deepEqual(await service.get({avatarUrl:'/characters/missing.png'}),{dataUrl:null});
});
