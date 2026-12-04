import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createBookService} from '../src/core/book-service.mjs';
import {snapshotUnreadPreviews} from '../src/core/snapshot-unread-preview.mjs';

async function fixture(t){
 const dataDir=await mkdtemp(path.join(tmpdir(),'suna-pet-unread-'));
 const book=createBookService({dataDir});const db=new DatabaseSync(path.join(dataDir,'book.sqlite'));
 t.after(async()=>{db.close();await book.close();await rm(dataDir,{recursive:true,force:true});});
 function add(id,sequence,extra={}){const message={id,conversationId:'welcome',sequence,role:'assistant',sender:{type:'character',id:'aiko',name:'助手'},status:'delivered',text:id,createdAt:new Date().toISOString(),...extra};db.prepare('INSERT INTO messages VALUES(?,?,?,?)').run(id,message.conversationId,sequence,JSON.stringify(message));return message;}
 return {book,db,add};
}
test('snapshot preview stays on actual unread role reply after human, internal and other-role messages',async t=>{
 const {book,add}=await fixture(t);
 add('older reply',1);add('latest unread reply',2);
 add('own newer message',3,{role:'user',sender:{type:'human',id:'local-owner'}});
 add('internal technical event',4,{source:{internal:true}});
 add('other role event',5,{sender:{type:'character',id:'other'}});
 const conversation=book.snapshot({scope:'management'}).conversations.find(c=>c.id==='welcome');
 assert.equal(conversation.display.preview,'other role event');
 assert.equal(conversation.display.unreadPreview.text,'latest unread reply');
 assert.equal(conversation.display.unreadPreview.messageId,'latest unread reply');
 assert.equal(conversation.display.unreadPreview.sequence,2);
 book.markConversationRead('welcome',5);
 assert.equal(book.snapshot({scope:'management'}).conversations.find(c=>c.id==='welcome').display.unreadPreview,undefined);
});
test('image-only unread reply uses existing media preview and ignores failed or deleted newer replies',async t=>{
 const {book,db,add}=await fixture(t);
 add('image',1,{text:'',blocks:[{type:'image',url:'/media-local/fake.png'}]});
 add('failed',2,{status:'failed'});add('deleted',3);
 db.prepare('INSERT INTO local_message_deletions VALUES(?)').run('deleted');
 const preview=book.snapshot({scope:'management'}).conversations.find(c=>c.id==='welcome').display.unreadPreview;
 assert.equal(preview.messageId,'image');assert.equal(preview.text,'图片');
});
test('unread preview batches all main chats in one query and returns no history payloads',async t=>{
 const {book,db,add}=await fixture(t);add('unread',1);
 const role=book.createCharacter({name:'other'});const chat=book.createConversation({participantIds:[role.id]});
 add('second unread',1,{conversationId:chat.id,sender:{type:'character',id:role.id}});
 let queries=0,prepared;
 const traced={prepare(sql){queries++;prepared=sql;return db.prepare(sql);}};
 const result=snapshotUnreadPreviews(traced,['welcome',chat.id],'NOT EXISTS (SELECT 1 FROM local_message_deletions WHERE message_id=messages.id)');
 assert.equal(queries,1);assert.equal(result.size,2);assert.match(prepared,/json_each/);
 assert.equal(result.get(chat.id).text,'second unread');
 assert.deepEqual(Object.keys(result.get(chat.id)),['messageId','sequence','text','createdAt']);
});
test('only unread technical events do not expose a role reply preview',async t=>{
 const {book,add}=await fixture(t);
 add('already read reply',1);book.markConversationRead('welcome',1);
 add('later internal event',2,{source:{internal:true}});
 assert.equal(book.snapshot({scope:'management'}).conversations.find(c=>c.id==='welcome').display.unreadPreview,undefined);
});
