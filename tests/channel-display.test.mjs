import test from 'node:test';
import assert from 'node:assert/strict';
import {channelConversationName as name,channelPlatformName,channelAccountName} from '../src/core/channel-display.mjs';

const conversation=(overrides={})=>({channel:'onebot',kind:'group',title:'12345',channelTarget:{platform:'qq',kind:'group',externalTargetId:'12345',targetId:'qq:group:12345'},...overrides});
test('channel names resolve automatic historical IDs and category titles from group metadata',()=>{
  for(const title of ['12345','qq:group:12345','群聊 12345','QQ 群聊：12345','群聊12345']) assert.equal(name(conversation({title,channelDetails:{groupName:'周末摄影'}})),'周末摄影');
});
test('custom and meaningful historical titles survive metadata refresh including numeric custom titles',()=>{
  assert.equal(name(conversation({title:'12345',channelTitleSource:'custom',channelDetails:{groupName:'摄影群'}})),'12345');
  assert.equal(name(conversation({title:'我们的群',channelDetails:{groupName:'摄影群'}})),'我们的群');
  assert.equal(name(conversation({title:'98765',channelDetails:{groupName:'摄影群'}})),'98765');
  assert.equal(name(conversation({title:'旧群名',channelTitleSource:'automatic',channelDetails:{groupName:'新群名'}})),'新群名');
  assert.equal(name(conversation({title:'已知群名',channelTitleSource:'automatic'})),'已知群名');
});
test('group and private metadata never cross names; display projection wins over stored details',()=>{
  assert.equal(name(conversation({channelDetails:{groupName:'旧群名',peerName:'陌生人'},display:{channel:{groupName:'新群名'}}})),'新群名');
  assert.equal(name(conversation({channelDetails:{peerName:'联系人'}})),'QQ 群聊（名称未获取）');
  const privateChat=conversation({kind:'direct',channelTarget:{platform:'qq',kind:'private',externalTargetId:'12345'},channelDetails:{groupName:'同号群',peerName:'联系人'}});
  assert.equal(name(privateChat),'联系人');
  assert.equal(name({...privateChat,channelDetails:{groupName:'同号群'}}),'QQ 联系人（名称未获取）');
});
test('unresolved identifiers get honest friendly categories; desktop title remains untouched',()=>{
  assert.equal(name(conversation()),'QQ 群聊（名称未获取）');
  assert.equal(name({channel:'onebot',kind:'group',title:'12345'}),'OneBot 群聊（名称未获取）');
  assert.equal(name(conversation({channel:'desktop',title:'12345'})),'12345');
  assert.equal(name(conversation({channelTarget:{platform:'wechat',externalTargetId:'12345'}})),'微信 群聊（名称未获取）');
  assert.equal(name(conversation({channelTarget:{platform:'4c689871-bdaf-4905-bb40-46014a90fec1',externalTargetId:'12345'}})),'渠道 群聊（名称未获取）');
});
test('platform and account names hide transport UUIDs but preserve friendly labels',()=>{
  assert.equal(channelPlatformName('qq'),'QQ');assert.equal(channelPlatformName('weixin'),'微信');assert.equal(channelPlatformName('onebot'),'OneBot');
  assert.equal(channelPlatformName('constructor'),'渠道');assert.equal(channelPlatformName('__proto__'),'渠道');
  assert.equal(channelAccountName({accountId:'account-abc',accountLabel:'account-abc',platform:'qq'}),'QQ账号');
  assert.equal(channelAccountName({accountId:'account-abc',accountLabel:'摄影号',platform:'qq'}),'摄影号');
});
