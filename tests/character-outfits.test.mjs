import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createAssetStore} from '../src/assets/asset-store.mjs';
import {createBookService} from '../src/core/book-service.mjs';

test('an imported outfit preserves the previous appearance and is isolated to its role across reopen', async t => {
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-outfit-'));
  let book=createBookService({dataDir});
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
  const assets=createAssetStore({dataDir});
  const bytes=await readFile(new URL('../public/mockup/avatars/sample-1.jpg',import.meta.url));
  const asset=await assets.importAsset({name:'装扮.png',data:bytes.toString('base64')});
  const imported=await assets.readImportedAsset(asset.url);
  assert.equal(imported.url,asset.url);
  await assert.rejects(assets.readImportedAsset(asset.url.replace('/image.png','/.asset.json')));
  const legacy={type:'frames',url:'/characters/aiko.png',name:'原形象'};
  const role=book.createCharacter({name:'测试角色',pet:legacy});
  const other=book.createCharacter({name:'其他角色'});
  assert.throws(()=>book.updateCharacter(role.id,{outfit:{imported}}),{code:'EXPECTED_VERSION_REQUIRED'});
  const saved=book.updateCharacter(role.id,{outfit:{imported},expectedVersion:role.version});
  assert.deepEqual(saved.outfits.map(item=>item.url),[legacy.url,asset.url]);
  assert.equal(saved.pet.url,asset.url);
  assert.throws(()=>book.updateCharacter(role.id,{outfit:{url:legacy.url},expectedVersion:role.version}),{code:'VERSION_CONFLICT'});
  assert.throws(()=>book.updateCharacter(other.id,{outfit:{url:asset.url},expectedVersion:other.version}),{code:'INVALID_OUTFIT'});
  await book.close();
  book=createBookService({dataDir});
  const current=book.snapshot().characters.find(item=>item.id===role.id);
  assert.equal(current.pet.url,asset.url);
  const restored=book.updateCharacter(role.id,{outfit:{url:legacy.url},expectedVersion:current.version});
  assert.deepEqual(restored.pet,legacy);
  assert.equal(restored.outfits.length,2);
});

test('3D outfit changes use owned URLs or a verified import, require a revision, and preserve the frame outfit',async t=>{
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-model-outfit-'));
  const book=createBookService({dataDir});
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true})});
  const assets=createAssetStore({dataDir});
  const glb=await assets.importBytes({name:'学校.glb'},await readFile(new URL('../plugins/ocean-classroom/scene.glb',import.meta.url)));
  const frame={type:'frames',url:'/characters/aiko.png'};
  let role=book.createCharacter({name:'test',pet:frame});
  assert.deepEqual(book.outfitForPetPatch(role.id,glb),{imported:glb});
  assert.throws(()=>book.updateCharacter(role.id,{pet:glb}),{code:'INVALID_OUTFIT'});
  const saved=await assets.readImportedAsset(glb.url);
  assert.throws(()=>book.updateCharacter(role.id,{outfit:{imported:saved}}),{code:'EXPECTED_VERSION_REQUIRED'});
  role=book.updateCharacter(role.id,{expectedVersion:role.version,outfit:{imported:saved}});
  assert.deepEqual(role.outfits.map(p=>p.type),['frames','glb']);
  assert.throws(()=>book.outfitForPetPatch(role.id,{...glb,type:'frames'}),{code:'INVALID_OUTFIT'});
  assert.throws(()=>book.outfitForPetPatch(role.id,{...glb,url:'https://example.invalid/model.glb'}),{code:'INVALID_OUTFIT'});
  const change=book.outfitForPetPatch(role.id,frame);
  assert.throws(()=>book.updateCharacter(role.id,{outfit:change,expectedVersion:role.version-1}),{code:'VERSION_CONFLICT'});
  role=book.updateCharacter(role.id,{outfit:change,expectedVersion:role.version});
  assert.deepEqual(role.pet,{...frame,columns:1,rows:1,fps:8});
  assert.deepEqual(book.outfitForPetPatch(role.id,glb),{url:glb.url});
});

test('catalog-only import retains the exact worn outfit or empty selection across reload',async t=>{
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-catalog-only-'));
  let book=createBookService({dataDir});
  t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true})});
  const assets=createAssetStore({dataDir});
  const model=await assets.importBytes({name:'模型.glb'},await readFile(new URL('../plugins/ocean-classroom/scene.glb',import.meta.url)));
  const frame={type:'frames',url:'/characters/aiko.png',columns:2,rows:2,fps:11};
  const roles=[book.createCharacter({name:'原装扮',pet:frame}),book.createCharacter({name:'未选择'})];
  for(const role of roles){
    const update=(outfit,version)=>book.updateCharacter(role.id,{outfit,expectedVersion:version});
    assert.throws(()=>update({imported:model,equip:'false'},role.version),{code:'INVALID_OUTFIT'});
    const saved=update({imported:model,equip:false},role.version);
    assert.deepEqual(saved.pet,role.pet);
    assert.deepEqual(saved.outfits.map(o=>o.url),[...(role.pet?[role.pet.url]:[]),model.url]);
    assert.throws(()=>update({imported:model,equip:false},role.version),{code:'VERSION_CONFLICT'});
    assert.throws(()=>update({imported:model,equip:false},saved.version),{code:'INVALID_OUTFIT'});
    assert.throws(()=>update({url:model.url,equip:false},saved.version),{code:'INVALID_OUTFIT'});
  }
  await book.close();book=createBookService({dataDir});
  for(const role of roles){
    const saved=book.snapshot().characters.find(c=>c.id===role.id);
    assert.deepEqual(saved.pet,role.pet);
    assert.equal(book.sceneActor(role.id).url,model.url);
    const equipped=book.updateCharacter(role.id,{outfit:{url:model.url},expectedVersion:saved.version});
    assert.equal(equipped.pet.url,model.url);
  }
});
