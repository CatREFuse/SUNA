import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,rename,symlink,link,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {deflateSync} from 'node:zlib';
import {crc32} from '../src/channels/archive.mjs';
import {createWorkbenchMedia} from '../src/core/workbench-media.mjs';
import {createGroupMediaReferences,normalizeGroupImageAlt,GROUP_MEDIA_DEFAULT_MAX_MESSAGES,GROUP_MEDIA_READ_INSTRUCTION} from '../src/core/group-media-reference.mjs';

function png(width=2,height=2){
  const chunk=(type,data)=>{const name=Buffer.from(type),length=Buffer.alloc(4),crc=Buffer.alloc(4);length.writeUInt32BE(data.length);crc.writeUInt32BE(crc32(Buffer.concat([name,data])));return Buffer.concat([length,name,data,crc]);};
  const header=Buffer.alloc(13);header.writeUInt32BE(width);header.writeUInt32BE(height,4);header[8]=8;header[9]=6;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.alloc((width*4+1)*height))),chunk('IEND',Buffer.alloc(0))]);
}
const refIn=message=>message.text.match(/suna-media:\/\/[a-f0-9]{64}\.(?:png|jpg|gif|webp)/)?.[0];
async function fixture(t){
  const directory=await mkdtemp(path.join(tmpdir(),'suna-group-media-ref-')),workspace=path.join(directory,'workspace'),mediaDir=path.join(directory,'attachments');
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const media=createWorkbenchMedia({workspace,mediaDir}),bytes=png(),saved=await media.persistBytes(bytes),ports=[];
  t.after(()=>ports.forEach(port=>port.dispose()));
  const message=(sequence=1,extra={})=>({id:'m'+sequence,sequence,conversationId:'group-one',sender:{type:'human',id:'123456',name:'昵称',isAdmin:true},text:'看图片',channelTarget:{accountId:'qq-one'},blocks:[{type:'text',text:'看图片'},{type:'image',url:saved.url,relativePath:saved.relativePath,alt:'平台图片描述',bytes:Buffer.from('must-not-escape')}],...extra});
  const port=(messages=[message()],extra={})=>{const value=createGroupMediaReferences({characterId:'aiko',conversationId:'group-one',runId:'run-one',messages,maxSequence:100,readStored:media.readStored,assertCurrent:()=>{},...extra});ports.push(value);return value;};
  return {directory,workspace,mediaDir,media,bytes,saved,message,port};
}

test('projection is lazy, immutable and stable, with alt plus opaque links instead of source paths or pixels',async t=>{
  const f=await fixture(t),original=f.message(),before=structuredClone(original);let reads=0;
  const port=f.port([original],{readStored:()=>{reads++;assert.fail('projection must never read pixels');}}),first=port.project();
  assert.equal(reads,0);assert.deepEqual(structuredClone(original),before);assert.match(refIn(first[0]),/^suna-media:\/\/[a-f0-9]{64}\.(?:png|jpg|gif|webp)$/);assert.deepEqual(port.project(),first);assert.deepEqual(port.project(first),first);
  assert.deepEqual(first[0].sender,original.sender);assert.deepEqual(first[0].channelTarget,original.channelTarget);assert.equal(first[0].id,original.id);assert.equal(first[0].sequence,original.sequence);
  assert.equal(first[0].blocks[1].type,'text');assert.ok(first[0].text.includes('平台图片描述'));assert.ok(first[0].blocks[1].text.includes(refIn(first[0])));
  const serialized=JSON.stringify(first);for(const secret of [f.saved.url,'must-not-escape','"bytes"','"relativePath"'])assert.ok(!serialized.includes(secret));
  first[0].sender.name='changed';first[0].blocks[1].text='changed';assert.equal(port.project()[0].sender.name,'昵称');assert.ok(port.project()[0].blocks[1].text.includes('媒体链接'));
  assert.ok(GROUP_MEDIA_READ_INSTRUCTION.includes('read_message_image'));assert.ok(GROUP_MEDIA_READ_INSTRUCTION.includes('未成功读取前不得声称'));
});

test('initial snapshots retain at most 64 eligible messages before the trigger waterline',async t=>{
  const f=await fixture(t),messages=Array.from({length:80},(_,index)=>f.message(index+1));
  messages.push(f.message(81,{conversationId:'another-group'}),f.message(82,{source:{internal:true}}),f.message(83,{status:'failed'}),f.message(84,{sender:{type:'system',id:'system'}}));
  const port=f.port(messages,{maxSequence:70}),projected=port.project(messages);
  assert.equal(GROUP_MEDIA_DEFAULT_MAX_MESSAGES,64);assert.equal(projected.length,64);assert.deepEqual([projected[0].sequence,projected.at(-1).sequence],[7,70]);
  assert.deepEqual(port.project([messages[0],messages[69],messages[70]]).map(message=>message.sequence),[70]);
  assert.deepEqual((await port.read(f.saved.url)).bytes,f.bytes);
});

