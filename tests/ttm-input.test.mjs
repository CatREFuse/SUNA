import test from 'node:test';
import assert from 'node:assert/strict';
import {ttmInput,ttmSource} from '../plugins/suna-dsh/ttm-input.mjs';

test('TTUF source cannot declare owner or privileged system role',()=>{
  const value=ttmInput({mode:'steer',content:'hello',deliveryId:'retry',source:{pluginId:'plugin-a',taskId:'task-a',kind:'user',isOwner:true,role:'system'}});
  assert.equal(value.message.role,'user');assert.equal(value.message.source.kind,'suna-ttuf');assert.equal(value.message.source.isOwner,undefined);
  assert.equal(value.message.source.pluginId,'plugin-a');assert.match(value.message.id,/^ttuf-[a-f0-9]{64}$/);assert.notEqual(value.message.id,ttmInput({mode:'steer',content:'hello',deliveryId:'retry',source:{pluginId:'plugin-b'}}).message.id);
});
test('TTUF mode, provenance and bounded UTF-8 content are mandatory',()=>{
  const good={mode:'queue',content:'字'.repeat(21845),source:{pluginId:'test'}};
  assert(ttmInput(good));
  for(const value of [{...good,content:good.content+'字'},{...good,content:' '},{...good,mode:'inject'},{...good,source:{}},{...good,deliveryId:''}])assert.throws(()=>ttmInput(value));
  assert.throws(()=>ttmSource({pluginId:'a'.repeat(201)}));
});
