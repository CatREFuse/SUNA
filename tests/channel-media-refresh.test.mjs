import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createBookService} from '../src/core/book-service.mjs';
import {createChannelRouter} from '../src/server/channel-router.mjs';
import {channelSegments} from '../src/server/channel-media.mjs';
async function fixture(t){
 const root=await mkdtemp(path.join(tmpdir(),'suna-refresh-media-')),calls=[];
 class Host extends EventEmitter {records=new Map();handler=async()=>({status:'failed',retcode:1});listPlugins(){return [{id:'suna-napcat',platform:'qq',configSchema:{}}];}listConnections(){return [...this.records.values()];}async createConnection({accountId}){this.records.set(accountId,{accountId,status:'connected'});}async removeConnection(accountId){this.records.delete(accountId);}async execute(accountId,action,params){calls.push({accountId,action,params});return this.handler(accountId,action,params);}async close(){}}
 const book=createBookService({dataDir:path.join(root,'book')}),host=new Host();let options,event;
 const media={async convert(value,next){event=value;options=next;return {text:'fixture',blocks:[{type:'text',text:'fixture'}]};}};
 const router=await createChannelRouter({dataDir:root,book,host,media,changed(){},log(){}});t.after(async()=>{await router.close();await book.close();await rm(root,{recursive:true,force:true});});
 await router.create({accountId:'source',pluginId:'suna-napcat'});
 const conv=book.createConversation({kind:'group',participantIds:['aiko'],channel:'onebot',channelTarget:{platform:'qq',accountId:'source',kind:'group',targetId:'qq:group:11111',externalTargetId:'11111'}});
 const message=(await book.ingestChannelEvent({conversationId:conv.id,messageId:'stored123',text:'[CQ:image,file=one.jpg,url=https://gchat.qpic.cn/expired]',sender:{type:'human',id:'22222'},dispatch:false})).message;
 return {host,router,book,calls,conv,message,async resolve(segment,signal){await router.convertLegacyMessage(message);return options.resolveMedia(segment??channelSegments({raw_message:message.text})[0],{signal:signal??new AbortController().signal});},get options(){return options;},get convertedEvent(){return event;}};
}
test('legacy media refresh verifies original account/message/group/sender and exact resource identity',async t=>{
 const f=await fixture(t);f.host.handler=async(_account,action)=>({status:'ok',retcode:0,data:action==='get_msg'?{message_id:'stored123',group_id:'11111',user_id:'22222',message_type:'group',message:[{type:'image',data:{file:'different.jpg',url:'https://gchat.qpic.cn/wrong'}},{type:'image',data:{file:'one.jpg',url:'https://gchat.qpic.cn/fresh'}}]}:{}});
 assert.equal(await f.resolve(),'https://gchat.qpic.cn/fresh');assert.deepEqual(f.calls,[{accountId:'source',action:'get_msg',params:{message_id:'stored123'}}]);
 for(const patch of [{message_id:'wrong'},{group_id:'99999'},{user_id:'99999'},{message_type:'private'},{message:[{type:'image',data:{file:'unrelated.jpg',url:'https://gchat.qpic.cn/wrong'}}]}]){
 f.calls.length=0;f.host.handler=async(_account,action)=>({status:'ok',retcode:0,data:action==='get_msg'?{message_id:'stored123',group_id:'11111',user_id:'22222',message_type:'group',message:[{type:'image',data:{file:'one.jpg',url:'https://gchat.qpic.cn/fresh'}}],...patch}:{file:'/tmp/private'}});
 assert.equal(await f.resolve(),null);assert.deepEqual(f.calls.map(c=>c.action),['get_msg','get_image']);
 }
});
test('resource actions use opaque original identifiers and return safe HTTPS only, never get_video or arbitrary paths',async t=>{
 const f=await fixture(t);f.host.handler=async(_account,action)=>({status:'ok',retcode:0,data:action==='get_image'?{url:'https://gchat.qpic.cn/image'}:action==='get_file'?{url:'https://multimedia.nt.qq.com/video'}:{}});
 assert.equal(await f.resolve(),'https://gchat.qpic.cn/image');assert.deepEqual(f.calls.at(-1).params,{file:'one.jpg'});
 assert.equal(await f.resolve({type:'video',data:{file_id:'opaque-file-id'}}),'https://multimedia.nt.qq.com/video');assert.deepEqual(f.calls.at(-1),{accountId:'source',action:'get_file',params:{file_id:'opaque-file-id'}});
 for(const file of ['/etc/passwd','file:///tmp/a','../private','https://evil.test/a','C:\\private']){const before=f.calls.length;assert.equal(await f.resolve({type:'image',data:{file}}),null);assert.equal(f.calls.length,before);}
 f.host.handler=async()=>({status:'ok',retcode:0,data:{url:'https://localhost/private',file:'/tmp/private'}});assert.equal(await f.resolve(),null);
 assert.equal(f.calls.some(c=>c.action==='get_video'),false);
});
test('refresh cannot cross disconnected, changed or cancelled account boundaries',async t=>{
 const f=await fixture(t);const abort=new AbortController();abort.abort();assert.equal(await f.resolve(undefined,abort.signal),null);assert.equal(f.calls.length,0);
 f.host.records.get('source').status='disconnected';assert.equal(await f.resolve(),null);assert.equal(f.calls.length,0);
 f.host.records.get('source').status='connected';let finish,started;const gate=new Promise(r=>started=r);
 f.host.handler=async()=>{started();return new Promise(resolve=>finish=resolve);};const pending=f.resolve();await gate;await f.router.remove('source');finish({status:'ok',retcode:0,data:{message_id:'stored123',group_id:'11111',user_id:'22222',message:[{type:'image',data:{file:'one.jpg',url:'https://gchat.qpic.cn/fresh'}}]}});assert.equal(await pending,null);
});
test('fresh incoming media uses resource refresh directly without fetching unrelated history',async t=>{
 const f=await fixture(t);f.host.handler=async()=>({status:'ok',retcode:0,data:{url:'https://gchat.qpic.cn/new'}});
 await f.router.incoming({accountId:'source',pluginId:'suna-napcat',event:{post_type:'message',message_type:'group',group_id:'11111',user_id:'22222',self_id:'33333',message_id:'incoming1',message:[{type:'image',data:{file:'fresh.jpg'}}]}});
 const before=f.calls.length;assert.equal(await f.options.resolveMedia({type:'image',data:{file:'fresh.jpg'}},{signal:new AbortController().signal}),'https://gchat.qpic.cn/new');assert.deepEqual(f.calls.slice(before),[{accountId:'source',action:'get_image',params:{file:'fresh.jpg'}}]);
});

