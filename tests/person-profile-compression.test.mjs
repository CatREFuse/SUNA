import test from 'node:test';
import assert from 'node:assert/strict';
import {compressPersonProfile, profileTokenCount, PROFILE_TOKEN_LIMIT} from '../src/core/person-profile-compression.mjs';

const args = {characterId:'observer',subject:{kind:'human',platform:'qq',id:'member'},profile:'喜欢画画。昨天下午，在教室画了猫！',addressNames:['小青']};
const result = {profile:'喜欢画画',addressNames:['小青'],eventIds:[1]};
test('one client worker returns exact original event spans and a budgeted profile',async()=>{
  const signal = new AbortController().signal;
  const onTelemetry = () => {};
  let count = 0;
  const actual = await compressPersonProfile({...args,signal,onTelemetry,workerClient:{async request(input) {
    count++; assert.equal(input.name,'person_profile_compression'); assert.equal(input.signal,signal); assert.equal(input.onTelemetry,onTelemetry);
    assert.equal(input.telemetryContext.characterId,'observer');
    assert.deepEqual(JSON.parse(input.messages[1].content).fragments.map(item=>item.text),['喜欢画画。','昨天下午，在教室画了猫！']);
    return {text:JSON.stringify(result)};
  }}});
  assert.equal(count,1);assert.deepEqual(actual,{profile:'喜欢画画',addressNames:['小青'],events:['昨天下午，在教室画了猫！']});
});
test('reject hallucinated event IDs and aliases, lost content, or budget overflow',async()=>{
  for(const override of [{eventIds:[2]}, {addressNames:['新身份']}, {profile:'',eventIds:[]}, {profile:'猫'.repeat(1000)}]){
    await assert.rejects(compressPersonProfile({...args,workerClient:{request:async()=>({result:{...result,...override}})}}),{code:'PROFILE_COMPRESSION_INVALID'});
  }
  assert.equal(profileTokenCount({profile:'文',addressNames:['A']}),3);
  assert.equal(profileTokenCount({profile:'猫'.repeat(1000)}),PROFILE_TOKEN_LIMIT);
});
test('all-event profile supports exact extraction and cancellation wins over late data',async()=>{
  assert.deepEqual((await compressPersonProfile({...args,workerClient:{request:async()=>({result:{profile:'',addressNames:[],eventIds:[1,0]}})}})).events,['喜欢画画。','昨天下午，在教室画了猫！']);
  const controller=new AbortController();
  await assert.rejects(compressPersonProfile({...args,signal:controller.signal,workerClient:{request:async()=>{controller.abort();return {result};}}}),{name:'AbortError'});
});

test('o200k_base measures actual Chinese tokens on both sides of the profile limit',()=>{
  assert.equal(profileTokenCount({profile:'杭州天气'.repeat(499)}),998);
  assert.equal(profileTokenCount({profile:'杭州天气'.repeat(501)}),1002);
  assert.ok(profileTokenCount({profile:'<|endoftext|>'})>1);
});
