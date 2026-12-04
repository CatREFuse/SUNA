import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createBookServer} from '../src/server.mjs';

test('existing media HTTP endpoint restores verified pure mentions only for complete QQ routes',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'suna-mention-http-')),calls=[],runs=[];
 const app=await createBookServer({projectRoot:root,dataDir:path.join(root,'data'),port:0,runtime:{health:async()=>({status:'stopped'}),stop:async()=>{},run:async input=>runs.push(input)}});
 t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true});});
 const target={platform:'qq',accountId:'fixture-account',kind:'group',targetId:'qq:group:12345',externalTargetId:'12345'};
 const create=channelTarget=>app.book.createConversation({channel:'onebot',kind:'group',participantIds:['aiko'],replyEnabled:false,channelTarget});
 const conv=create(target),other=create({...target,externalTargetId:'23456',targetId:'qq:group:23456'}),incomplete=create({...target,externalTargetId:''}),nonQQ=create({...target,platform:'other'});
 const ingest=async conversationId=>(await app.book.ingestChannelEvent({conversationId,messageId:'external-'+conversationId,text:'@218471571 hello',sender:{id:'44444',name:'Sender'},dispatch:false})).message;
 const original=await ingest(conv.id),otherMessage=await ingest(other.id),incompleteMessage=await ingest(incomplete.id),nonQQMessage=await ingest(nonQQ.id);
 app.channelRouter.recoverMentions=async(message,{conversation})=>{calls.push(message.id);const route=conversation.channelTarget;return {verified:true,source:{conversationId:conversation.id,channel:conversation.channel,platform:route.platform,accountId:route.accountId,kind:route.kind,targetId:route.targetId,externalTargetId:route.externalTargetId,messageId:message.externalId,senderId:message.sender.id},blocks:[{type:'mention',platform:'qq',userId:'218471571',name:'小明'},{type:'text',text:' hello'}]};};
 app.channelRouter.convertLegacyMessage=async()=>{throw new Error('pure mention must not download media');};
 const {csrfToken}=await (await fetch(app.url+'/api/bootstrap')).json();
 async function post(conversationId,messageIds,csrf=true){const response=await fetch(app.url+`/api/conversations/${conversationId}/media`,{method:'POST',headers:{'content-type':'application/json',...(csrf?{'x-sandbook-csrf':csrfToken}:{})},body:JSON.stringify({messageIds})});return {status:response.status,data:await response.json()};}
 assert.equal((await post(conv.id,[original.id],false)).status,403);assert.equal(calls.length,0);
 assert.equal((await post(conv.id,[otherMessage.id])).status,400);assert.equal(calls.length,0);
 const repaired=await post(conv.id,[original.id]);assert.equal(repaired.status,200);assert.deepEqual(Object.keys(repaired.data).sort(),['conversationId','messages']);assert.equal(repaired.data.conversationId,conv.id);
 assert.equal(repaired.data.messages[0].text,'@小明（QQ：218471571） hello');assert.equal(repaired.data.messages[0].blocks[0].type,'mention');assert.equal(app.book.snapshot().messages.find(row=>row.id===original.id).text,repaired.data.messages[0].text);
 for(const key of ['id','createdAt','sender','externalId','status'])assert.deepEqual(repaired.data.messages[0][key],original[key]);assert.deepEqual(calls,[original.id]);assert.equal(runs.length,0);
 for(const [conversation,message] of [[incomplete,incompleteMessage],[nonQQ,nonQQMessage]]){const response=await post(conversation.id,[message.id]);assert.equal(response.status,200);assert.equal(response.data.messages[0].text,message.text);}assert.deepEqual(calls,[original.id]);
});
