import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {channelAccountMemberships} from '../src/server/channel-account-membership.mjs';
import {createBookService} from '../src/core/book-service.mjs';
import {createChannelRouter} from '../src/server/channel-router.mjs';

const accounts=new Map([['a',{accountId:'a',platform:'qq'}],['b',{accountId:'b',platform:'qq'}],['c',{accountId:'c',platform:'weixin'}],['d',{accountId:'d',platform:'qq'}]]);
const group=(id='group',extra={})=>({id,channel:'onebot',kind:'group',participantIds:['role-a','role-b'],channelTarget:{platform:'qq',kind:'group',accountId:'a',externalTargetId:'same-external-group'},...extra});
const memberships=(conversations,messages=[],current=accounts)=>channelAccountMemberships({conversations,messages},current);

test('group membership combines primary, persisted verified ingress and legacy evidence while retaining the primary route',()=>{
  const conversation=group('group',{channelAccountIds:['d','removed','c']}),messages=[{conversationId:'group',admissionAccountId:'b',replyLeases:{roleA:{accountId:'b'},roleB:{accountId:'d'}}}];
  const before=structuredClone({conversation,messages});
  assert.deepEqual(memberships([conversation],messages).get('group'),['a','b','d']);
  assert.deepEqual({conversation,messages},before);assert.equal(conversation.channelTarget.accountId,'a');
});

test('private records stay exclusive to their own primary account despite other-account evidence',()=>{
  const privateA=group('private-a',{kind:'direct',channelAccountIds:['b'],channelTarget:{platform:'qq',kind:'private',accountId:'a'}}),privateB=group('private-b',{kind:'direct',channelTarget:{platform:'qq',kind:'private',accountId:'b'}});
  const result=memberships([privateA,privateB],[{conversationId:'private-a',admissionAccountId:'b',replyLeases:{roleB:{accountId:'b'}}}]);
  assert.deepEqual(result.get('private-a'),['a']);assert.deepEqual(result.get('private-b'),['b']);
});

test('removed, foreign-platform and platformless accounts cannot become navigation membership',()=>{
  const result=memberships([group(),group('missing-platform',{channelTarget:{accountId:'a',kind:'group'},channelAccountIds:['missing']})],[{conversationId:'group',admissionAccountId:'removed',replyLeases:{foreign:{accountId:'c'}}}]);
  assert.deepEqual(result.get('group'),['a']);assert.deepEqual(result.get('missing-platform'),[]);
  const withoutPrimary=new Map(accounts);withoutPrimary.delete('a');
  assert.deepEqual(memberships([group()],[{conversationId:'group',admissionAccountId:'b'}],withoutPrimary).get('group'),['b']);
});

test('display aliases, role IDs, text and another conversation history do not prove account ownership',()=>{
  const a=group('one',{display:{channel:{accountId:'b'}},participantIds:['b']}),b=group('two',{channelTarget:{platform:'qq',kind:'group',accountId:'d'}});
  const result=memberships([a,b],[{conversationId:'one',text:'accountId b',sender:{id:'b'},mentionIds:['b']},{conversationId:'two',admissionAccountId:'b'}]);
  assert.deepEqual(result.get('one'),['a']);assert.deepEqual(result.get('two'),['d','b']);
  assert.equal(memberships([{...group('desktop'),channel:'desktop'}]).has('desktop'),false);
});

test('membership aggregation consumes history once for many conversations',()=>{
  let iterations=0;const messages=Array.from({length:100},(_,i)=>({conversationId:'g'+i,admissionAccountId:'b'}));
  messages[Symbol.iterator]=function*(){iterations++;yield* Array.prototype.values.call(this);};
  const result=memberships(Array.from({length:100},(_,i)=>group('g'+i)),messages);
  assert.equal(iterations,1);assert.equal(result.size,100);for(const values of result.values())assert.deepEqual(values,['a','b']);
});

