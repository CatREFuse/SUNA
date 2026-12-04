import test from 'node:test';
import assert from 'node:assert/strict';
import {messageOnRight} from '../src/ui/conversation-state.mjs';
test('channel humans stay left and character messages stay right, preserving app conversation direction',()=>{
  const human={sender:{type:'human'}},role={sender:{type:'character'}},system={sender:{type:'system'}};
  for(const channel of ['onebot','qq','weixin']){assert.equal(messageOnRight(human,{channel}),false);assert.equal(messageOnRight(role,{channel}),true);assert.equal(messageOnRight(system,{channel}),false);}
  assert.equal(messageOnRight(human,{channel:'desktop'}),true);assert.equal(messageOnRight(role,{channel:'desktop'}),false);
});
