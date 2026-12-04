import test from 'node:test';
import assert from 'node:assert/strict';
import {createChannelAvatars} from '../src/server/channel-avatars.mjs';
const png=Buffer.from([137,80,78,71,13,10,26,10,0]);
test('avatar requests use fixed QQ hosts and numeric scoped IDs, cache bytes and reject active content',async()=>{
 const calls=[],service=createChannelAvatars({fetch:async(url,options)=>{calls.push({url,options});return new Response(png,{headers:{'content-type':'image/png'}})}});
 await assert.rejects(service.get('https://evil.invalid'),/UNAVAILABLE/);assert.equal(calls.length,0);
 const a=await service.get('123456789');assert.equal(a.mime,'image/png');assert.ok(a.dataUrl.startsWith('data:image/png;base64,'));await service.get('123456789');assert.equal(calls.length,1);assert.equal(calls[0].options.redirect,'error');assert.match(calls[0].url,/^https:\/\/q\.qlogo\.cn\//);
 await service.get('123456789','group');assert.match(calls[1].url,/^https:\/\/p\.qlogo\.cn\/gh\/123456789\/123456789\/100$/);
 const bad=createChannelAvatars({fetch:async()=>new Response('<svg onload="alert(1)">',{headers:{'content-type':'image/svg+xml'}})});await assert.rejects(bad.get('123456789'),/FORMAT/);
 const large=createChannelAvatars({fetch:async()=>new Response(Buffer.alloc(512*1024+1))});await assert.rejects(large.get('123456789'),/TOO_LARGE/);
});

test('message avatar projection scopes numeric QQ identities to existing group messages, no arbitrary lookup',async()=>{
 const {channelMessageAvatarId,channelMessageAvatarUrl}=await import('../src/server/channel-avatars.mjs');
 const group={id:'group',kind:'group',channel:'onebot',channelTarget:{platform:'qq',accountId:'bound'},participantIds:['role']};
 const state={conversations:[group,{...group,id:'private',kind:'direct'},{...group,id:'other',channelTarget:{platform:'wechat'}}],characters:[{id:'role',accounts:[{channel:'onebot',platform:'qq',accountId:'bound',userId:'111111'},{channel:'onebot',platform:'qq',accountId:'other',userId:'222222'}]}],messages:[{id:'human',conversationId:'group',sender:{type:'human',id:'333333'}},{id:'role-message',conversationId:'group',sender:{type:'character',id:'role'}},{id:'owner',conversationId:'group',sender:{type:'human',id:'local-owner'}},{id:'private-message',conversationId:'private',sender:{type:'human',id:'333333'}},{id:'other-message',conversationId:'other',sender:{type:'human',id:'333333'}}]};
 assert.equal(channelMessageAvatarId(state,'group','human'),'333333');assert.equal(channelMessageAvatarId(state,'group','role-message'),'111111');
 for(const [conversationId,messageId] of [['group','owner'],['group','missing'],['missing','human'],['private','human'],['private','private-message'],['other','other-message']])assert.equal(channelMessageAvatarId(state,conversationId,messageId),null);
 state.conversations[0].channelTarget.accountId='unknown';assert.equal(channelMessageAvatarId(state,'group','role-message'),null,'multiple accounts without target match cannot guess');
 state.characters[0].accounts.pop();assert.equal(channelMessageAvatarId(state,'group','role-message'),'111111','unique known role account is unambiguous');
 assert.equal(channelMessageAvatarUrl('group/name','message name'),'/api/conversations/group%2Fname/messages/message%20name/avatar');
});

test('HTTP sender avatar proxies only a stored QQ group message and snapshot decorates without persisting',async t=>{
 const {createBookServer}=await import('../src/server.mjs');const {EventEmitter}=await import('node:events');const {mkdtemp,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const path=await import('node:path');
 const root=await mkdtemp(path.join(tmpdir(),'suna-sender-avatar-')),calls=[];
 class Host extends EventEmitter {async init(){} listPlugins(){return [];} listConnections(){return [];} async close(){}}
 const app=await createBookServer({projectRoot:root,dataDir:path.join(root,'data'),port:0,channelHost:new Host(),channelAvatars:createChannelAvatars({fetch:async(url)=>{calls.push(url);return new Response(png,{headers:{'content-type':'image/png'}});}}),runtime:{async health(){return {status:'stopped'};},async stop(){}}});
 t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true});});
 const group=app.book.createConversation({title:'fixture',kind:'group',participantIds:['aiko'],channel:'onebot',channelTarget:{accountId:'bound',platform:'qq',kind:'group',targetId:'qq:group:123456',externalTargetId:'123456'}});
 const another=app.book.createConversation({title:'other',kind:'group',participantIds:['aiko'],channel:'onebot',channelTarget:{accountId:'bound',platform:'qq',kind:'group',targetId:'qq:group:234567',externalTargetId:'234567'}});
 const {message}=await app.book.ingestChannelEvent({conversationId:group.id,messageId:'fixture-message',text:'fixture',sender:{id:'345678',name:'参与者'},dispatch:false});
 assert.equal(app.book.snapshot().messages.find(item=>item.id===message.id).sender.avatarUrl,undefined);
 const snapshot=await (await fetch(app.url+'/api/snapshot')).json(),decorated=snapshot.messages.find(item=>item.id===message.id);
 assert.equal(decorated.sender.avatarUrl,`/api/conversations/${group.id}/messages/${message.id}/avatar`);assert.equal(calls.length,0,'snapshot must not fetch avatars');
 let response=await fetch(app.url+decorated.sender.avatarUrl);assert.equal(response.status,200);assert.equal(response.headers.get('content-type'),'image/png');assert.deepEqual(Buffer.from(await response.arrayBuffer()),png);assert.equal(calls.length,1);assert.match(calls[0],/^https:\/\/q\.qlogo\.cn\/headimg_dl\?dst_uin=345678&/);
 response=await fetch(app.url+decorated.sender.avatarUrl);assert.equal(response.status,200);assert.equal(calls.length,1,'shared cache handles repeats');
 for(const url of [`/api/conversations/${another.id}/messages/${message.id}/avatar`,`/api/conversations/${group.id}/messages/99999999/avatar`,`/api/conversations/unknown/messages/${message.id}/avatar`]){response=await fetch(app.url+url);assert.equal(response.status,404);}
 response=await fetch(app.url+decorated.sender.avatarUrl,{headers:{'sec-fetch-site':'cross-site'}});assert.equal(response.status,403);assert.equal(calls.length,1,'denied routes do not fetch');
 assert.equal(app.book.snapshot().messages.find(item=>item.id===message.id).sender.avatarUrl,undefined,'avatar URLs remain a read-only projection');
 const oldSnapshot=app.book.snapshot,expectedSettings=oldSnapshot().settings;
 app.book.snapshot=()=>assert.fail('single-record routes must not build a full snapshot');
 for(let i=0;i<150;i++)await app.book.ingestChannelEvent({conversationId:group.id,messageId:'later-'+i,text:'fixture',sender:{id:'345678',name:'参与者'},dispatch:false});
 response=await fetch(app.url+decorated.sender.avatarUrl);
 assert.equal(response.status,200,'an existing sender still resolves outside the default 100 messages');
 assert.deepEqual(Buffer.from(await response.arrayBuffer()),png);
 response=await fetch(app.url+`/api/conversations/${another.id}/messages/${message.id}/avatar`);
 assert.equal(response.status,404,'another group may not resolve the same message');
 response=await fetch(app.url+`/api/conversations/${group.id}/channel-avatar`);
 assert.equal(response.status,200);assert.deepEqual(Buffer.from(await response.arrayBuffer()),png);
 response=await fetch(app.url+'/api/settings');
 assert.deepEqual(await response.json(),expectedSettings,'settings keep the old redacted projection');
 response=await fetch(app.url+'/api/developer/tests');
 assert.equal(response.status,403);assert.equal((await response.json()).code,'DEVELOPER_MODE_REQUIRED');
 app.book.setSettings({developerMode:true});
 response=await fetch(app.url+'/api/developer/tests');assert.equal(response.status,200);

});
