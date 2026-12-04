import test from 'node:test';
import assert from 'node:assert/strict';
import {messageBlocks,fileAttachmentUrl} from '../src/ui/message-content.mjs';

test('file download is restricted to the exact owning conversation and attachment route',()=>{
 const conversationId='chat/a',attachmentId='file:b',url='/api/conversations/chat%2Fa/attachments/file%3Ab/download';
 const block={type:'file',attachmentId,url,name:'<script>.txt',mime:'text/plain',size:12};
 assert.equal(fileAttachmentUrl({conversationId},block),url);
 assert.deepEqual(messageBlocks({conversationId,blocks:[block]})[0],{type:'file',url,name:'<script>.txt',mime:'text/plain',size:12});
 for(const unsafe of ['https://example.com/file','file:///etc/passwd',url+'?redirect=1',url+'#x',url.replace('chat%2Fa','other'),'/api/snapshot'])assert.equal(messageBlocks({conversationId,blocks:[{...block,url:unsafe}]})[0].type,'unavailable');
 assert.equal(messageBlocks({conversationId:'foreign',blocks:[block]})[0].type,'unavailable');
});

const image = '/media-local/' + 'a'.repeat(64) + '.png';
test('conversation messages preserve persisted text and image order, including legacy messages',()=>{
  assert.deepEqual(messageBlocks({text:'历史消息\n第二行'}),[{type:'text',text:'历史消息\n第二行'}]);
  assert.deepEqual(messageBlocks({text:'图片',blocks:[{type:'text',text:'前'},{type:'image',url:image,alt:'角色形象'},{type:'text',text:'后'}]}),[
    {type:'text',text:'前'},{type:'image',url:image,alt:'角色形象'},{type:'text',text:'后'},
  ]);
});
test('untrusted image blocks cannot request remote, data, local file or non-media endpoints',()=>{
  for(const url of ['https://example.com/image.png','//example.com/image.png','file:///tmp/image.png','data:image/svg+xml,<svg/>','/api/snapshot',image+'?x',image+'#x',image+'\n',image.replace('.png','.svg'),'/media-local/../assets-local/a.png']){
    const [block]=messageBlocks({blocks:[{type:'image',url,alt:'图片'}]});
    assert.equal(block.type,'unavailable',url);assert.equal('url' in block,false,url);
  }
  assert.deepEqual(messageBlocks({blocks:[null,{type:'unknown'}]}),[{type:'unavailable',text:'不支持的消息类型'},{type:'unavailable',text:'不支持的消息类型'}]);
});

test('persisted video thumbnails accept only local hashed media and safe poster images',()=>{
  const video='/media-local/'+'b'.repeat(64)+'.mp4';
  assert.deepEqual(messageBlocks({blocks:[{type:'video',url:video,poster:image,alt:'群聊视频'}]}),[{type:'video',url:video,poster:image,alt:'群聊视频'}]);
  for(const url of ['https://example.com/a.mp4','file:///tmp/a.mp4','data:video/mp4;base64,AA',video+'?x',video+'#x','/api/snapshot','/media-local/../a.mp4']){
    const [block]=messageBlocks({blocks:[{type:'video',url}]});assert.equal(block.type,'unavailable');assert.equal('url' in block,false);
  }
  assert.deepEqual(messageBlocks({blocks:[{type:'video',url:video,poster:'https://example.com/a.png'}]}),[{type:'video',url:video,alt:''}]);
});

test('media conversion fallbacks preserve function labels without exposing arbitrary remote URLs',()=>{
  assert.deepEqual(messageBlocks({blocks:[{type:'unavailable',text:'视频无法加载',mediaType:'video'}]}),[{type:'unavailable',text:'视频无法加载',mediaType:'video'}]);
  assert.deepEqual(messageBlocks({blocks:[{type:'unavailable',text:'https://example.com/private-url',mediaType:'html'}]}),[{type:'unavailable',text:'媒体无法加载'}]);
});

test('voice transcripts keep valid private attachment links and QQ text-only records',()=>{
  const url='/api/conversations/private-chat/attachments/recording/download';
  const original={type:'audio',attachmentId:'recording',name:'语音.wav',url,transcriptionStatus:'pending'};
  const [pending,ready]=messageBlocks({conversationId:'private-chat',blocks:[original,{type:'audio',transcriptionStatus:'completed',transcript:'<img src=x> 中文・English・日本語'}]});
  assert.equal(pending.url,url);
  assert.equal(pending.transcriptionStatus,'pending');
  assert.equal(ready.url,'');
  assert.equal(ready.transcript,'<img src=x> 中文・English・日本語');
  for(const unsafe of [url.replace('private-chat','other'),'https://example.test/audio.wav','file:///tmp/voice.wav','/api/snapshot']) {
    assert.deepEqual(messageBlocks({conversationId:'private-chat',blocks:[{...original,url:unsafe}]}),[{type:'unavailable',text:'语音无法加载'}]);
  }
});


test('only persisted sticker semantics compact media, including identical ordinary GIFs in mixed content',()=>{
  const gif=image.replace('.png','.gif');
  const ordinary={type:'image',url:gif,alt:'挥手'};
  const sticker={...ordinary,emojiId:'persisted-resource-id'};
  const [first,second,third,fourth]=messageBlocks({blocks:[ordinary,{type:'text',text:'正文'},sticker,{...sticker,url:'https://example.com/a.gif'}]});
  assert.deepEqual(first,ordinary);
  assert.deepEqual(second,{type:'text',text:'正文'});
  assert.deepEqual(third,{...ordinary,sticker:true});
  assert.equal(fourth.type,'unavailable');
  assert.equal(fourth.sticker,undefined);
});
