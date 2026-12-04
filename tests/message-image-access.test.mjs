import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,symlink,link,rename} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {deflateSync} from 'node:zlib';
import {createWorkbenchMedia} from '../src/core/workbench-media.mjs';
import {createMessageImageAccess,MESSAGE_IMAGE_LIMITS} from '../src/core/message-image-access.mjs';
import {crc32} from '../src/channels/archive.mjs';

function png(width=2,height=2) {
  const chunk=(type,data)=>{const name=Buffer.from(type),size=Buffer.alloc(4),crc=Buffer.alloc(4);size.writeUInt32BE(data.length);crc.writeUInt32BE(crc32(Buffer.concat([name,data])));return Buffer.concat([size,name,data,crc]);};
  const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(width);ihdr.writeUInt32BE(height,4);ihdr[8]=8;ihdr[9]=6;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',ihdr),chunk('IDAT',deflateSync(Buffer.alloc((width*4+1)*height))),chunk('IEND',Buffer.alloc(0))]);
}
async function setup(t) {
  const dir=await mkdtemp(path.join(tmpdir(),'suna-message-images-')),mediaDir=path.join(dir,'attachments');
  const media=createWorkbenchMedia({workspace:path.join(dir,'workspace'),mediaDir});
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const bytes=png(),saved=await media.persistBytes(bytes);
  const message=(id='m',extra={})=>({id,sequence:3,conversationId:'c',sender:{type:'human',id:'200',name:'昵称',isAdmin:true},blocks:[{type:'text',text:'看图'},{type:'image',url:saved.url}],...extra});
  const port=(messages=[message()],extra={})=>createMessageImageAccess({characterId:'a',conversationId:'c',messages,readStored:media.readStored,...extra});
  return {dir,mediaDir,media,bytes,saved,message,port};
}

test('verified archived bytes retain source order and whitelist identities without paths or authority',async t=>{
  const f=await setup(t),message=f.message(),port=f.port([message]);
  message.blocks[1].url='https://changed.invalid/';message.sender.name='changed';
  const {images}=await port.load();assert.equal(images.length,1);
  assert.deepEqual(images[0],{messageId:'m',sequence:3,sender:{type:'human',id:'200',name:'昵称'},blockIndex:1,mime:'image/png',bytes:f.bytes,width:2,height:2});
  assert.equal('url' in images[0],false);assert.equal('relativePath' in images[0],false);images[0].bytes.fill(0);
  assert.equal(JSON.stringify(port).includes(f.bytes.toString('base64')),false);
});

test('unrelated conversation and nonvisible messages never become image input',async t=>{
  const f=await setup(t);
  assert.equal(f.port([f.message('other',{conversationId:'other'}),f.message('failed',{status:'failed'}),f.message('system',{sender:{type:'system'}}),f.message('internal',{source:{internal:true}})]),undefined);
});

test('image references are sequence ordered and exclude later role replies beyond the trigger waterline',async t=>{
  const f=await setup(t),port=f.port([f.message('later-role',{sequence:5,sender:{type:'character',id:'other-role'}}),f.message('second',{sequence:4}),f.message('first',{sequence:2})],{maxSequence:4});
  const {images}=await port.load();assert.deepEqual(images.map(image=>image.messageId),['first','second']);for(const image of images)image.bytes.fill(0);
});

test('all image reads are atomic and failures erase earlier successful buffers',async t=>{
  const f=await setup(t),held=[];let reads=0;
  const port=f.port([f.message('one'),f.message('two')],{readStored:async(...args)=>{if(++reads===2)throw Error('private path should not escape');const image=await f.media.readStored(...args);held.push(image.data);return image;}});
  await assert.rejects(port.load(),error=>error.code==='MESSAGE_IMAGE_UNAVAILABLE'&&!error.message.includes('private path'));
  assert.ok(held[0].every(byte=>byte===0));
});

test('abort or revoked authority after a read erases the partial set',async t=>{
  const f=await setup(t),abort=new AbortController();let held;
  const port=f.port(undefined,{signal:abort.signal,readStored:async(...args)=>{const result=await f.media.readStored(...args);held=result.data;abort.abort();return result;}});
  await assert.rejects(port.load(),{name:'AbortError'});assert.ok(held.every(byte=>byte===0));
  let allowed=true;const restricted=f.port(undefined,{assertCurrent:()=>{if(!allowed)throw Object.assign(Error('revoked'),{code:'RUN_CANCELLED'});}});allowed=false;
  assert.throws(()=>restricted.assertCurrent(),{code:'RUN_CANCELLED'});await assert.rejects(restricted.load(),{code:'RUN_CANCELLED'});
});

