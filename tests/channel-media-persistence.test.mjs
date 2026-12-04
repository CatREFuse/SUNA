import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBookService} from '../src/core/book-service.mjs';
const image='/media-local/'+'a'.repeat(64)+'.png',video='/media-local/'+'b'.repeat(64)+'.mp4';
async function setup(t){
 const dataDir=await mkdtemp(path.join(tmpdir(),'channel-media-db-')),calls=[];
 const book=createBookService({dataDir,runtime:{run:async()=>calls.push('agent')}}),conv=book.createConversation({channel:'onebot',participantIds:['aiko'],channelTarget:{platform:'qq',targetId:'fixture'},replyEnabled:false});
 t.after(async()=>{await book.close();await rm(dataDir,{recursive:true,force:true});});
 const incoming=(extra={})=>book.ingestChannelEvent({conversationId:conv.id,messageId:'ext-1',sender:{id:'200',name:'Visitor'},text:'[CQ:image,file=x,url=https://unsafe.invalid/x]',...extra});return {book,conv,dataDir,calls,incoming};
}
test('incoming channel blocks persist safe local image/video data and strip unknown fields',async t=>{
 const {book,calls,incoming}=await setup(t),blocks=[{type:'text',text:'hello'},{type:'image',url:image,alt:'图片',remote:'https://secret.invalid/'},{type:'video',url:video,poster:image,alt:'视频'},{type:'unavailable',text:'图片无法加载',mediaType:'image'}];
 const {message}=await incoming({text:'hello 图片 视频',blocks});assert.deepEqual(message.blocks,[{type:'text',text:'hello'},{type:'image',url:image,alt:'图片'},{type:'video',url:video,poster:image,alt:'视频'},{type:'unavailable',text:'图片无法加载',mediaType:'image'}]);
 assert.deepEqual(book.snapshot().messages[0].blocks,message.blocks);assert.deepEqual(calls,[]);
});
test('unsafe block URLs and types are rejected before persisting or dispatching',async t=>{
 const {book,incoming,calls}=await setup(t);
 for(const blocks of [[{type:'image',url:'https://remote.invalid/x.png'}],[{type:'image',url:'/media-local/../secret.png'}],[{type:'video',url:video,poster:'file:///secret'}],[{type:'script',text:'x'}],[{type:'unavailable',text:'arbitrary'}]])await assert.rejects(incoming({blocks}),{code:'INVALID_CHANNEL_BLOCKS'});
 assert.equal(book.snapshot().messages.length,0);assert.deepEqual(calls,[]);
});
test('legacy conversion deduplicates concurrent requests and patches only text/blocks',async t=>{
 const {book,conv,incoming,calls}=await setup(t),{message}=await incoming();let conversions=0,release;const held=new Promise(r=>release=r),events=[];book.subscribe(event=>events.push(event));
 const convert=async()=>{conversions++;await held;return {text:'图片',blocks:[{type:'image',url:image}]};};
 const input={conversationId:conv.id,messageIds:[message.id]},a=book.materializeChannelMedia(input,convert),b=book.materializeChannelMedia(input,convert);release();const [one,two]=await Promise.all([a,b]);
 assert.equal(conversions,1);assert.deepEqual(one,two);assert.deepEqual(one.messages[0],{...message,text:'图片',blocks:[{type:'image',url:image}]});assert.equal(events.filter(e=>e.type==='message').length,1);
 await book.materializeChannelMedia(input,()=>assert.fail('structured messages must not reconvert'));assert.deepEqual(calls,[]);
});
test('unavailable conversion returns a projection while retaining raw history for retry',async t=>{
 const {book,conv,incoming}=await setup(t),{message}=await incoming(),input={conversationId:conv.id,messageIds:[message.id]};
 const projected=await book.materializeChannelMedia(input,async()=>({text:'图片',blocks:[{type:'unavailable',text:'图片无法加载',mediaType:'image'}]}));
 assert.equal(projected.messages[0].blocks[0].type,'unavailable');assert.deepEqual(book.snapshot().messages[0],message);
 const retry=await book.materializeChannelMedia(input,async()=>({text:'图片',blocks:[{type:'image',url:image}]}));assert.equal(retry.messages[0].blocks[0].type,'image');
});
test('legacy conversion validates all IDs before work and never processes desktop or manual text',async t=>{
 const {book,conv,incoming,calls}=await setup(t),{message}=await incoming(),wrong=book.createConversation({channel:'onebot',channelTarget:{targetId:'other'},kind:'group'});let conversions=0;const convert=async()=>{conversions++;return null;};
 await assert.rejects(book.materializeChannelMedia({conversationId:wrong.id,messageIds:[message.id]},convert),{code:'MESSAGE_NOT_FOUND'});
 await assert.rejects(book.materializeChannelMedia({conversationId:'welcome',messageIds:[]},convert),{code:'INVALID_CHANNEL'});
 await assert.rejects(book.materializeChannelMedia({conversationId:conv.id,messageIds:Array(21).fill(message.id)},convert),{code:'INVALID_MESSAGE_IDS'});
 await assert.rejects(book.materializeChannelMedia({conversationId:conv.id,messageIds:[message.id,'unknown']},convert),{code:'MESSAGE_NOT_FOUND'});assert.equal(conversions,0);assert.deepEqual(calls,[]);
});
test('legacy conversion never overwrites a concurrently changed message',async t=>{
 const {book,conv,incoming,dataDir}=await setup(t),{message}=await incoming();let release;const held=new Promise(r=>release=r),input={conversationId:conv.id,messageIds:[message.id]};
 const pending=book.materializeChannelMedia(input,async()=>{await held;return {text:'图片',blocks:[{type:'image',url:image}]};});
 const db=new DatabaseSync(path.join(dataDir,'book.sqlite')),changed={...message,text:'new text'};db.prepare('UPDATE messages SET payload=? WHERE id=?').run(JSON.stringify(changed),message.id);db.close();release();assert.deepEqual((await pending).messages,[changed]);assert.deepEqual(book.snapshot().messages[0],changed);
});
test('closing service waits for pending conversion without writing after close begins',async t=>{
 const {book,conv,incoming}=await setup(t),{message}=await incoming();let release;const held=new Promise(r=>release=r);
 const pending=book.materializeChannelMedia({conversationId:conv.id,messageIds:[message.id]},async()=>{await held;return {text:'图片',blocks:[{type:'image',url:image}]};});
 const rejected=assert.rejects(pending,{code:'CLOSED'});let closed=false;const closing=book.close().then(()=>closed=true);await new Promise(r=>setImmediate(r));assert.equal(closed,false);release();await rejected;await closing;assert.equal(closed,true);
});