test('Host-configured message windows may exceed the default while keeping the fixed sequence ceiling',async t=>{
  const f=await fixture(t),messages=Array.from({length:180},(_,index)=>f.message(index+1));
  const port=f.port(messages,{maxMessages:128,maxSequence:170}),projected=port.project();
  assert.equal(projected.length,128);assert.deepEqual([projected[0].sequence,projected.at(-1).sequence],[43,170]);
  for(const maxMessages of [0,-1,1.5,1001,'64',null])assert.throws(()=>f.port(messages,{maxMessages}),TypeError);
});

test('stored source metadata is immutable and caller mutations cannot redirect bytes',async t=>{
  const f=await fixture(t),source=f.message(),port=f.port([source]),ref=refIn(port.project()[0]);
  source.blocks[1].url='file:///etc/passwd';source.sender.id='other';source.sequence=99;
  const image=await port.read(ref);
  assert.deepEqual(image.bytes,f.bytes);assert.deepEqual(image.sender,{type:'human',id:'123456',name:'昵称'});assert.equal(image.messageId,'m1');assert.equal(image.sequence,1);assert.equal(image.blockIndex,1);assert.equal(image.sha256,f.saved.sha256);assert.equal(image.byteLength,f.bytes.length);assert.equal(image.mime,'image/png');assert.equal(image.width,2);assert.equal(image.height,2);
  assert.equal('url' in image,false);assert.equal('relativePath' in image,false);assert.equal('isAdmin' in image.sender,false);
  const second=await port.read(ref);image.bytes.fill(0);assert.deepEqual(second.bytes,f.bytes);port.dispose();assert.ok(second.bytes.every(value=>value===0));
});

test('known archive references remain readable across runs, roles, groups and absent projections',async t=>{
  const f=await fixture(t),one=f.port(),ref=refIn(one.project()[0]);
  for(const extra of [{runId:'run-two'},{characterId:'other-role'},{conversationId:'other-group'}]){
    const other=f.port([],extra);const image=await other.read(ref);
    assert.deepEqual(image.bytes,f.bytes);assert.equal(image.archiveRef,ref);assert.equal(image.messageId,undefined);
  }
  for(const bad of [ref+'?token=x',ref.toUpperCase(),ref.replace('suna-media','https'),'/tmp/image.png',f.saved.relativePath,undefined,{},'suna-media://'+'a'.repeat(48)])await assert.rejects(one.read(bad),{code:'MESSAGE_IMAGE_REFERENCE_INVALID'});
  assert.equal(refIn(f.port().project()[0]),ref);
});

test('narrowing message presentation leaves the archived image readable',async t=>{
  const f=await fixture(t),port=f.port([f.message()]),ref=refIn(port.project()[0]);
  assert.deepEqual(port.retainMessages([]),[]);
  assert.deepEqual(port.project(),[]);
  assert.doesNotThrow(()=>port.assertCurrent(ref));
  assert.deepEqual((await port.read(ref)).bytes,f.bytes);
  port.retainMessages(['m1']);assert.deepEqual(port.project(),[]);
});

test('abort and disposal immediately revoke references and erase returned pixels',async t=>{
  const f=await fixture(t),controller=new AbortController(),port=f.port(undefined,{signal:controller.signal}),ref=refIn(port.project()[0]),image=await port.read(ref);
  controller.abort(new Error('private reason'));assert.ok(image.bytes.every(value=>value===0));assert.throws(()=>port.project(),{code:'RUN_CANCELLED'});await assert.rejects(port.read(ref),error=>error.code==='RUN_CANCELLED'&&!error.message.includes('private'));
  port.dispose();port.dispose();
});

test('an ignored abort cannot leak a late reader buffer',async t=>{
  const f=await fixture(t),controller=new AbortController();let entered,release,late,finished;
  const ready=new Promise(resolve=>entered=resolve),held=new Promise(resolve=>release=resolve),returned=new Promise(resolve=>finished=resolve);
  const port=f.port(undefined,{readStored:async()=>{const result=await f.media.readStored(f.saved.relativePath);entered();await held;late=result.data;finished();return result;}}),ref=refIn(port.project()[0]);
  const pending=port.read(ref,{signal:controller.signal});await ready;controller.abort();await assert.rejects(pending,{code:'RUN_CANCELLED'});release();
  await returned;await new Promise(resolve=>setImmediate(resolve));assert.ok(late.every(value=>value===0));
});

