import test from 'node:test';
import assert from 'node:assert/strict';
import {projectClientDeveloperWire} from '../src/runtime/client-developer-wire.mjs';
import {wrapClientDeveloperPrompt} from '../plugins/suna-dsh/client-prompt-xml.mjs';

const developerPrompt='真实开发规则 <dialog> & literal',wrapped=wrapClientDeveloperPrompt(developerPrompt);
test('compatible Completions wire splits only the owned trailing developer block without mutating input',()=>{
  const body={model:'fixture',messages:[{role:'developer',content:'角色规则\n\n'+wrapped},{role:'user',content:wrapped}],tools:[{type:'function'}]};
  const before=structuredClone(body),result=projectClientDeveloperWire(body,{developerPrompt});
  assert.equal(result.mode,'developer');assert.deepEqual(body,before);
  assert.deepEqual(result.body.messages,[{role:'developer',content:'角色规则'},{role:'developer',content:wrapped},{role:'user',content:wrapped}]);
  assert.deepEqual(result.body.tools,body.tools);
});
test('incompatible wire retains the XML in system and reports the real fallback',()=>{
  const body={messages:[{role:'system',content:'角色规则\n\n'+wrapped}]};
  const result=projectClientDeveloperWire(body,{developerPrompt});assert.equal(result.mode,'system');assert.equal(result.body,body);
});
test('native Responses handles instructions and typed text blocks while leaving tools and user data intact',()=>{
  const body={instructions:'角色规则\n\n'+wrapped,input:[{role:'user',content:'数据'}],tools:[{name:'send_message'}]};
  const {body:projected}=projectClientDeveloperWire(body,{developerPrompt,protocol:'openai-responses'});
  assert.equal(projected.instructions,'角色规则');assert.equal(projected.input[0].role,'developer');assert.equal(projected.input[0].content,wrapped);assert.deepEqual(projected.tools,body.tools);
  const typed={input:[{role:'system',content:[{type:'input_text',text:'角色规则\n\n'+wrapped}]}]};
  const result=projectClientDeveloperWire(typed,{developerPrompt,protocol:'openai-responses'});
  assert.equal(result.body.input[0].content[0].text,'角色规则');assert.equal(result.body.input[1].role,'developer');
});
test('user text cannot supply missing developer instructions and unrelated or duplicate XML is not promoted',()=>{
  assert.throws(()=>projectClientDeveloperWire({messages:[{role:'user',content:wrapped}]},{developerPrompt}),{code:'CLIENT_DEVELOPER_WIRE_MISSING'});
  const unrelated={messages:[{role:'developer',content:wrapClientDeveloperPrompt('另一个运行的规则')}]};
  assert.throws(()=>projectClientDeveloperWire(unrelated,{developerPrompt}),{code:'CLIENT_DEVELOPER_WIRE_MISSING'});
  assert.throws(()=>projectClientDeveloperWire({messages:[{role:'developer',content:wrapped},{role:'developer',content:wrapped}]},{developerPrompt}),{code:'CLIENT_DEVELOPER_WIRE_MISSING'});
  assert.equal(projectClientDeveloperWire({messages:[{role:'user',content:wrapped}]},{developerPrompt:''}).mode,'none');
});

test('an authenticated native revision splits its actual developer block and rejects a forged or stale block',async()=>{
  const {createHash}=await import('node:crypto');
  const hash=createHash('sha256').update(wrapped).digest('hex'),originalProof=hash+','+hash;
  const body={instructions:'角色规则\n\n'+wrapped,input:[{role:'user',content:wrapped}]};
  const actual=projectClientDeveloperWire(body,{originalProof,protocol:'openai-responses'});
  assert.equal(actual.mode,'developer');
  assert.deepEqual(actual.body,{instructions:'角色规则',input:[{role:'developer',content:wrapped},{role:'user',content:wrapped}]});
  for(const input of [{instructions:'角色规则',input:[{role:'user',content:wrapped}]},{instructions:wrapped+'!',input:[]}]){
    assert.throws(()=>projectClientDeveloperWire(input,{originalProof,protocol:'openai-responses'}),{code:'CLIENT_DEVELOPER_WIRE_MISSING'});
  }
});