test('text-only legacy blocks are converted whether CQ is in message text or only in blocks',async t=>{
 const {book,conv,incoming}=await setup(t),cq='[CQ:video,file=v,url=https://unsafe.invalid/v]';
 for(const [index,text] of ['caption '+cq,'视频'].entries()){
  const {message}=await incoming({messageId:`legacy-${index}`,text,blocks:[{type:'text',text:'caption'},{type:'text',text:cq}]});
  let seen;const result=await book.materializeChannelMedia({conversationId:conv.id,messageIds:[message.id]},async original=>{seen=original;return {text:'caption 视频',blocks:[{type:'text',text:'caption'},{type:'video',url:video}]};});
  assert.equal(seen.text,index===0?text:'caption\n'+cq);assert.equal(result.messages[0].id,message.id);assert.equal(result.messages[0].blocks[1].type,'video');
  assert.deepEqual(book.snapshot().messages.find(m=>m.id===message.id).blocks,result.messages[0].blocks);
 }
});

test('manual literal CQ remains untouched with either task identity or manual source identity',async t=>{
 const {book,conv,incoming,dataDir}=await setup(t),cq='[CQ:image,file=literal,url=https://unsafe.invalid/x]';
 for(const [index,identity] of [{taskId:'manual-task'},{source:{type:'manual',actorId:'local-owner'}}].entries()){
  const {message}=await incoming({messageId:`manual-${index}`,text:cq,blocks:[{type:'text',text:cq}]});
  const literal={...message,...identity},db=new DatabaseSync(path.join(dataDir,'book.sqlite'));
  db.prepare('UPDATE messages SET payload=? WHERE id=?').run(JSON.stringify(literal),message.id);db.close();
  const result=await book.materializeChannelMedia({conversationId:conv.id,messageIds:[message.id]},()=>assert.fail('literal manual CQ must not be converted'));
  assert.deepEqual(result.messages,[literal]);assert.deepEqual(book.snapshot().messages.find(m=>m.id===message.id),literal);
 }
});

