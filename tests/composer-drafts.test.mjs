import test from 'node:test';
import assert from 'node:assert/strict';
import {createComposerDrafts} from '../src/ui/composer-drafts.mjs';
test('late staging remains in origin conversation and detached files cannot return',async()=>{
 const drafts={},pending=[],revoked=[];let seq=0;
 const store=createComposerDrafts({read:id=>drafts[id]??[],write:(id,value)=>drafts[id]=value,stage:(id,file,signal)=>new Promise(resolve=>pending.push({id,file,signal,resolve})),makeId:()=>String(++seq),createUrl:()=>`blob:${seq}`,revokeUrl:url=>revoked.push(url)});
 const first=store.add('a',[{name:'a.png',type:'image/png',size:5}]);
 const second=store.add('b',[{name:'b.txt',type:'text/plain',size:4}]);
 assert.equal(drafts.a[0].status,'uploading');store.detach('a','1');assert.equal(pending[0].signal.aborted,true);
 pending[0].resolve({id:'server-a'});pending[1].resolve({id:'server-b'});await Promise.all([first,second]);
 assert.equal(drafts.a.length,0);assert.equal(drafts.b[0].id,'server-b');assert.equal(drafts.b[0].status,'ready');
 store.dispose();assert.deepEqual(revoked,['blob:1']);
});
test('staging failures retain removable item and teardown suppresses late writes',async()=>{
 const drafts={};let resolve;
 const store=createComposerDrafts({read:id=>drafts[id]??[],write:(id,value)=>drafts[id]=value,stage:()=>new Promise(done=>resolve=done),makeId:()=> 'x'});
 const job=store.add('a',[{name:'x',type:'text/plain',size:2}]);store.dispose();resolve({id:'late'});await job;
 assert.equal(drafts.a[0].status,'uploading');
 const errorStore=createComposerDrafts({read:id=>drafts[id]??[],write:(id,value)=>drafts[id]=value,stage:async()=>{throw Error('权限不足')},makeId:()=> 'y'});
 await errorStore.add('b',[{name:'x',type:'text/plain',size:2}]);assert.equal(drafts.b[0].status,'error');assert.equal(drafts.b[0].error,'权限不足');
});