test('cancelled calls wipe loaded originals and presentation changes preserve an archive read',async t=>{
  const f=await fixture(t);let allowed=true,raw;
  const port=f.port(undefined,{assertCurrent:()=>allowed,readStored:async(...args)=>{const image=await f.media.readStored(...args);raw=image.data;allowed=false;return image;}}),ref=refIn(port.project()[0]);
  await assert.rejects(port.read(ref),{code:'RUN_CANCELLED'});assert.ok(raw.every(value=>value===0));
  let other,otherRaw;
  other=f.port(undefined,{readStored:async(...args)=>{const image=await f.media.readStored(...args);otherRaw=image.data;other.retainMessages([]);return image;}});
  assert.deepEqual((await other.read(refIn(other.project()[0]))).bytes,f.bytes);assert.ok(otherRaw.every(value=>value===0));
});

test('verified media reader rejects altered bytes, malformed descriptors and over-size images with fixed errors',async t=>{
  const f=await fixture(t);
  for(const transform of [image=>({...image,descriptor:{...image.descriptor,sha256:'0'.repeat(64)}}),image=>({...image,descriptor:{...image.descriptor,bytes:1}}),image=>({...image,descriptor:{...image.descriptor,mime:'image/jpeg'}}),image=>({...image,descriptor:{...image.descriptor,width:4097}}),image=>({...image,data:Buffer.from('changed bytes')}),()=>undefined]){
    let raw;const port=f.port(undefined,{readStored:async(...args)=>{const original=await f.media.readStored(...args);raw=original.data;const changed=transform(original);if(changed?.data!==raw)raw.fill(0);return changed;}}),ref=refIn(port.project()[0]);
    await assert.rejects(port.read(ref),e=>['MESSAGE_IMAGE_UNAVAILABLE','MESSAGE_IMAGE_PROCESSING_FAILED'].includes(e.code));assert.ok(raw.every(value=>value===0));
  }
  const port=f.port(undefined,{readStored:()=>{throw new Error('private path /Users/person/secret.png signed-token');}});await assert.rejects(port.read(refIn(port.project()[0])),error=>error.code==='MESSAGE_IMAGE_UNAVAILABLE'&&!error.message.includes('private')&&!error.message.includes('signed-token'));
});

test('same-FD archived validation rejects content replacement, symbolic links and hardlinks',async t=>{
  const f=await fixture(t),file=path.join(f.mediaDir,f.saved.relativePath),outside=path.join(f.directory,'outside.png');
  await writeFile(file,png(3,3));let port=f.port();await assert.rejects(port.read(refIn(port.project()[0])),{code:'MESSAGE_IMAGE_UNAVAILABLE'});await writeFile(file,f.bytes);
  await rename(file,outside);await symlink(outside,file);port=f.port();await assert.rejects(port.read(refIn(port.project()[0])),{code:'MESSAGE_IMAGE_UNAVAILABLE'});
  await rm(file);await link(outside,file);port=f.port();await assert.rejects(port.read(refIn(port.project()[0])),{code:'MESSAGE_IMAGE_UNAVAILABLE'});
});

test('platform descriptions are bounded data and do not expose source URLs or host paths',async t=>{
  const f=await fixture(t),alt='平台描述\n https://gchat.qpic.cn/image?token=secret /Users/person/private.png file:///tmp/pixel.png';
  const port=f.port([f.message(1,{blocks:[{type:'image',url:f.saved.url,alt}]})]),projected=port.project()[0];
  for(const value of ['https://','token=secret','/Users/person','file:///'])assert.ok(!projected.text.includes(value));
  assert.ok(projected.text.includes('平台描述'));assert.equal(normalizeGroupImageAlt('图片'),'图片，尚未识别');assert.equal(normalizeGroupImageAlt(null),'图片，尚未识别');assert.equal(normalizeGroupImageAlt('x'.repeat(3000)).length,2000);
  const invalid=f.port([f.message(1,{blocks:[{type:'image',url:'file:///private/secret.png',alt:'图片'}]})]);assert.equal(refIn(invalid.project()[0]),undefined);assert.ok(invalid.project()[0].text.includes('图片无法安全读取'));assert.ok(!JSON.stringify(invalid.project()).includes('file:///'));
});

test('text-only inputs are unchanged and initialization requires a trusted lifecycle guard',async t=>{
  const f=await fixture(t),message=f.message(1,{text:'普通文字 https://example.com/page',blocks:[{type:'text',text:'普通文字'}]}),port=f.port([message]);assert.deepEqual(port.project(),[message]);
  const source={characterId:'aiko',conversationId:'group-one',runId:'run',messages:[f.message()],readStored:f.media.readStored};assert.throws(()=>createGroupMediaReferences(source),TypeError);
  assert.throws(()=>createGroupMediaReferences({...source,assertCurrent:()=>{},messages:[f.message(),f.message()]}),{code:'MESSAGE_IMAGE_REFERENCE_INVALID'});
  assert.throws(()=>createGroupMediaReferences({...source,assertCurrent:()=>false}),{code:'RUN_CANCELLED'});
  assert.throws(()=>createGroupMediaReferences({...source,assertCurrent:async()=>true}),{code:'RUN_CANCELLED'});
});
