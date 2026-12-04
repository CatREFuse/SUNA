import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createModelImagePreparer,IMAGE_PROCESSING_LIMITS} from '../src/core/model-image-preparation.mjs';
import {createWorkbenchMedia} from '../src/core/workbench-media.mjs';
import {createComposerAttachments} from '../src/core/composer-attachments.mjs';
import {createMessageImageAccess} from '../src/core/message-image-access.mjs';
import {createGroupMediaReferences} from '../src/core/group-media-reference.mjs';
const hash=b=>createHash('sha256').update(b).digest('hex');
const make=(width,height,channels=3)=>sharp({create:{width,height,channels,background:{r:120,g:80,b:140,alpha:0.5}}});
const value=async data=>{const m=await sharp(data).metadata();return {data,descriptor:{mime:'image/'+(m.format==='jpeg'?'jpeg':m.format),width:m.width,height:m.height,sha256:hash(data)}};};
const message=(url,id='m',conversationId='c')=>({id,conversationId,sequence:1,sender:{type:'human',id:'u',name:'user'},blocks:[{type:'image',url}]});

test('small valid image is byte-exact, independently owned, and its cache is scoped and bounded',async()=>{
 const p=createModelImagePreparer({maxCacheBytes:2048,maxCacheEntries:2}),v=await value(await make(24,20).png().toBuffer()),original=hash(v.data);
 const a=await p.prepare(v,{scope:'role-a/conversation-a'}),b=await p.prepare(v,{scope:'role-a/conversation-a'});assert(a.data.equals(v.data));assert.notEqual(a.data,v.data);a.dispose();assert(b.data.some(x=>x!==0));assert.equal(p.stats().cacheHits,1);b.dispose();
 const c=await p.prepare(v,{scope:'role-b/conversation-a'});c.dispose();assert.equal(p.stats().decodes,2);const d=await p.prepare(v,{scope:'role-a/conversation-b'});d.dispose();assert.equal(p.stats().cacheEntries,2);assert(p.stats().cacheBytes<=2048);assert.equal(hash(v.data),original);p.clear();assert.equal(p.stats().cacheBytes,0);
});
test('cache never bypasses a changed descriptor, original hash, or revoked authority',async()=>{
 const p=createModelImagePreparer(),v=await value(await make(8,9).png().toBuffer());(await p.prepare(v,{scope:'a'})).dispose();
 await assert.rejects(p.prepare({...v,descriptor:{...v.descriptor,width:99}},{scope:'a'}),{code:'MESSAGE_IMAGE_PROCESSING_FAILED'});
 await assert.rejects(p.prepare({...v,data:Buffer.from('corrupt')},{scope:'a'}),{code:'MESSAGE_IMAGE_PROCESSING_FAILED'});
 await assert.rejects(p.prepare(v,{scope:'a',assertCurrent:()=>false}),{code:'RUN_CANCELLED'});assert.equal(p.stats().cacheHits,0);p.clear();
});
test('cached pixels expire without another read and are removed when their signal is revoked',async()=>{
 const p=createModelImagePreparer({cacheTtlMs:20}),v=await value(await make(7,8).png().toBuffer()),controller=new AbortController();(await p.prepare(v,{scope:'a',signal:controller.signal})).dispose();assert.equal(p.stats().cacheEntries,1);controller.abort();assert.equal(p.stats().cacheBytes,0);(await p.prepare(v,{scope:'b'})).dispose();await new Promise(resolve=>setTimeout(resolve,35));assert.equal(p.stats().cacheEntries,0);p.clear();
});
test('large portrait adapts to the supplied edge, pixel and byte budget without touching original',async()=>{
 const p=createModelImagePreparer(),v=await value(await make(5464,8192).jpeg({quality:95}).toBuffer()),before=hash(v.data);
 const result=await p.prepare(v,{limits:{side:1024,pixels:700000,bytes:150000}});const m=await sharp(result.data).metadata();assert(Math.max(m.width,m.height)<=1024);assert(m.width*m.height<=700000);assert(result.data.length<=150000);assert.equal(hash(v.data),before);assert.equal(result.sourceSha256,before);assert.equal(result.descriptor.sha256,hash(result.data));result.dispose();p.clear();
});
test('transparent image retains alpha in a reduced derivative and is never enlarged',async()=>{
 const p=createModelImagePreparer(),v=await value(await make(500,300,4).png().toBuffer()),r=await p.prepare(v,{limits:{side:100}}),m=await sharp(r.data).metadata();assert(m.hasAlpha);assert(m.width<=100&&m.height<=100);r.dispose();p.clear();
});
test('upload archives original dimensions beyond the old edge gate, and desktop input compresses them',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-upload-large-'));t.after(()=>rm(root,{recursive:true,force:true}));const bytes=await make(20000,2).png().toBuffer();
 const store=await createComposerAttachments({root:path.join(root,'uploads'),mediaDir:path.join(root,'media'),getConversation:id=>({id,active:true})});t.after(()=>store.close());const {attachment}=await store.stage({conversationId:'c',requestId:'large-image',name:'wide.png',mime:'image/png',data:bytes.toString('base64')});assert.equal(attachment.width,20000);const original=await store.download({conversationId:'c',attachmentId:attachment.id});assert(original.bytes.equals(bytes));original.bytes.fill(0);
 const media=createWorkbenchMedia({workspace:path.join(root,'workspace'),mediaDir:path.join(root,'media')});const access=createMessageImageAccess({characterId:'a',conversationId:'c',messages:[message(attachment.url)],readStored:media.readStored});const batch=await access.load();assert(batch.images[0].width<=4096);batch.images[0].bytes.fill(0);await assert.rejects(store.download({conversationId:'other',attachmentId:attachment.id}),{code:'ATTACHMENT_NOT_FOUND'});
});
test('100 MP original is archived and compressed, while decompression bombs fail at processing budget',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-100mp-'));t.after(()=>rm(root,{recursive:true,force:true}));const media=createWorkbenchMedia({workspace:path.join(root,'work'),mediaDir:path.join(root,'media')}),bytes=await make(10000,10000).jpeg().toBuffer(),saved=await media.persistBytes(bytes);assert.equal(saved.width*saved.height,100000000);
 const p=createModelImagePreparer(),r=await p.prepare(await media.readStored(saved.relativePath),{limits:{side:1000}});assert(r.descriptor.width<=1000);r.dispose();
 await assert.rejects(p.prepare({data:Buffer.from([1]),descriptor:{mime:'image/png',width:IMAGE_PROCESSING_LIMITS.decodePixels+1,height:1}}),{code:'MESSAGE_IMAGE_RESOURCE_LIMIT'});p.clear();
});
test('truncated payloads, cancellation, zero budget and invalid deadlines never return image bytes',async()=>{
 const p=createModelImagePreparer(),v=await value(await make(30,20).png().toBuffer());await assert.rejects(p.prepare({...v,data:v.data.subarray(0,30)}),{code:'MESSAGE_IMAGE_PROCESSING_FAILED'});
 const controller=new AbortController();controller.abort();await assert.rejects(p.prepare(v,{signal:controller.signal}));await assert.rejects(p.prepare(v,{limits:{bytes:0}}),{code:'MESSAGE_IMAGES_TOO_LARGE'});await assert.rejects(p.prepare(v,{deadline:NaN}),{code:'MESSAGE_IMAGE_PROCESSING_TIMEOUT'});assert.equal(p.stats().pending,0);p.clear();
});
test('group references verify original authority before each read and erase returned derivatives on revoke',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-group-large-'));t.after(()=>rm(root,{recursive:true,force:true}));const media=createWorkbenchMedia({workspace:path.join(root,'work'),mediaDir:path.join(root,'media')}),saved=await media.persistBytes(await make(6000,1000).jpeg().toBuffer());let allowed=true;
 const port=createGroupMediaReferences({characterId:'a',conversationId:'c',runId:'r',messages:[message(saved.url)],readStored:media.readStored,assertCurrent:()=>allowed});t.after(()=>port.dispose());const ref=port.project()[0].text.match(/suna-media:\/\/[a-f0-9]{64}\.(?:png|jpg|gif|webp)/)[0];const image=await port.read(ref,{limits:{side:1000,bytes:50000}});assert(image.width<=1000);assert.equal(image.sourceSha256,saved.sha256);assert.equal(image.sha256,hash(image.bytes));allowed=false;await assert.rejects(port.read(ref),{code:'RUN_CANCELLED'});port.dispose();assert(image.bytes.every(b=>b===0));
});
