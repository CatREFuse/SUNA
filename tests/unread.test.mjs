import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
test('unread excludes own sends, preserves read boundary and survives restart',async()=>{
 const dataDir=await mkdtemp(path.join(tmpdir(),'suna-unread-'));let book=createBookService({dataDir,runtime:{run:async({tools})=>{await tools.send_message({text:'回复'});}}});
 try{
 const current=()=>book.snapshot().conversations.find(c=>c.id==='welcome');
 await book.sendMessage({conversationId:'welcome',text:'一'});assert.equal(current().unreadCount,1);const boundary=current().lastSequence;
 await book.sendMessage({conversationId:'welcome',text:'二'});book.markConversationRead('welcome',boundary);assert.equal(current().unreadCount,1);
 book.markConversationRead('welcome',0);assert.equal(current().unreadCount,1);
 await book.close();book=createBookService({dataDir});assert.equal(current().unreadCount,1);
 book.markConversationRead('welcome',current().lastSequence);assert.equal(current().unreadCount,0);
 assert.throws(()=>book.markConversationRead('welcome',-1),{code:'INVALID_SEQUENCE'});
 const channel=book.createConversation({channel:'onebot',kind:'group',channelTarget:{targetId:'test'}});
 await book.ingestChannelEvent({conversationId:channel.id,messageId:'external',text:'外部消息',sender:{id:'human',name:'朋友'}});
 assert.equal(book.snapshot().conversations.find(c=>c.id===channel.id).unreadCount,1);
 await book.ingestChannelEvent({conversationId:channel.id,messageId:'external',text:'外部消息',sender:{id:'human',name:'朋友'}});
 assert.equal(book.snapshot().conversations.find(c=>c.id===channel.id).unreadCount,1);
 }finally{await book.close();await rm(dataDir,{recursive:true,force:true});}
});
