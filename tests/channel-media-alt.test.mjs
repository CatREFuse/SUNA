import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {deflateSync,crc32} from 'node:zlib';
import {createChannelMedia} from '../src/server/channel-media.mjs';

function png(){
  const chunk=(kind,data)=>{const name=Buffer.from(kind),length=Buffer.alloc(4),crc=Buffer.alloc(4);length.writeUInt32BE(data.length);crc.writeUInt32BE(crc32(Buffer.concat([name,data])));return Buffer.concat([length,name,data,crc]);};
  const header=Buffer.from('00000001000000010806000000','hex');
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.from([0,50,60,70,255]))),chunk('IEND',Buffer.alloc(0))]);
}
async function fixture(t,download){
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-channel-alt-')),bytes=png(),calls=[];
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const media=createChannelMedia({dataDir,download:download??(async url=>{calls.push(url);return {data:bytes,mime:'image/png'};})});
  const convert=(data,options)=>media.convert({message:[{type:'image',data:{url:'https://gchat.qpic.cn/image?signature=not-for-context',...data}}]},options);
  return {dataDir,bytes,calls,media,convert};
}

test('incoming platform summary is retained while image URLs and archived bytes remain unchanged',async t=>{
  const f=await fixture(t),result=await f.convert({summary:'[动画表情] 一只猫',alt:'备用标签'}),block=result.blocks[0];
  assert.equal(block.alt,'[动画表情] 一只猫');assert.equal(block.type,'image');assert.match(block.url,/^\/media-local\/[a-f0-9]{64}\.png$/);assert.deepEqual(await readFile(path.join(f.dataDir,'book/attachments',block.relativePath)),f.bytes);assert.equal(result.text,'[图片]');assert.equal(f.calls.length,1);assert.ok(!JSON.stringify(result).includes('signature=not-for-context'));
});

test('meaningful alt is used when summary is absent, empty or only the generic image label',async t=>{
  const f=await fixture(t);
  for(const summary of [undefined,null,'','  ','图片','[图片]','image'])assert.equal((await f.convert({summary,alt:'平台提供的截图标签'})).blocks[0].alt,'平台提供的截图标签');
});

test('unavailable or generic labels remain honestly unrecognized without a vision request',async t=>{
  const f=await fixture(t);
  for(const data of [{},{summary:'图片'},{alt:'photo'},{summary:1234,alt:{}},{summary:'\u0000\t'}])assert.equal((await f.convert(data)).blocks[0].alt,'图片，尚未识别');
  assert.equal(f.calls.length,5,'the only calls are the existing image download fixture');
});

test('description normalization removes controls and source addresses and respects persistence length limits',async t=>{
  const f=await fixture(t),result=await f.convert({summary:'截图\u0000\n https://gchat.qpic.cn/a?rkey=private file:///Users/example/private.png /private/tmp/account.png'}),alt=result.blocks[0].alt;
  assert.ok(alt.includes('截图'));for(const value of ['\u0000','\n','rkey=private','https://','file:///','/private/tmp','/Users/example'])assert.ok(!alt.includes(value));
  assert.equal((await f.convert({summary:'字'.repeat(2200)})).blocks[0].alt.length,2000);
});

test('CQ summary labels and refreshed URLs keep the original platform description without exposing either URL',async t=>{
  const f=await fixture(t),cq=await f.media.convert({raw_message:'[CQ:image,url=https://gchat.qpic.cn/image,summary=平台表情标签]'});
  assert.equal(cq.blocks[0].alt,'平台表情标签');
  const calls=[],media=createChannelMedia({dataDir:f.dataDir,download:async url=>{calls.push(url);if(url.includes('/expired'))throw Error('expired');return {data:f.bytes,mime:'image/png'};}});
  const result=await media.convert({message:[{type:'image',data:{url:'https://gchat.qpic.cn/expired?token=private',summary:'原消息的标签'}}]},{resolveMedia:async()=> 'https://gchat.qpic.cn/refreshed?rkey=private'});
  assert.equal(result.blocks[0].alt,'原消息的标签');assert.equal(calls.length,2);assert.ok(!JSON.stringify(result).includes('private'));assert.ok(!JSON.stringify(result).includes('gchat.qpic.cn'));
});

test('failed download retains the existing honest UI unavailable state rather than fabricating recognized media',async t=>{
  const f=await fixture(t,()=>{throw Error('private media failure');});
  const result=await f.convert({summary:'不应成为识图结果'});
  assert.deepEqual(result,{blocks:[{type:'unavailable',text:'图片无法加载',mediaType:'image'}],text:'图片无法加载'});
});