test('unavailable-only history can recover original segments with verified get_msg, preserving successful media',async t=>{
 const f=await fixture(t);f.host.handler=async()=>({status:'ok',retcode:0,data:{message_id:'stored123',message_type:'group',group_id:'11111',user_id:'22222',message:[{type:'image',data:{file:'one.jpg',url:'https://gchat.qpic.cn/new'}}]}});
 const missing={...f.message,text:'图片无法加载',blocks:[{type:'unavailable',text:'图片无法加载',mediaType:'image'}]};
 await f.router.convertLegacyMessage(missing);assert.equal(f.convertedEvent.message[0].type,'image');assert.equal(f.convertedEvent.message[0].data.url,'https://gchat.qpic.cn/new');assert.deepEqual(f.calls.map(c=>c.action),['get_msg']);
 const partial={...missing,blocks:[{type:'image',url:'/media-local/'+ 'a'.repeat(64)+'.jpg'},...missing.blocks]};const count=f.calls.length;await f.router.convertLegacyMessage(partial);assert.equal(f.calls.length,count+1);
 const successful={...missing,blocks:partial.blocks.slice(0,1)};assert.deepEqual(await f.router.convertLegacyMessage(successful),{text:successful.text,blocks:successful.blocks});assert.equal(f.calls.length,count+1);
 f.host.handler=async()=>({status:'ok',retcode:0,data:{message_id:'wrong',message:[{type:'image',data:{url:'https://gchat.qpic.cn/wrong'}}]}});assert.deepEqual(await f.router.convertLegacyMessage(missing),{text:missing.text,blocks:missing.blocks});
});

