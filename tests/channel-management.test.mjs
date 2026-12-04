import test from 'node:test';
import assert from 'node:assert/strict';
import {accountConversations,accountRecordConversation,resolveAccountRecordTarget} from '../src/ui/channel-management.mjs';

const ids=(conversations,accountId)=>accountConversations(conversations,accountId).map(item=>item.id);

test('verified shared groups belong to both accounts while private records stay isolated',()=>{
  const conversations=[
    {id:'shared-group',kind:'group',channel:'qq',channelTarget:{accountId:'account-a'},display:{channel:{accountId:'account-a'}},channelAccountIds:['account-a','account-b']},
    {id:'private-a',kind:'direct',channel:'qq',channelTarget:{accountId:'account-a'},channelAccountIds:['account-a'],participantIds:['same-role'],replyLeases:[{accountId:'account-b'}]},
    {id:'private-b',kind:'direct',channel:'qq',channelTarget:{accountId:'account-b'},channelAccountIds:['account-b'],participantIds:['same-role']},
    {id:'desktop',channel:'desktop',channelTarget:{accountId:'account-a'},channelAccountIds:['account-a','account-b']},
  ];
  assert.deepEqual(ids(conversations,'account-a'),['shared-group','private-a']);
  assert.deepEqual(ids(conversations,'account-b'),['shared-group','private-b']);
  assert.equal(accountRecordConversation(conversations,'account-b','shared-group')?.id,'shared-group');
  assert.equal(accountRecordConversation(conversations,'account-b','private-a'),undefined);
  assert.equal(accountRecordConversation(conversations,'account-a','desktop'),undefined);
});

test('explicit empty or malformed account membership never falls back to a stale primary',()=>{
  const base={kind:'group',channel:'qq',channelTarget:{accountId:'account-a'},display:{channel:{accountId:'account-a'}}};
  const conversations=[
    {...base,id:'empty',channelAccountIds:[]},
    {...base,id:'null',channelAccountIds:null},
    {...base,id:'undefined',channelAccountIds:undefined},
    {...base,id:'string',channelAccountIds:'account-a'},
    {...base,id:'other-member',channelAccountIds:['account-b']},
  ];
  assert.deepEqual(ids(conversations,'account-a'),[]);
  assert.deepEqual(ids(conversations,'account-b'),['other-member']);
});

test('old DTO compatibility uses only the primary account, never display labels or participant order',()=>{
  const conversations=[
    {id:'legacy-group',kind:'group',channel:'qq',channelTarget:{accountId:'account-a'},display:{channel:{accountId:'account-b'}}},
    {id:'legacy-direct',kind:'direct',channel:'qq',channelTarget:{accountId:'account-a'}},
    {id:'display-only',channel:'qq',display:{channel:{accountId:'account-a'}}},
    {id:'unassigned',channel:'qq',participantIds:['account-a']},
  ];
  assert.deepEqual(ids(conversations,'account-a'),['legacy-group','legacy-direct']);
  assert.deepEqual(ids(conversations,'account-b'),[]);
  assert.deepEqual(ids(conversations,''),[]);
  assert.equal(accountRecordConversation(conversations,'account-a','display-only'),undefined);
});

test('private records defend the primary account even against an overbroad membership DTO',()=>{
  const base={channel:'qq',channelTarget:{accountId:'account-a'},channelAccountIds:['account-a','account-b']};
  const conversations=[
    {...base,id:'direct',kind:'direct'},
    {...base,id:'private-transport',kind:'group',channelTarget:{accountId:'account-a',kind:'private'}},
    {...base,id:'empty-direct',kind:'direct',channelAccountIds:[]},
    {...base,id:'missing-primary',kind:'direct',channelTarget:{kind:'private'}},
    {...base,id:'primary-not-member',kind:'direct',channelAccountIds:['account-b']},
  ];
  assert.deepEqual(ids(conversations,'account-a'),['direct','private-transport']);
  assert.deepEqual(ids(conversations,'account-b'),[]);
});

test('one invalid membership entry rejects the entire projection instead of granting valid-looking members',()=>{
  const base={kind:'group',channel:'qq',channelTarget:{accountId:'account-a'}};
  const conversations=[null,0,{},'', ' ', ' account-b', 'account-b ', 'account\u0000b', 'account b',undefined].map((bad,index)=>({
    ...base,id:`invalid-${index}`,channelAccountIds:['account-a',bad,'account-b'],
  }));
  conversations.push({...base,id:'sparse',channelAccountIds:['account-a',,'account-b']});
  assert.deepEqual(ids(conversations,'account-a'),[]);
  assert.deepEqual(ids(conversations,'account-b'),[]);
  assert.deepEqual(ids(conversations,' account-a'),[]);
});

test('account and snapshot readiness can arrive independently without consuming a missing record target',()=>{
  const target={accountId:'account-b',conversationId:'shared'};
  const accounts=[{accountId:'account-a'},{accountId:'account-b'}];
  const shared={id:'shared',kind:'group',channel:'qq',channelTarget:{accountId:'account-a'},channelAccountIds:['account-a','account-b']};
  assert.deepEqual(resolveAccountRecordTarget([],accounts,target),{status:'waiting',pending:true,reason:'conversation-missing'});
  assert.deepEqual(resolveAccountRecordTarget([shared],[],target),{status:'waiting',pending:true,reason:'account-missing'});
  assert.deepEqual(resolveAccountRecordTarget([shared],accounts,target),{status:'ready',pending:false,...target});
});

test('explicit reread reports absence but retains the pending target; wrong ownership is an immediate recoverable error',()=>{
  const target={accountId:'account-b',conversationId:'private-a'},accounts=[{accountId:'account-b'}];
  assert.deepEqual(resolveAccountRecordTarget([],accounts,target,{fresh:true}),{status:'error',pending:true,reason:'conversation-missing'});
  const wrong={id:'private-a',kind:'direct',channel:'qq',channelTarget:{accountId:'account-a'},channelAccountIds:['account-a']};
  assert.deepEqual(resolveAccountRecordTarget([wrong],accounts,target),{status:'error',pending:false,reason:'account-mismatch'});
});
