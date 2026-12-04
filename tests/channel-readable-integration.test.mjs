import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import os from 'node:os';
import {createBookService} from '../src/core/book-service.mjs';
import {createChannelRouter} from '../src/server/channel-router.mjs';

class MetadataHost extends EventEmitter {
  rows=new Map();calls=[];fail=false;
  listPlugins(){return [{id:'suna-napcat',name:'NapCat',platform:'qq',configSchema:{autoReply:{type:'boolean',default:false},accessToken:{type:'secret'}}}];}
  listConnections(){return [...this.rows.values()];}
  async createConnection({accountId,pluginId}){this.rows.set(accountId,{accountId,pluginId,status:'disconnected'});}
  async connect(accountId){this.rows.get(accountId).status='connected';this.emit('status',{accountId,status:'connected'});return this.rows.get(accountId);}
  async disconnect(accountId){this.rows.get(accountId).status='disconnected';}
  async removeConnection(accountId){this.rows.delete(accountId);}
  async close(){this.rows.clear();}
  async execute(accountId,action){
    this.calls.push({accountId,action});
    assert.ok(['get_login_info','get_friend_list','get_group_list'].includes(action),'name resolution must never dispatch a message');
    if(action==='get_login_info')return {status:'ok',retcode:0,data:{user_id:accountId==='a'?'1001':'1002',nickname:`账号 ${accountId}`}};
    if(this.fail)throw Error('private provider failure');
    return {status:'ok',retcode:0,data:action==='get_friend_list'?[{user_id:12345,remark:`好友备注 ${accountId}`,nickname:'旧昵称'}]:[{group_id:12345,group_name:`群名称 ${accountId}`} ]};
  }
}

async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'suna-readable-'));
  const bookDir=path.join(root,'book'),host=new MetadataHost(),book=createBookService({dataDir:bookDir});
  const router=await createChannelRouter({dataDir:root,host,book,changed(){},log(){}});
  t.after(async()=>{await router.close();await book.close();await rm(root,{recursive:true,force:true});});
  const other=book.createCharacter({name:'第二角色'});
  await router.create({accountId:'a',pluginId:'suna-napcat',characterId:'aiko',config:{autoReply:false,accessToken:'fixture-private-secret'}});
  await router.create({accountId:'b',pluginId:'suna-napcat',characterId:other.id,config:{autoReply:false}});
  const make=(accountId,kind,title,characterId='aiko')=>book.createConversation({title,channelTitleSource:'automatic',kind:kind==='group'?'group':'direct',participantIds:[characterId],channel:'onebot',channelTarget:{accountId,platform:'qq',kind,targetId:`qq:${kind}:${accountId}:${12345}`,externalTargetId:'12345'}});
  return {root,bookDir,book,host,router,make,other};
}

test('existing ID-only histories resolve through real book projection without cross-account or kind names',async t=>{
  const {bookDir,book,host,router,make,other}=await fixture(t);
  const group=make('a','group','12345'),friend=make('a','private','12345'),second=make('b','private','12345',other.id);
  // Simulate an existing pre-projection record, without the new automatic/custom marker.
  const db=new DatabaseSync(path.join(bookDir,'book.sqlite'));
  const row=JSON.parse(db.prepare("SELECT payload FROM entities WHERE kind='conversation' AND id=?").get(group.id).payload);delete row.channelTitleSource;
  db.prepare("UPDATE entities SET payload=? WHERE kind='conversation' AND id=?").run(JSON.stringify(row),group.id);db.close();
  assert.match(book.snapshot().conversations.find(c=>c.id===group.id).title,/名称未获取/);
  await router.connect('a');await router.connect('b');
  const snapshot=router.decorateSnapshot(book.snapshot()),byId=id=>snapshot.conversations.find(c=>c.id===id);
  assert.equal(byId(group.id).title,'群名称 a');assert.equal(byId(friend.id).title,'好友备注 a');assert.equal(byId(second.id).title,'好友备注 b');
  assert.equal(byId(group.id).display.channel.groupId,'12345','transport identity stays available for search and routing');
  assert.equal(byId(group.id).display.channel.accountLabel,'账号 a');
  const count=host.calls.length;for(let i=0;i<20;i++)router.decorateSnapshot(book.snapshot());
  assert.equal(host.calls.length,count,'snapshot reads never query metadata');
  assert.ok(router.list().connections.every(account=>account.config.autoReply===false));
  assert.equal(JSON.stringify(snapshot).includes('fixture-private-secret'),false);
});

test('custom renames and known names survive failed refresh; newly received chats use cached names without sends',async t=>{
  const {book,host,router,make}=await fixture(t);
  const group=make('a','group','群聊 12345');await router.connect('a');
  book.updateConversation(group.id,{title:'我自己的标题'});
  await router.refreshNames('a',{force:true});assert.equal(book.snapshot().conversations.find(c=>c.id===group.id).title,'我自己的标题');
  const count=host.calls.length;
  await router.incoming({accountId:'a',pluginId:'suna-napcat',event:{post_type:'message',message_type:'private',self_id:1001,user_id:12345,message_id:'one',sender:{},message:[{type:'text',data:{text:'自然入站验收替身'}}]}});
  const friend=book.snapshot().conversations.find(c=>c.channelTarget?.kind==='private');
  assert.equal(friend.title,'好友备注 a');assert.equal(host.calls.length,count,'incoming messages apply the account cache during TTL');
  host.fail=true;await router.refreshNames('a',{force:true});
  assert.equal(book.snapshot().conversations.find(c=>c.id===friend.id).title,'好友备注 a');
  assert.equal(book.snapshot().conversations.find(c=>c.id===group.id).title,'我自己的标题');
});