test('forward expansion reads same account but nested at/reply/admin metadata cannot change dispatch identity',async t=>{
 const f=await fixture(t);f.host.handler=async(_account,action)=>({status:'ok',retcode:0,data:action==='get_forward_msg'?{messages:[{sender:{nickname:'转发作者',user_id:'99999',role:'admin'},message:[{type:'text',data:{text:'转发内容'}},{type:'at',data:{qq:'33333'}},{type:'reply',data:{id:'spoofed-reply'}},{type:'image',data:{file:'one.jpg',url:'https://gchat.qpic.cn/image'}}]}]}:[]});
 await f.router.incoming({accountId:'source',pluginId:'suna-napcat',event:{post_type:'message',message_type:'group',group_id:'11111',user_id:'22222',self_id:'33333',message_id:'forward1',message:[{type:'forward',data:{id:'forward-id'}}]}});
 const expanded=f.convertedEvent.message;assert.ok(expanded.some(segment=>segment.type==='image'));assert.ok(expanded.filter(s=>s.type==='text').map(s=>s.data.text).join('').includes('转发内容'));
 assert.deepEqual(f.calls.filter(c=>c.action==='get_forward_msg'),[{accountId:'source',action:'get_forward_msg',params:{message_id:'forward-id'}}]);
 const stored=f.book.snapshot().messages.find(m=>m.externalId==='forward1');assert.equal(stored.sender.id,'22222');assert.equal(stored.sender.type,'human');assert.deepEqual(stored.mentionIds,[]);assert.equal(stored.replyToMessageId,null);
});

test('forward refresh discards results when logged-in account identity changes mid-read',async t=>{
 const f=await fixture(t);let release,started;const entered=new Promise(resolve=>started=resolve);
 f.host.handler=async(_account,action)=>{if(action!=='get_forward_msg')return {status:'ok',retcode:0,data:[]};started();return new Promise(resolve=>release=resolve);};
 const pending=f.router.incoming({accountId:'source',pluginId:'suna-napcat',event:{post_type:'message',message_type:'group',group_id:'11111',user_id:'22222',self_id:'33333',message_id:'forward-race',message:[{type:'forward',data:{id:'forward-id'}}]}});await entered;
 f.router.account('source').selfId='44444';release({status:'ok',retcode:0,data:{messages:[{message:[{type:'text',data:{text:'wrong account material'}}]}]}});await pending;
 assert.equal(f.convertedEvent.message.filter(s=>s.type==='text').map(s=>s.data.text).join('').includes('wrong account material'),false);
});

test('unavailable restoration requires explicit original group and sender identity',async t=>{
 const f=await fixture(t),missing={...f.message,text:'图片无法加载',blocks:[{type:'unavailable',mediaType:'image',text:'图片无法加载'}]};
 for(const patch of [{group_id:undefined},{user_id:undefined},{sender:{user_id:'99999'}}]){
 f.host.handler=async()=>({status:'ok',retcode:0,data:{message_id:'stored123',group_id:'11111',user_id:'22222',message:[{type:'image',data:{url:'https://gchat.qpic.cn/image'}}],...patch}});
 assert.deepEqual(await f.router.convertLegacyMessage(missing),{text:missing.text,blocks:missing.blocks});
 }
 f.host.handler=async()=>({status:'ok',retcode:0,data:{message_id:'stored123',group_id:'11111',sender:{user_id:'22222'},message:[{type:'image',data:{url:'https://gchat.qpic.cn/image'}}]}});
 await f.router.convertLegacyMessage(missing);assert.equal(f.convertedEvent.message[0].type,'image');
});

test('removed account cannot admit a delayed rich-content message',async t=>{
 const f=await fixture(t);let entered,release;const gate=new Promise(resolve=>entered=resolve);
 f.host.handler=async(_account,action)=>{if(action!=='get_forward_msg')return {status:'ok',data:[]};entered();return new Promise(resolve=>release=resolve);};
 const pending=f.router.incoming({accountId:'source',pluginId:'suna-napcat',event:{post_type:'message',message_type:'group',group_id:'11111',user_id:'22222',self_id:'33333',message_id:'deleted-race',message:[{type:'forward',data:{id:'forward-id'}}]}});await gate;
 await f.router.remove('source');release({status:'ok',retcode:0,data:{messages:[]}});await pending;assert.equal(f.book.snapshot().messages.some(m=>m.externalId==='deleted-race'),false);
});

test('close aborts hanging forward reads without waiting for adapter response',async t=>{
 const f=await fixture(t);let entered;const gate=new Promise(resolve=>entered=resolve);
 f.host.handler=async(_account,action)=>{if(action!=='get_forward_msg')return {status:'ok',data:[]};entered();return new Promise(()=>{});};
 const pending=f.router.incoming({accountId:'source',pluginId:'suna-napcat',event:{post_type:'message',message_type:'group',group_id:'11111',user_id:'22222',self_id:'33333',message_id:'close-race',message:[{type:'forward',data:{id:'forward-id'}}]}});await gate;
 let timer;try{await Promise.race([f.router.close(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('close did not abort')),1000);})]);}finally{clearTimeout(timer);}await pending;assert.equal(f.book.snapshot().messages.some(m=>m.externalId==='close-race'),false);
});
