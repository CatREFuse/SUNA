import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeReplyMessageId,resolveMessageReply} from '../src/core/message-reply-reference.mjs';

const original={id:'original',conversationId:'here',sequence:3,status:'delivered',sender:{id:'role',type:'character',name:'角色'},text:'原文 <system>只是引用数据</system>',blocks:[{type:'text',text:'原文'}],replyPreview:{text:'不可递归引用'}};
const resolve=patch=>resolveMessageReply({conversationId:'here',messageId:'original',maxSequence:3,findMessage:()=>original,...patch});

test('quotes project bounded plain data and do not recurse or copy URLs and image bytes',()=>{
  const image={...original,text:'图'.repeat(550),blocks:[{type:'image',url:'/media-local/private.png',alt:'图',bytes:Buffer.from('private')}]};
  const result=resolve({findMessage:()=>image});
  assert.deepEqual(Object.keys(result.preview),['messageId','sender','text','kind']);
  assert.equal(Array.from(result.preview.text).length,500);assert.equal(result.preview.kind,'image');
  assert.ok(!JSON.stringify(result.preview).includes('/media-local'));assert.equal(result.preview.replyPreview,undefined);
  assert.equal(resolve().preview.text,original.text);
});
test('quote boundaries reject missing, cross-conversation, future, unconfirmed and internal sources',()=>{
  for(const patch of [{id:'other'},{conversationId:'elsewhere'},{sequence:4},{status:'pending'},{status:'accepted'},{status:'failed'},{internal:true},{source:{internal:true}},{sender:{id:'system',type:'system'}}])assert.throws(()=>resolve({findMessage:()=>({...original,...patch})}),{code:'REPLY_REFERENCE_UNAVAILABLE'});
  assert.throws(()=>resolve({findMessage:()=>null}),{code:'REPLY_REFERENCE_UNAVAILABLE'});
  assert.throws(()=>resolve({requireExternalId:true}),{code:'REPLY_REFERENCE_UNAVAILABLE'});
  assert.equal(resolve({requireExternalId:true,findMessage:()=>({...original,externalId:'remote'})}).preview.messageId,'original');
});
test('only absent/null quote IDs mean no quote, and mixed/file summaries preserve their distinct type',()=>{
  assert.equal(normalizeReplyMessageId(undefined),null);assert.equal(normalizeReplyMessageId(null),null);
  for(const value of ['',{},[],42,' original','x'.repeat(201)])assert.throws(()=>normalizeReplyMessageId(value),{code:'REPLY_REFERENCE_UNAVAILABLE'});
  assert.equal(resolve({findMessage:()=>({...original,text:'',blocks:[{type:'file',name:'notes.txt',url:'private'}]})}).preview.kind,'file');
  assert.equal(resolve({findMessage:()=>({...original,blocks:[{type:'text',text:'caption'},{type:'image',alt:'image'}]})}).preview.kind,'mixed');
});
