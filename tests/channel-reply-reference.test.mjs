import test from 'node:test';
import assert from 'node:assert/strict';
import {validateReplyToTrigger,replyToTriggerEnabled,channelReplyReference} from '../src/core/channel-reply-reference.mjs';

const character={id:'role'},conversation={id:'group',channel:'onebot',kind:'group',participantIds:['role'],channelTarget:{platform:'qq',accountId:'a',kind:'group'}};
const original={id:'original-wake',conversationId:'group',externalId:'10001',status:'delivered',sender:{type:'human',id:'speaker'},text:'@role'};
const lease={conversationId:'group',accountId:'a',platform:'qq'};
const quote=patch=>channelReplyReference({character,conversation,anchorId:original.id,replyLease:lease,findMessage:()=>original,...patch});

test('role default preserves quoting and explicit Channel overrides inherit or replace it',()=>{
  assert.equal(replyToTriggerEnabled({},{}),true);
  assert.equal(replyToTriggerEnabled({replyToTrigger:false},{}),false);
  assert.equal(replyToTriggerEnabled({replyToTrigger:false},{replyToTrigger:true}),true);
  assert.equal(replyToTriggerEnabled({replyToTrigger:true},{replyToTrigger:false}),false);
  assert.equal(replyToTriggerEnabled({replyToTrigger:false},{replyToTrigger:null}),false);
  assert.equal(validateReplyToTrigger(false),false);assert.equal(validateReplyToTrigger(null,{inherit:true}),null);
  for(const bad of [null,undefined,0,1,'true',{},[]])assert.throws(()=>validateReplyToTrigger(bad),{code:'INVALID_REPLY_REFERENCE'});
});

test('only the trusted original anchor is selected regardless of later supplement or model-selected IDs',()=>{
  assert.equal(quote({modelArgs:{replyToMessageId:'foreign'},trigger:{id:'supplement'}}),'original-wake');
  assert.equal(quote({anchorId:'foreign'}),null);
});

test('disabled quotes, desktop groups, direct chats and departed participants cannot acquire an automatic quote',()=>{
  assert.equal(quote({character:{id:'role',replyToTrigger:false}}),null);
  assert.equal(quote({conversation:{...conversation,replyToTrigger:false}}),null);
  assert.equal(quote({conversation:{...conversation,channel:'desktop'}}),null);
  assert.equal(quote({conversation:{...conversation,kind:'direct'}}),null);
  assert.equal(quote({character:{id:'another'}}),null);
});

test('quote resolution rejects cross-conversation and cross-account or platform references',()=>{
  for(const patch of [{conversationId:'other'},{accountId:'b'},{platform:'wechat'}])assert.equal(quote({replyLease:{...lease,...patch}}),null);
  for(const patch of [{conversationId:'other'},{id:'another'},{externalId:''},{externalId:null},{sender:{type:'system'}},{hidden:true},{deletedAt:'2026-11-18'},{source:{type:'ttm'}},{source:{type:'system'}}])assert.equal(quote({findMessage:()=>({...original,...patch})}),null);
  assert.equal(quote({findMessage:()=>null}),null);
});