test('canonical URLs, file hash, suffix and bytes are all checked before model input',async t=>{
  const f=await setup(t);
  for(const url of ['https://remote.invalid/a.png','file:///etc/passwd','/media-local/../secret.png',f.saved.url+'?x=1','/media-local/'+'a'.repeat(64)+'.svg'])await assert.rejects(f.port([f.message('bad',{blocks:[{type:'image',url}]})]).load(),{code:'MESSAGE_IMAGE_UNAVAILABLE'});
  await writeFile(path.join(f.mediaDir,f.saved.relativePath),png(3,3));
  await assert.rejects(f.port().load(),{code:'MESSAGE_IMAGE_UNAVAILABLE'});
});

test('symlink files, hardlinks and symlink roots cannot authorize media reads',async t=>{
  const f=await setup(t),file=path.join(f.mediaDir,f.saved.relativePath),outside=path.join(f.dir,'outside.png');
  await rename(file,outside);await symlink(outside,file);await assert.rejects(f.port().load(),{code:'MESSAGE_IMAGE_UNAVAILABLE'});
  await rm(file);await link(outside,file);await assert.rejects(f.port().load(),{code:'MESSAGE_IMAGE_UNAVAILABLE'});
  await rm(file);await rename(outside,file);const real=path.join(f.dir,'real');await rename(f.mediaDir,real);await symlink(real,f.mediaDir);
  await assert.rejects(f.port().load(),{code:'MESSAGE_IMAGE_UNAVAILABLE'});
});

test('count, individual bytes, total bytes and dimensions have explicit bounded failures',async t=>{
  const f=await setup(t);let reads=0;
  await assert.rejects(f.port(Array.from({length:17},(_,i)=>f.message(String(i))),{readStored:()=>{reads++;assert.fail();}}).load(),{code:'MESSAGE_IMAGES_TOO_LARGE'});assert.equal(reads,0);
  await assert.rejects(f.media.readStored(f.saved.relativePath,{maxBytes:1}),{code:'MEDIA_FILE_TOO_LARGE'});
  const large=await f.media.persistBytes(png(4097,1));const prepared=await f.port([f.message('large',{blocks:[{type:'image',url:large.url}]})]).load();assert.ok(prepared.images[0].width<=4096);prepared.images[0].bytes.fill(0);
  const buffers=[];const total=f.port(Array.from({length:4},(_,i)=>f.message(String(i))),{readStored:async()=>{const data=Buffer.alloc(MESSAGE_IMAGE_LIMITS.bytes,1);buffers.push(data);return {data,descriptor:{mime:'image/png',width:2,height:2}};}});
  await assert.rejects(total.load(),{code:'MESSAGE_IMAGE_PROCESSING_FAILED'});assert.ok(buffers.every(buffer=>buffer.every(byte=>byte===0)));
});

test('same media loaded for distinct roles has separate owned buffers',async t=>{
  const f=await setup(t),a=f.port(),b=f.port(undefined,{characterId:'b'}),one=await a.load(),two=await b.load();
  assert.equal(a.characterId,'a');assert.equal(b.characterId,'b');one.images[0].bytes.fill(0);assert.deepEqual(two.images[0].bytes,f.bytes);two.images[0].bytes.fill(0);
});

test('legacy missing speaker name becomes empty without fabricating an identity',async t=>{
  const f=await setup(t),{images}=await f.port([f.message('legacy',{sender:{type:'human',id:'200'}})]).load();
  assert.deepEqual(images[0].sender,{type:'human',id:'200',name:''});images[0].bytes.fill(0);
});

test('malformed trusted reader results fail with a fixed code rather than masking cleanup',async t=>{
  const f=await setup(t);for(const result of [undefined,{data:'not bytes',descriptor:{}},{data:Buffer.from([1,2])}])await assert.rejects(f.port(undefined,{readStored:async()=>result}).load(),{code:'MESSAGE_IMAGE_UNAVAILABLE'});
});
