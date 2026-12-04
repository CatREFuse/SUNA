import test from 'node:test';
import assert from 'node:assert/strict';
import {reactive} from 'vue';
import {createConversationOutbox,createLocalMessage,reconcileOutbox,messagesWithOutbox} from '../src/ui/conversation-outbox.mjs';

const conversation={id:'channel/a',channel:'desktop'};
const sender={id:'local-owner',name:'你',type:'human'};
const payload=(requestId='request-1',patch={})=>({requestId,text:'相同文字',attachmentIds:[],...patch});
const message=(id='server-1',patch={})=>({id,conversationId:conversation.id,requestId:'request-1',text:'相同文字',createdAt:'2026-11-05T12:00:01Z',sender,role:'user',status:'delivered',...patch});
const receipt=(messages,patch={})=>({conversationId:conversation.id,requestId:'request-1',acceptance:'persisted',messageIds:messages.map(item=>item.id),messages,...patch});
const make=()=>createConversationOutbox({entries:reactive([]),now:()=>Date.parse('2026-11-05T12:00:00Z')});

test('enqueue freezes a data-only recovery bundle and keeps local media outside persisted blocks',()=>{
 const box=make(),input=payload('request-1',{attachmentIds:['ready-image'],replyToMessageId:'quoted'}),preview=[{id:'ready-image',name:'local.png',url:'blob:fixture-local'}];
 const entry=box.enqueue(input,conversation,sender,{localAttachments:preview});
 input.attachmentIds.push('later');preview[0].name='changed';
 assert.deepEqual(Array.from(entry.payload.attachmentIds),['ready-image']);assert.equal(Object.isFrozen(entry.payload),true);assert.equal(Object.isFrozen(entry.payload.attachmentIds),true);
 assert.equal(entry.localMessage.localAttachments[0].name,'local.png');assert.deepEqual(Array.from(entry.localMessage.blocks,item=>item.type),['text']);assert.equal(entry.localMessage.replyToMessageId,'quoted');assert.equal(entry.localMessage.status,'sending');assert.equal(entry.localMessage.localPending,true);assert.equal(entry.localMessage.localStatus,'sending');
 assert.equal(JSON.stringify(entry.localMessage.blocks).includes('blob:'),false);
 assert.throws(()=>box.enqueue(payload('file',{file:new Blob(['fixture'])}),conversation,sender),/File\/Blob/);
});

test('same conversation/request is idempotent but a changed frozen bundle is a conflict',()=>{
 const box=make(),entry=box.enqueue(payload(),conversation,sender);
 assert.equal(box.enqueue({attachmentIds:[],text:'相同文字',requestId:'request-1'},conversation,{name:'你',type:'human',id:'local-owner'}),entry);
 assert.equal(box.entries.length,1);
 for(const patch of [{text:'different'},{attachmentIds:['different']},{replyToMessageId:'different'}])assert.throws(()=>box.enqueue(payload('request-1',patch),conversation,sender),{code:'OUTBOX_REQUEST_CONFLICT'});
 assert.throws(()=>box.enqueue(payload(),conversation,{...sender,id:'another'}),{code:'OUTBOX_REQUEST_CONFLICT'});
});

test('identical text in separate requests remains separate; only exact request metadata can take over',()=>{
 const box=make();const first=box.enqueue(payload(),conversation,sender),second=box.enqueue(payload('request-2'),conversation,sender);
 const unrelated=message('unrelated',{requestId:undefined});box.reconcile([unrelated]);
 assert.equal(box.messages(conversation.id,[unrelated]).length,3);
 const confirmed=message();box.reconcile([unrelated,confirmed]);const view=box.messages(conversation.id,[unrelated,confirmed]);
 assert.equal(view.length,3);assert.equal(view.find(item=>item.id==='server-1').renderKey,first.renderKey);assert.equal(view.some(item=>item.id===first.localMessage.id),false);assert.equal(view.find(item=>item.id===second.localMessage.id).localPending,true);
 assert.equal(first.status,'confirmed');assert.equal(second.status,'sending');
});

test('SSE before the HTTP receipt replaces a single local bubble once without mutating server DTOs',()=>{
 const box=make(),entry=box.enqueue(payload(),conversation,sender),server=message(),original=structuredClone(server);
 box.reconcile([server]);assert.equal(box.messages(conversation.id,[server]).length,1);
 box.reconcile([server],receipt([server]));const view=box.messages(conversation.id,[server]);assert.equal(view.length,1);assert.equal(view[0].renderKey,entry.renderKey);assert.equal(view[0].localPending,false);assert.equal(view[0].status,'delivered');assert.deepEqual(server,original);
 box.mark(conversation.id,'request-1','unknown','late network error');assert.equal(entry.status,'confirmed');assert.equal(box.messages(conversation.id,[server])[0].status,'delivered');
});

test('HTTP receipt before SSE can show authoritative messages and keeps the first key across multiple parts',()=>{
 const box=make(),entry=box.enqueue(payload(),conversation,sender),parts=[message('part-1',{sequence:10}),message('part-2',{sequence:11,createdAt:'2026-11-05T12:00:02Z',status:'failed'})];
 box.reconcile([],receipt(parts));let view=box.messages(conversation.id,[]);
 assert.deepEqual(view.map(item=>item.id),['part-1','part-2']);assert.equal(view[0].renderKey,entry.renderKey);assert.equal(view[1].renderKey,'part-2');assert.equal(view[1].status,'failed');assert.equal(view.some(item=>item.localPending),false);
 box.reconcile(parts,receipt(parts));view=box.messages(conversation.id,parts);assert.equal(view.length,2);assert.equal(view[0].renderKey,entry.renderKey);assert.equal(entry.receiptMessages.length,0);
 box.reconcile([]);assert.deepEqual(box.messages(conversation.id,[]),[],'snapshot eviction must not resurrect an old local or receipt bubble');
});

