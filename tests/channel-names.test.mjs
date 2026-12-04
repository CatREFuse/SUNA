import test from 'node:test';
import assert from 'node:assert/strict';
import {createChannelNameResolver} from '../src/server/channel-names.mjs';
// Fake transport tests only; these do not assert real QQ login or delivery.
function fixture(options={}){
 const accounts=['a','b'].map(accountId=>({accountId,platform:'qq',pluginId:'suna-napcat',characterId:accountId}));
 const conversations=[];const calls=[];let clock=0,changed=0;
 const host={listConnections:()=>accounts.map(a=>({accountId:a.accountId,status:'connected'})),execute:async(id,action)=>{calls.push([id,action]);return {status:'ok',retcode:0,data:action==='get_friend_list'?[{user_id:123,remark:`${id}备注`,nickname:'昵称'}]:[{group_id:123,group_name:`${id}群`}]};}};
 const resolver=createChannelNameResolver({host,getAccounts:()=>accounts,listConversations:()=>conversations,setDetails:(id,patch)=>{const c=conversations.find(c=>c.id===id);c.channelDetails={...c.channelDetails,...patch};},onChanged:()=>changed++,now:()=>clock,...options});
 const add=(accountId,kind='private',extra={})=>{const c={id:String(conversations.length),channel:'onebot',title:'自定义标题',participantIds:[accountId],channelTarget:{accountId,platform:'qq',kind,externalTargetId:'123'},...extra};conversations.push(c);return c;};
 return {accounts,conversations,calls,host,resolver,add,tick:n=>clock+=n,changes:()=>changed};
}
test('scopes account and private/group identity; retains custom title, applies cached names without requests',async()=>{
 const f=fixture(),a=f.add('a'),ag=f.add('a','group'),b=f.add('b'),bg=f.add('b','group');
 await Promise.all([f.resolver.refresh('a'),f.resolver.refresh('b')]);
 assert.equal(a.channelDetails.peerName,'a备注');assert.equal(ag.channelDetails.groupName,'a群');assert.equal(b.channelDetails.peerName,'b备注');assert.equal(bg.channelDetails.groupName,'b群');assert.equal(a.title,'自定义标题');
 const old=f.add('a','private',{title:'123'});assert.equal(f.resolver.apply(old),true);assert.equal(old.channelDetails.peerName,'a备注');assert.equal(old.title,'123');
 await f.resolver.refresh('a');assert.equal(f.calls.length,4);assert.equal(f.changes(),2);f.resolver.close();
});
test('failed queries preserve known names and back off even forced requests',async()=>{
 const f=fixture({backoffMs:50,ttlMs:100});const c=f.add('a');await f.resolver.refresh('a');
 let attempts=0;f.host.execute=async()=>{attempts++;throw Error('provider-secret');};await f.resolver.refresh('a',{force:true});assert.equal(c.channelDetails.peerName,'a备注');await f.resolver.refresh('a',{force:true});assert.equal(attempts,2);
 f.tick(51);await f.resolver.refresh('a',{force:true});assert.equal(attempts,4);f.resolver.close();
});
test('timeout and late provider results never write; actual host calls stay at most two',async()=>{
 const f=fixture({timeoutMs:15});f.add('a');f.add('b');const releases=[];let active=0,peak=0;
 f.host.execute=async()=>{active++;peak=Math.max(peak,active);return new Promise(resolve=>releases.push(()=>{active--;resolve({status:'ok',data:[{user_id:123,remark:'迟到'},{group_id:123,group_name:'迟到'}]});}));};
 await Promise.all([f.resolver.refresh('a'),f.resolver.refresh('b')]);assert.equal(peak,2);assert.equal(releases.length,2);for(const release of releases)release();await new Promise(resolve=>setImmediate(resolve));assert.equal(f.conversations.some(c=>c.channelDetails),false);f.resolver.close();
});
test('close, invalidation, unbinding or platform changes discard in-flight results',async()=>{
 for(const mutate of [f=>f.resolver.close(),f=>f.resolver.invalidate('a'),f=>f.accounts[0].characterId='other',f=>f.accounts[0].platform='wechat',f=>f.accounts.splice(0,1)]){
  const f=fixture();f.add('a');const releases=[];f.host.execute=()=>new Promise(resolve=>releases.push(()=>resolve({status:'ok',data:[{user_id:123,remark:'迟到'},{group_id:123,group_name:'迟到'}]})));
  const task=f.resolver.refresh('a');mutate(f);for(const release of releases)release();await task;assert.equal(f.conversations[0].channelDetails,undefined);f.resolver.close();
 }
});
test('limits metadata rows, sanitizes names, rejects unsupported/disconnected adapters',async()=>{
 const f=fixture({maxEntries:1,cleanName:value=>typeof value==='string'?value.trim().slice(0,2):''});const a=f.add('a');f.host.execute=async()=>({status:'ok',data:[{user_id:123,remark:'',nickname:'昵称超长',group_id:123,group_name:'群名称'},{user_id:456,remark:'越界'}]});
 await f.resolver.refresh('a');assert.equal(a.channelDetails.peerName,'昵称');const outside=f.add('a','private',{channelTarget:{accountId:'a',platform:'qq',kind:'private',externalTargetId:'456'}});assert.equal(f.resolver.apply(outside),false);
 f.accounts[1].pluginId='official';assert.equal(await f.resolver.refresh('b'),false);f.host.listConnections=()=>[];assert.equal(await f.resolver.refresh('a',{force:true}),false);f.resolver.close();
});
test('bounded accounts evict old metadata and deduplicate simultaneous refresh',async()=>{
 const f=fixture({maxAccounts:1});const a=f.add('a');const first=f.resolver.refresh('a');assert.equal(f.resolver.refresh('a'),first);await first;await f.resolver.refresh('b');a.channelDetails={};assert.equal(f.resolver.apply(a),false);f.resolver.close();
});