class Host extends EventEmitter{
  rows=new Map();
  listPlugins(){return [{id:'fixture-qq',platform:'qq',configSchema:{autoReply:{type:'boolean',default:false}}}];}
  listConnections(){return [...this.rows.values()];}
  async createConnection({accountId}){this.rows.set(accountId,{accountId,status:'disconnected'});}
  async connect(accountId){this.rows.get(accountId).status='connected';return this.rows.get(accountId);}
  async disconnect(accountId){this.rows.get(accountId).status='disconnected';}
  async removeConnection(accountId){this.rows.delete(accountId);}
  async close(){this.rows.clear();}
  async execute(accountId,action){
    if(action==='get_login_info')return {status:'ok',retcode:0,data:{user_id:accountId==='a'?'1001':'1002'}};
    if(['get_group_list','get_friend_list'].includes(action))return {status:'ok',retcode:0,data:[]};
    throw new Error('Fixture refuses external action');
  }
}
async function fixture(t){
  const dataDir=await mkdtemp(path.join(tmpdir(),'suna-account-membership-')),host=new Host();let modelCalls=0;
  const book=createBookService({dataDir:path.join(dataDir,'book'),runtime:{run:async()=>{modelCalls++;throw Error('Fixture must not run a model');}}});
  const router=await createChannelRouter({dataDir,book,host,log(){},changed(){}});
  t.after(async()=>{await router.close();await book.close();await rm(dataDir,{recursive:true,force:true});});
  const other=book.createCharacter({name:'Fixture B'});
  for(const [accountId,characterId]of [['a','aiko'],['b',other.id]]){await router.create({accountId,characterId,pluginId:'fixture-qq',config:{autoReply:false}});await router.connect(accountId);}
  const incoming=(accountId,messageId='shared',kind='group')=>router.incoming({accountId,pluginId:'fixture-qq',event:{post_type:'message',message_type:kind,self_id:accountId==='a'?1001:1002,group_id:2001,user_id:3001,message_id:messageId,message:[{type:'text',data:{text:'Fixture incoming'}}]}});
  return {book,router,other,incoming,get modelCalls(){return modelCalls;}};
}

test('verified B ingress records membership even when the same group message is deduplicated and B cannot reply',async t=>{
  const f=await fixture(t);await f.incoming('a');await f.incoming('b');
  const snapshot=f.router.decorateSnapshot(f.book.snapshot()),groups=snapshot.conversations.filter(c=>c.channel!=='desktop');
  assert.equal(groups.length,1);assert.equal(snapshot.messages.length,1);assert.equal(groups[0].channelTarget.accountId,'a');assert.equal(groups[0].display.channel.accountId,'a');
  assert.deepEqual(f.book.snapshot().conversations.find(c=>c.id===groups[0].id).channelAccountIds,['a','b'],'verified duplicate ingress persists the account metadata in Book');
  assert.deepEqual(groups[0].channelAccountIds,['a','b']);assert.equal(groups[0].replyEnabled,false);assert.equal(f.modelCalls,0);
  const version=groups[0].version;await f.incoming('b');const again=f.router.decorateSnapshot(f.book.snapshot()).conversations.find(c=>c.id===groups[0].id);
  assert.equal(again.version,version);assert.deepEqual(again.channelAccountIds,['a','b']);assert.equal(f.book.snapshot().messages.length,1);
  await f.router.disconnect('b');assert.deepEqual(f.router.decorateSnapshot(f.book.snapshot()).conversations.find(c=>c.id===groups[0].id).channelAccountIds,['a','b']);
  assert.equal(f.router.canReply({conversation:again,character:f.other}),false,'record membership does not grant a disconnected account delivery permission');
  await assert.rejects(f.router.send({conversation:again,character:f.other,message:{text:'must not send'}}),{code:'CHANNEL_ACCOUNT_DISCONNECTED'});
  await f.router.remove('b');assert.deepEqual(f.router.decorateSnapshot(f.book.snapshot()).conversations.find(c=>c.id===groups[0].id).channelAccountIds,['a']);
  assert.deepEqual(f.book.snapshot().conversations.find(c=>c.id===groups[0].id).channelAccountIds,['a','b'],'removed accounts are filtered without rewriting historical ingress evidence');
});

test('verified private ingress remains separate per account and does not store shared membership metadata',async t=>{
  const f=await fixture(t);await f.incoming('a','same-private','private');await f.incoming('b','same-private','private');
  const snapshot=f.router.decorateSnapshot(f.book.snapshot()),privates=snapshot.conversations.filter(c=>c.channel!=='desktop');assert.equal(privates.length,2);assert.equal(snapshot.messages.length,2);
  for(const accountId of ['a','b']){const c=privates.find(c=>c.channelTarget.accountId===accountId);assert.deepEqual(c.channelAccountIds,[accountId]);assert.equal(f.book.snapshot().conversations.find(raw=>raw.id===c.id).channelAccountIds,undefined);}
  assert.equal(f.modelCalls,0);
});

test('client create and update cannot forge server-owned membership',async t=>{
  const f=await fixture(t),created=f.book.createConversation({channel:'onebot',kind:'group',participantIds:['aiko'],channelTarget:{platform:'qq',accountId:'a',kind:'group'},channelAccountIds:['b']});
  assert.equal(created.channelAccountIds,undefined);
  f.book.updateConversation(created.id,{channelAccountIds:['b'],expectedVersion:created.version});
  assert.deepEqual(f.router.decorateSnapshot(f.book.snapshot()).conversations.find(c=>c.id===created.id).channelAccountIds,['a']);
  assert.equal(f.modelCalls,0);
});
