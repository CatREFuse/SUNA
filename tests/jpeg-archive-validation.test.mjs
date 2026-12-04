import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,readdir,rm,mkdir,realpath} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {createHash} from 'node:crypto';
import sharp from 'sharp';
import {imageInfo,createWorkbenchMedia} from '../src/core/workbench-media.mjs';
import {inspectStreamedImage} from '../src/core/streamed-image-file.mjs';
import {JpegStructure,JPEG_MAX_PIXELS} from '../src/core/jpeg-validation.mjs';
import {createControlledAttachments} from '../src/core/controlled-attachments.mjs';

const invalid = error => error.code === 'MEDIA_INVALID_IMAGE';
async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(),'suna-jpeg-regression-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const workspace=path.join(root,'work'),mediaDir=path.join(root,'media');
  await mkdir(workspace);
  return {root,workspace,mediaDir,media:createWorkbenchMedia({
    workspace,mediaDir,assetRoot:workspace,
    resolveAsset:url=>path.join(workspace,url.slice('/assets-local/'.length)),
  })};
}
const jpeg = progressive => sharp({create:{width:96,height:64,channels:3,background:'#3197ab'}}).jpeg({progressive}).toBuffer();

for (const progressive of [false,true]) {
  test(`JPEG ${progressive?'progressive':'baseline'} accepts arbitrary EOI suffix and preserves all bytes on every media entry`,async t=>{
    const f=await fixture(t),base=await jpeg(progressive);
    const original=Buffer.concat([base,Buffer.from([0,255,216,255,0,255,217]),Buffer.from('arbitrary suffix')]);
    assert.deepEqual(imageInfo(original),{mime:'image/jpeg',extension:'jpg',width:96,height:64});
    const parser=new JpegStructure();
    for(const byte of original)parser.write(Buffer.from([byte]));
    assert.equal(parser.finish().width,96);
    const source=path.join(f.workspace,'original.jpg');
    await writeFile(source,original);
    assert.equal((await inspectStreamedImage(source)).height,64);
    const expected=createHash('sha256').update(original).digest('hex');
    const results=[
      await f.media.persist('original.jpg'),
      await f.media.persistBytes(original),
      await f.media.persistImageStream(Readable.from([original])),
    ];
    for(const saved of results) {
      assert.equal(saved.sha256,expected);
      assert((await readFile(await f.media.resolveStored(saved.relativePath))).equals(original));
      const read=await f.media.readStored(saved.relativePath);
      assert(read.data.equals(original));
    }
    const avatar=await f.media.persistAvatarBytes(original);
    assert((await readFile(path.join(f.workspace,avatar.src))).equals(original));
    assert.equal((await f.media.inspect('original.jpg')).sha256,expected);
    assert((await f.media.readWorkbench('original.jpg')).data.equals(original));
    const selfie=await f.media.getSelfie({type:'frames',url:'/assets-local/original.jpg'});
    assert((await readFile(path.join(f.workspace,selfie.src))).equals(original));
    assert.deepEqual(await readdir(f.mediaDir),[`${expected}.jpg`]);
  });
}

// Synthetic 2x2 grayscale samples encoded by MozJPEG with arithmetic coding.
const arithmeticJpeg = {
  sequential:
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a' +
    'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/yQALCAACAAIBAREA/8wABgAQEAX/2gAI' +
    'AQEAAD8A0qRxFYsDT4k1Bk92oh5L4mi42dwn/wD/2Q==',
  progressive:
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a' +
    'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/ygALCAACAAIBAREA/8wABAAQ/9oACAEB' +
    'AAAAAdJX/8wABBAF/9oACAEBAAEFAhgcV3j/zAAEEAX/2gAIAQEABj8CCq2CqOT/zAAEEAX/2gAI' +
    'AQEAAT8hftSrgP/aAAgBAQAAABD/zAAEEAX/2gAIAQEAAT8Qpcx6LK7A/9k=',
};
for (const [format, encoded] of Object.entries(arithmeticJpeg)) {
  test(`JPEG arithmetic ${format} remains readable and archives original bytes`, async t => {
    const f = await fixture(t);
    const original = Buffer.concat([Buffer.from(encoded, 'base64'), Buffer.from('suffix')]);
    const saved = await f.media.persistImageStream(Readable.from([original]));
    assert.deepEqual(imageInfo(original), {mime:'image/jpeg', extension:'jpg', width:2, height:2});
    assert((await f.media.readStored(saved.relativePath)).data.equals(original));
  });
}

test('missing EOI, fake head/tail, malformed segment and empty/truncated scan are rejected structurally',async t=>{
  const f=await fixture(t),base=await jpeg(false),sos=base.indexOf(Buffer.from([255,218]));
  const length=base.readUInt16BE(sos+2),entropy=sos+2+length;
  const cases=[
    base.subarray(0,-2),
    Buffer.from('ffd8ffe00001ffd9','hex'),
    Buffer.concat([base.subarray(0,sos),Buffer.from('ffdaffff00ffd9','hex')]),
    Buffer.concat([base.subarray(0,entropy),Buffer.from([255,217])]),
    base.subarray(0,entropy+1),
  ];
  for(const [i,bytes] of cases.entries()) {
    assert.throws(()=>imageInfo(bytes),invalid);
    const file=path.join(f.workspace,`${i}.jpg`);await writeFile(file,bytes);
    await assert.rejects(inspectStreamedImage(file),invalid);
    await assert.rejects(f.media.persistBytes(bytes),invalid);
  }
});