test('a persisted receipt without its DTO retains a pending presentation until a mapped message arrives',()=>{
 const box=make(),entry=box.enqueue(payload(),conversation,sender);
 box.reconcile([],{...receipt([]),messageIds:['server-legacy']});assert.equal(entry.persisted,true);assert.equal(entry.confirmed,false);assert.equal(box.messages(conversation.id,[])[0].localStatus,'accepted');
 const server=message('server-legacy',{requestId:undefined});box.reconcile([server]);const view=box.messages(conversation.id,[server]);assert.equal(view.length,1);assert.equal(view[0].renderKey,entry.renderKey);assert.equal(view[0].localPending,false);
});

test('foreign conversations, inconsistent receipts and unverified metadata never consume an entry',()=>{
 const box=make(),entry=box.enqueue(payload(),conversation,sender);
 const foreign=message('foreign',{conversationId:'other'}),localCopy={...message('optimistic-copy'),localPending:true};
 box.reconcile([foreign,localCopy,message('wrong-request',{requestId:'another'}),message('client-field-only',{requestId:undefined,clientRequestId:'request-1'})],[receipt([foreign]),receipt([message('wrong')],{acceptance:undefined}),receipt([message('wrong',{requestId:'other'})]),receipt([message('not-listed')],{messageIds:['different']})]);
 assert.equal(entry.confirmed,false);assert.equal(entry.persisted,false);assert.deepEqual(Array.from(entry.messageIds),[]);assert.equal(box.messages(conversation.id,[])[0].localPending,true);
});

test('unknown/failed are observable local states; no local operation can assert delivered',()=>{
 const box=make(),entry=box.enqueue(payload(),conversation,sender,{status:'preparing'});
 assert.equal(box.messages(conversation.id,[])[0].localStatus,'preparing');
 box.mark(conversation.id,'request-1','unknown',new Error('结果未知'));let view=box.messages(conversation.id,[]);assert.equal(view[0].localStatus,'unknown');assert.equal(view[0].error,'结果未知');assert.equal(view[0].status,'sending');
 box.mark(conversation.id,'request-1','failed','拒绝');view=box.messages(conversation.id,[]);assert.equal(view[0].status,'failed');assert.equal(view[0].localStatus,'failed');assert.equal(entry.payload.text,'相同文字');
 assert.throws(()=>box.mark(conversation.id,'request-1','delivered'),/Invalid local/);
 box.mark(conversation.id,'request-1','sending');assert.equal(entry.error,null);
});

test('same request IDs in different conversations stay isolated and supplements retain chronological position',()=>{
 const box=make();box.enqueue(payload(),conversation,sender);box.enqueue(payload(),{id:'other'},sender);
 const newer=message('newer',{requestId:'some-other',createdAt:'2026-11-05T12:01:00Z'});
 assert.deepEqual(box.messages(conversation.id,[newer]).map(item=>item.id),[box.entries[0].localMessage.id,'newer']);
 box.reconcile([message()]);assert.equal(box.entries[0].confirmed,true);assert.equal(box.entries[1].confirmed,false);assert.equal(box.messages('other',[message()]).length,1);
 assert.equal(box.remove(conversation.id,'request-1'),true);assert.equal(box.remove(conversation.id,'request-1'),false);assert.equal(box.entries.length,1);
});

test('explicit compatibility match cannot bypass mandatory conversation identity',()=>{
 const entries=[],box=createConversationOutbox({entries,now:()=>0,match:(entry,server)=>server.approvedRequest===entry.requestId});const entry=box.enqueue(payload(),conversation,sender);
 box.reconcile([message('foreign',{conversationId:'other',requestId:undefined,approvedRequest:'request-1'})]);assert.equal(entry.confirmed,false);
 const server=message('approved',{requestId:undefined,approvedRequest:'request-1'});reconcileOutbox(entries,[server],[],{match:(item,value)=>value.approvedRequest===item.requestId});assert.equal(entry.confirmed,true);assert.equal(messagesWithOutbox([server],entries,conversation.id,{match:(item,value)=>value.approvedRequest===item.requestId})[0].renderKey,entry.renderKey);
});

test('local message identity is collision-safe and rejects malformed destination/sender/text data',()=>{
 const a=createLocalMessage(payload('a:b'),{id:'c'},sender,{now:()=>0}),b=createLocalMessage(payload('b'),{id:'c:a'},sender,{now:()=>0});assert.notEqual(a.renderKey,b.renderKey);
 assert.equal(a.createdAt,'1970-01-01T00:00:00.000Z');
 assert.throws(()=>createLocalMessage(payload(),{id:' '},sender),{code:'OUTBOX_INVALID_TARGET'});
 assert.throws(()=>createLocalMessage(payload('request-1',{conversationId:'different'}),conversation,sender),{code:'OUTBOX_INVALID_TARGET'});
 assert.throws(()=>createLocalMessage(payload(),conversation,{...sender,type:'system'}),{code:'OUTBOX_INVALID_SENDER'});
 assert.throws(()=>createLocalMessage(payload('request-1',{text:42}),conversation,sender),{code:'OUTBOX_INVALID_TEXT'});
});
