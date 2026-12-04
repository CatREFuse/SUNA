import test from 'node:test';
import assert from 'node:assert/strict';
import {browserUrl,browserBounds,conversationKey} from '../desktop/browser-policy.mjs';

test('browser navigation accepts only credential-free HTTP(S) and normalizes address input',()=>{
  assert.equal(browserUrl('example.com/path',{input:true}),'https://example.com/path');
  assert.equal(browserUrl('http://127.0.0.1:4567/path'),'http://127.0.0.1:4567/path');
  for(const url of ['javascript:alert(1)','data:text/html,hi','file:///tmp/a','ftp://example.com','about:blank','blob:https://example.com/a','https://user:pass@example.com','https://example.com/\nabc'])assert.throws(()=>browserUrl(url));
  assert.throws(()=>browserUrl('javascript:alert(1)',{input:true}));
});
test('app HTTP endpoints and loopback aliases are excluded',()=>{
  const deniedOrigins=['http://127.0.0.1:4261','http://localhost:4260'];
  for(const url of ['http://127.0.0.1:4261/api/bootstrap','http://localhost:4261','http://[::1]:4261','https://127.0.0.1:4261','http://127.0.0.1:4260','http://127.4.2.1:4261','http://[::ffff:127.0.0.1]:4261','http://0.0.0.0:4261','http://alias.localhost:4261'])assert.throws(()=>browserUrl(url,{deniedOrigins}));
  assert.equal(browserUrl('http://127.0.0.1:4567',{deniedOrigins}),'http://127.0.0.1:4567/');
});
test('view bounds stay inside parent content coordinates and reject invalid sizes',()=>{
  assert.deepEqual(browserBounds({x:600,y:100,width:500,height:700},[1000,600]),{x:600,y:100,width:400,height:500});
  assert.deepEqual(browserBounds({x:50,y:20,width:100,height:100},[1000,600],2),{x:100,y:40,width:200,height:200});
  for(const bounds of [null,{x:0,y:0,width:NaN,height:50},{x:990,y:0,width:50,height:100},{x:0,y:0,width:10,height:10},{x:0,y:0,width:-1,height:200}])assert.equal(browserBounds(bounds,[1000,600]),null);
});
test('conversation partition identity rejects missing or malformed values',()=>{
  assert.equal(conversationKey('conv_a-1'),'conv_a-1');
  for(const id of ['',null,{},'a\nb',' '.repeat(2),'a'.repeat(201)])assert.throws(()=>conversationKey(id));
});
