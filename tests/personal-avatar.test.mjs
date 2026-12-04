import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTick} from 'vue';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {componentFixture} from './vue-setup-fixture.mjs';
const url='/assets-local/12345678-1234-1234-1234-123456789abc/image.png';
test('personal avatar is versioned, isolated from roles/groups and survives reopening; clear restores default',async t=>{
 const dataDir=await mkdtemp(path.join(tmpdir(),'suna-personal-avatar-'));let book=createBookService({dataDir});t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true})});
 const before=book.snapshot(),v=before.settings.version;
 assert.equal(before.settings.personalAvatarUrl,'');
 assert.throws(()=>book.setSettings({personalAvatarUrl:url}),{code:'EXPECTED_VERSION_REQUIRED'});
 for(const bad of ['https://example.org/a.png','data:image/png;base64,abc','/assets-local/../../a.png',null,123,'/assets-local/12345678-1234-1234-1234-123456789abc/model.vrm'])assert.throws(()=>book.setSettings({personalAvatarUrl:bad,expectedVersion:v}),{code:'INVALID_SETTINGS'});
 const saved=book.setSettings({personalAvatarUrl:url,expectedVersion:v});assert.equal(saved.personalAvatarUrl,url);
 assert.throws(()=>book.setSettings({personalAvatarUrl:'',expectedVersion:v}),{code:'VERSION_CONFLICT'});
 assert.deepEqual(book.snapshot().characters,before.characters);assert.deepEqual(book.snapshot().conversations,before.conversations);
 await book.close();book=createBookService({dataDir});assert.equal(book.snapshot().settings.personalAvatarUrl,url);
 assert.equal(book.setSettings({personalAvatarUrl:'',expectedVersion:book.snapshot().settings.version}).personalAvatarUrl,'');
});
test('avatar controls keep failed changes honest and guard disabled/unsupported instances',async t=>{
 const f=await componentFixture(t,'components/PersonalAvatarSettings.vue',{settings:{personalAvatarUrl:url,version:3},active:true});
 const saving=f.ui.save();assert.equal(f.ui.busy.value,true);assert.deepEqual(f.calls[0].body,{personalAvatarUrl:'',expectedVersion:3});assert.equal(await f.ui.save(),false);f.calls[0].reject(new Error('版本冲突'));assert.equal(await saving,false);assert.equal(f.props.settings.personalAvatarUrl,url);assert.match(f.ui.error.value,/版本冲突/);
 f.props.active=false;await nextTick();assert.equal(await f.ui.save(),false);f.props.active=true;delete f.props.settings.personalAvatarUrl;await nextTick();assert.equal(await f.ui.save(),false);assert.equal(f.calls.length,1);
});
test('successful clear requires matching response and newer version; invalid files never upload',async t=>{
 const f=await componentFixture(t,'components/PersonalAvatarSettings.vue',{settings:{personalAvatarUrl:url,version:3},active:true});
 assert.equal(await f.ui.save({type:'image/svg+xml',size:3}),false);assert.equal(f.calls.length,0);
 const invalid=f.ui.save();f.calls[0].resolve({version:4,personalAvatarUrl:url});assert.equal(await invalid,false);
 const valid=f.ui.save();f.calls[1].resolve({version:4,personalAvatarUrl:''});assert.equal(await valid,true);assert.equal(f.props.settings.personalAvatarUrl,url);assert.ok(f.events.some(([name])=>name==='refresh'));
});
test('leaving appearance or unmounting during import never submits an avatar setting',async t=>{
 let release,closed=0;const f=await componentFixture(t,'components/PersonalAvatarSettings.vue',{settings:{personalAvatarUrl:'',version:3},active:true},{upload:()=>new Promise(resolve=>{release=resolve}),globals:{createImageBitmap:async()=>({width:128,height:256,close(){closed++}}),File:class File{},document:{createElement:()=>({getContext:()=>({drawImage(){}}),toBlob:callback=>callback({})})}}});
 const saving=f.ui.save({type:'image/jpeg',size:10});for(let i=0;i<10&&!release;i++)await Promise.resolve();assert.equal(typeof release,'function');f.props.active=false;await nextTick();release({type:'frames',url});assert.equal(await saving,false);assert.equal(f.calls.length,0);assert.equal(closed,1);assert.equal(f.ui.busy.value,false);
});