test('unavailable media retries replace only matching failed ordinals and preserve successful archives',async t=>{
 const {book,conv,incoming}=await setup(t),oldImage={type:'image',url:image,alt:'saved'},unavailable={type:'unavailable',text:'视频无法加载',mediaType:'video'};
 const {message}=await incoming({text:'caption 图片 视频无法加载',blocks:[{type:'text',text:'caption'},oldImage,unavailable]});
 const replacementImage='/media-local/'+'c'.repeat(64)+'.png';let converted=0;
 const result=await book.materializeChannelMedia({conversationId:conv.id,messageIds:[message.id]},async original=>{converted++;assert.equal(original.externalId,message.externalId);return {text:'caption 图片 视频',blocks:[{type:'text',text:'untrusted replacement caption'},{type:'image',url:replacementImage},{type:'video',url:video}]};});
 assert.equal(converted,1);assert.deepEqual(result.messages[0].blocks,[{type:'text',text:'caption'},oldImage,{type:'video',url:video}]);assert.equal(result.messages[0].createdAt,message.createdAt);assert.equal(result.messages[0].status,message.status);assert.deepEqual(result.messages[0].sender,message.sender);
 assert.deepEqual(book.snapshot().messages[0].blocks,result.messages[0].blocks);
});

test('failed media remains retryable on source failure or ambiguous count/type alignment',async t=>{
 const {book,conv,incoming}=await setup(t),blocks=[{type:'image',url:image},{type:'unavailable',text:'视频无法加载',mediaType:'video'}],{message}=await incoming({text:'图片 视频无法加载',blocks});
 const input={conversationId:conv.id,messageIds:[message.id]};
 for(const candidate of [{text:message.text,blocks},{text:'视频',blocks:[{type:'video',url:video}]},{text:'视频 图片',blocks:[{type:'video',url:video},{type:'image',url:image}]}])assert.deepEqual((await book.materializeChannelMedia(input,async()=>candidate)).messages,[message]);
 assert.deepEqual(book.snapshot().messages[0],message);
});

test('retry progress persists recovered failed media while remaining failures can retry again',async t=>{
 const {book,conv,incoming}=await setup(t),{message}=await incoming({text:'图片无法加载 视频无法加载',blocks:[{type:'unavailable',text:'图片无法加载',mediaType:'image'},{type:'unavailable',text:'视频无法加载',mediaType:'video'}]}),input={conversationId:conv.id,messageIds:[message.id]};
 const partial=await book.materializeChannelMedia(input,async()=>({text:'图片 视频无法加载',blocks:[{type:'image',url:image},{type:'unavailable',text:'视频无法加载',mediaType:'video'}]}));assert.equal(partial.messages[0].blocks[0].type,'image');assert.equal(book.snapshot().messages[0].blocks[0].type,'image');
 const completed=await book.materializeChannelMedia(input,async()=>({text:'图片 视频',blocks:[{type:'image',url:image},{type:'video',url:video}]}));assert.equal(completed.messages[0].blocks[1].type,'video');
});