test('framed but corrupt entropy is rejected by full decode at all async admission/read paths',async t=>{
  const f=await fixture(t),base=await jpeg(false),sos=base.indexOf(Buffer.from([255,218]));
  const entropy=sos+2+base.readUInt16BE(sos+2);
  const corrupt=Buffer.concat([base.subarray(0,entropy),Buffer.from([1,255,217])]);
  // Sync API is framing-only; it must remain synchronous for existing callers.
  assert.equal(imageInfo(corrupt).width,96);
  const source=path.join(f.workspace,'corrupt.jpg');await writeFile(source,corrupt);
  for(const action of [
    ()=>inspectStreamedImage(source),()=>f.media.inspect('corrupt.jpg'),
    ()=>f.media.persist('corrupt.jpg'),()=>f.media.readWorkbench('corrupt.jpg'),
    ()=>f.media.persistBytes(corrupt),()=>f.media.persistAvatarBytes(corrupt),
    ()=>f.media.persistImageStream(Readable.from([corrupt])),
    ()=>f.media.getSelfie({type:'frames',url:'/assets-local/corrupt.jpg'}),
  ]) await assert.rejects(action,invalid);
  const hash=createHash('sha256').update(corrupt).digest('hex');
  await mkdir(f.mediaDir,{recursive:true});await writeFile(path.join(f.mediaDir,`${hash}.jpg`),corrupt);
  await assert.rejects(f.media.readStored(`${hash}.jpg`),invalid);
  await assert.rejects(f.media.resolveStored(`${hash}.jpg`),invalid);
});

test('streaming scan crosses chunk boundaries and does not mistake APP payload EOI for termination',async t=>{
  const f=await fixture(t),base=await jpeg(true),app=Buffer.alloc(65537,13);
  app[0]=255;app[1]=239;app.writeUInt16BE(65535,2);
  app[100]=255;app[101]=217;
  const original=Buffer.concat([base.subarray(0,2),...Array(5).fill(app),base.subarray(2),Buffer.alloc(300000,255)]);
  const source=path.join(f.workspace,'chunked.jpg');await writeFile(source,original);
  assert.equal((await inspectStreamedImage(source)).width,96);
  const truncated=original.subarray(0,2+5*app.length+base.length-4);
  assert.throws(()=>imageInfo(truncated),invalid);
  await writeFile(source,truncated);
  await assert.rejects(inspectStreamedImage(source),invalid);
});

test('archive pixel safety budget is explicit and exceeds 100MP; oversized SOF fails before decode',async t=>{
  assert(JPEG_MAX_PIXELS>100000000);
  const f=await fixture(t),bytes=await jpeg(false);
  const sof=bytes.indexOf(Buffer.from([255,192]));
  bytes.writeUInt16BE(65535,sof+5);bytes.writeUInt16BE(65535,sof+7);
  const limit=error=>error.code==='MEDIA_IMAGE_LIMIT'&&/268402689/.test(error.message);
  assert.throws(()=>imageInfo(bytes),limit);
  const file=path.join(f.workspace,'oversized.jpg');await writeFile(file,bytes);
  await assert.rejects(inspectStreamedImage(file),limit);
  await assert.rejects(f.media.persistBytes(bytes),limit);
});

test('controlled originalImage caller accepts suffix but does not rely on sync framing for corrupt entropy',async t=>{
  const f=await fixture(t),store=await createControlledAttachments({
    root:path.join(f.root,'controlled'),getConversation:id=>({id,active:true}),
  });
  t.after(()=>store.close());
  const base=await jpeg(false),sos=base.indexOf(Buffer.from([255,218]));
  const corrupt=Buffer.concat([base.subarray(0,sos+2+base.readUInt16BE(sos+2)),Buffer.from([1,255,217])]);
  for(const [i,data] of [Buffer.concat([base,Buffer.from('suffix')]),corrupt].entries()) {
    const start=await store.begin({conversationId:'c',requestId:`jpeg-${i}`,name:'original.jpg',mime:'image/jpeg',size:data.length});
    await store.chunk({conversationId:'c',uploadId:start.uploadId,offset:0,data:data.toString('base64')});
    const {attachment}=await store.commit({conversationId:'c',uploadId:start.uploadId});
    const scope=store.createRunReader({conversationId:'c',characterId:'role',runId:`run-${i}`,attachments:[attachment],assertCurrent:()=>{}});
    try {
      const read=()=>scope.readOriginalImage(scope.descriptors[0].ref,8*1024*1024);
      if(i===0)assert((await read()).data.equals(data));
      else await assert.rejects(read);
    } finally {scope.dispose();}
  }
});
