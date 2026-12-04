import test from 'node:test';
import assert from 'node:assert/strict';
import {createRuntimeMaintenanceNotices} from '../src/server/runtime-maintenance-notices.mjs';
import {createStartupNotificationChannel} from '../src/server/startup-notification-channel.mjs';

const ok=data=>({status:'ok',retcode:0,data});
const records=()=>['1','2'].map(n=>({accountId:'account-'+n,characterId:'role-'+n,pluginId:'suna-napcat',
  platform:'qq',administratorUid:'30000'+n,selfId:'40000'+n,config:{expectedSelfId:'40000'+n},generation:1,enabled:true,status:'connected'}));
function fixture(){
  const accounts=records(),messages=[],commands=[],state={missingPeer:new Set(),broken:new Set(),unknown:new Set()};
  const lookup=id=>accounts.find(record=>record.accountId===id);
  const router={account:lookup,list:()=>({connections:accounts.map(record=>({...record,administratorStatus:{ready:true}}))}),
    permissionStatus:({accountId})=>({ready:true,administratorUid:lookup(accountId).administratorUid})};
  const host={connection:lookup,async execute(accountId,action,params){
    const account=lookup(accountId);
    commands.push({accountId,action,params});
    if(action==='get_status')return ok({online:true,good:true});
    if(action==='get_login_info')return ok({user_id:account.selfId});
    if(action==='send_msg'){
      const message_id=messages.length+101;
      messages.push({accountId,message_id,message_type:'private',target_id:params.user_id,sender:{user_id:account.selfId},message:params.message});
      return state.unknown.has(accountId)?ok({}):ok({message_id,accepted:true});
    }
    if(action==='get_msg'){
      const message=messages.find(row=>row.accountId===accountId&&row.message_id===params.message_id);
      if(state.broken.has(accountId))return ok({...message,target_id:'876543'});
      return ok(state.missingPeer.has(accountId)?{...message,target_id:undefined}:message);
    }
    if(action==='get_friend_msg_history')return ok({messages:messages.filter(row=>row.accountId===accountId&&row.target_id===params.user_id).slice(-4).map(row=>({...row,target_id:undefined}))});
    throw Error(action);
  }};
  const channel=createStartupNotificationChannel({router,host});
  return {accounts,channel,messages,commands,state,notify:createRuntimeMaintenanceNotices({channel,delay:async()=>{}}),owner:{},signal:new AbortController().signal};
}

test('two trusted administrators receive private notices once and both messages are read back',async()=>{
  const f=fixture();f.state.missingPeer.add(f.accounts[1].accountId);
  const both=await Promise.all([f.notify(f.owner,{signal:f.signal}),f.notify(f.owner,{signal:f.signal})]);
  both.forEach(confirm=>assert.doesNotThrow(confirm));
  assert.deepEqual(f.messages.map(row=>row.target_id),f.accounts.map(row=>row.administratorUid));
  assert.ok(f.messages.every(row=>row.message_type==='private'&&row.message[0].data.text.startsWith('沙之书下线通知')));
  const fallback=f.commands.find(row=>row.action==='get_friend_msg_history');
  assert.deepEqual(fallback.params,{user_id:f.accounts[1].administratorUid,count:4,disable_get_url:true,parse_mult_msg:false});
  await f.notify(f.owner,{signal:f.signal});assert.equal(f.messages.length,2);
  await f.notify({},{signal:f.signal});assert.equal(f.messages.length,4);
});

test('missing or contradictory readback fails closed and retries only read existing receipts',async()=>{
  const f=fixture();f.state.broken.add(f.accounts[1].accountId);
  for(let i=0;i<2;i++)await assert.rejects(f.notify(f.owner,{signal:f.signal}),{code:'RUNTIME_MAINTENANCE_NOTICE_UNCONFIRMED'});
  assert.equal(f.messages.length,2);
  assert.ok(!f.commands.some(row=>row.action==='get_friend_msg_history'));
  f.state.broken.clear();
  assert.doesNotThrow(await f.notify(f.owner,{signal:f.signal}));
  assert.equal(f.messages.length,2);
});

test('missing receipt is uncertain and a repeat request never dispatches that notice again',async()=>{
  const f=fixture();f.state.unknown.add(f.accounts[1].accountId);
  for(let i=0;i<2;i++)await assert.rejects(f.notify(f.owner,{signal:f.signal}),{code:'RUNTIME_MAINTENANCE_NOTICE_UNCONFIRMED'});
  assert.equal(f.messages.length,2);
});

test('one offline configured administrator blocks before sending to anyone',async()=>{
  const f=fixture();f.accounts[1].status='disconnected';
  await assert.rejects(f.notify(f.owner,{signal:f.signal}),{code:'RUNTIME_MAINTENANCE_NOTICE_UNCONFIRMED'});
  assert.equal(f.messages.length,0);
  f.accounts[1].status='connected';
  await f.notify(f.owner,{signal:f.signal});assert.equal(f.messages.length,2);
});

test('a new account binding invalidates confirmation and never targets a substituted administrator',async()=>{
  const f=fixture(),confirm=await f.notify(f.owner,{signal:f.signal});
  f.accounts[1].administratorUid='123456';f.accounts[1].generation++;
  assert.throws(confirm,{code:'RUNTIME_MAINTENANCE_NOTICE_UNCONFIRMED'});
  await assert.rejects(f.notify(f.owner,{signal:f.signal}),{code:'RUNTIME_MAINTENANCE_NOTICE_UNCONFIRMED'});
  assert.equal(f.messages.length,2);
});

test('a bound account whose adapter cannot verify delivery is not silently dropped',async()=>{
  const f=fixture();f.accounts[1].platform='weixin-ilink';f.accounts[1].administratorUid='opaque-weixin-recipient';
  await assert.rejects(f.notify(f.owner,{signal:f.signal}),{code:'RUNTIME_MAINTENANCE_NOTICE_UNCONFIRMED'});
  assert.equal(f.messages.length,0);
});
