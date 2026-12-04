import test from 'node:test';
import assert from 'node:assert/strict';
import {createEphemeralImageRelay} from '../src/runtime/ephemeral-images.mjs';
import {wrapClientDeveloperPrompt} from '../plugins/suna-dsh/client-prompt-xml.mjs';

test('trusted developer leases remain isolated across runs, cancellation and auxiliary calls',async t=>{
  const wires=[];
  const relay=await createEphemeralImageRelay({baseURL:'https://fixture.invalid/v1',apiKey:'fixture-only',fetchImpl:async(_url,options)=>{wires.push(JSON.parse(options.body));return new Response('data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});}});
  t.after(()=>relay.close());
  const post=(url,body,headers={})=>fetch(relay.endpoint+url,{method:'POST',headers:{authorization:'Bearer '+relay.token,'content-type':'application/json',...headers},body:JSON.stringify(body)});
  const controllers={a:new AbortController(),b:new AbortController()};
  for(const key of ['a','b']){
    const lease=relay.prepare({contextId:`ctx-${key}`,provider:'provider',model:'model',developerPrompt:`PRIVATE_${key}`,signal:controllers[key].signal});
    const result=await post('/control/start',{leaseId:lease.id,contextId:`ctx-${key}`,provider:'provider',model:'model',runId:key,sessionId:`session-${key}`,inputModalities:['text']});assert.equal(result.status,200);await result.body.cancel();
  }
  const dispatch=async(key,developer,purpose='conversation',role='developer')=>{
    const result=await post('/v1/chat/completions',{model:'model',messages:[{role,content:`SYSTEM_${key}\n\n`+wrapClientDeveloperPrompt(developer)},{role:'user',content:wrapClientDeveloperPrompt('PRIVATE_a')}],tools:[]},{'x-suna-run':key,'x-suna-session':`session-${key}`,'x-suna-purpose':purpose});await result.text();return result.status;
  };
  assert.equal(await dispatch('a','PRIVATE_a'),200);assert.equal(wires[0].messages[1].role,'developer');
  const before=wires.length;assert.notEqual(await dispatch('a','PRIVATE_b'),200);assert.equal(wires.length,before);
  assert.equal(await dispatch('a','PRIVATE_b','auxiliary','system'),200);assert.equal(wires.at(-1).messages.length,2);assert.ok(!JSON.stringify(wires.at(-1)).includes('SYSTEM_a\n\n<dev-prompt>\nPRIVATE_a'));
  controllers.a.abort();assert.equal(await dispatch('a','PRIVATE_a'),410);
  assert.equal(await dispatch('b','PRIVATE_b'),200);assert.equal(wires.at(-1).messages[1].content,wrapClientDeveloperPrompt('PRIVATE_b'));
  controllers.b.abort();assert.equal(await dispatch('b','PRIVATE_b'),410);
});
