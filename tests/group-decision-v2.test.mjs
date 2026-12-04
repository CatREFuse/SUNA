import test from 'node:test';import assert from 'node:assert/strict';
import {decideGroupParticipation} from '../src/core/group-decision.mjs';
const message=(id='trigger',sequence=1)=>({id,sequence,conversationId:'group',sender:{type:'human',id:'u',name:'User'},text:'公开消息',blocks:[{type:'image',url:'file:///private-image',alt:'图片说明'}],privateMemory:'PRIVATE_MEMORY'});
const input=()=>({conversationId:'group',batchId:'batch',sourceMessages:[message()],candidates:[{characterId:'a',name:'Role A',sourceIds:['trigger']},{characterId:'b',name:'Role B',sourceIds:['trigger']}],decisionWindow:{anchorMessageId:'trigger',upperSequence:1,messages:[message()]}});
const valid=()=>({decisions:[{characterId:'a',shouldReply:true,reason:'成员向本角色提问',resolvedReferences:[{expression:'你',referent:'Role A',messageIds:['trigger']}]},{characterId:'b',shouldReply:false,reason:'没有向本角色提问',resolvedReferences:[]}]});

test('Channel wire makes one request and contains only the explicit complete public window',async()=>{
 let calls=0;const args=input();args.history=[{id:'internal',sender:{type:'system'},conversationId:'elsewhere'}];
 const decision=await decideGroupParticipation({...args,workerClient:{request:async request=>{
  calls++;const payload=JSON.parse(request.messages[1].content);
  assert.equal(payload.decisionWindow.messages.length,1);assert.equal(payload.history,undefined);assert.equal(payload.sourceMessages,undefined);
  assert.doesNotMatch(request.messages[1].content,/PRIVATE_MEMORY|file:\/\/\/private-image|internal/);assert.match(request.messages[1].content,/图片说明/);
  assert.equal(request.responseFormat.json_schema.strict,true);assert.doesNotMatch(JSON.stringify(request.responseFormat),/uniqueItems/);
  return {result:valid()};
 }}});
 assert.equal(calls,1);assert.deepEqual(decision.characterIds,['a']);assert.deepEqual(decision.decisions,valid().decisions);
});

test('all invalid decisions fail after one request without selecting an executable role',async t=>{
 const changes={missing:r=>r.decisions.pop(),duplicate:r=>r.decisions[1].characterId='a',outside:r=>r.decisions[0].characterId='foreign',extra:r=>r.extra=true,itemExtra:r=>r.decisions[0].tool='bash',nonBoolean:r=>r.decisions[0].shouldReply=1,emptyReason:r=>r.decisions[0].reason='',longReason:r=>r.decisions[0].reason='x'.repeat(241),controlReason:r=>r.decisions[0].reason='x\u0000y',longExpression:r=>r.decisions[0].resolvedReferences[0].expression='x'.repeat(121),longReferent:r=>r.decisions[0].resolvedReferences[0].referent='x'.repeat(241),foreignReference:r=>r.decisions[0].resolvedReferences[0].messageIds=['foreign'],duplicateReference:r=>r.decisions[0].resolvedReferences[0].messageIds=['trigger','trigger'],tooManyReferences:r=>r.decisions[0].resolvedReferences=Array.from({length:17},()=>({expression:'x',referent:'y',messageIds:[]}))};
 for(const [name,change] of Object.entries(changes))await t.test(name,async()=>{
  let calls=0;const result=valid();change(result);
  await assert.rejects(decideGroupParticipation({...input(),workerClient:{request:async()=>{calls++;return {result};}}}));assert.equal(calls,1);
 });
});

test('oversized full windows fail before a request and cancellation never accepts a late result',async()=>{
 const args=input();args.decisionWindow.messages[0].text='x'.repeat(40000);let calls=0;
 await assert.rejects(decideGroupParticipation({...args,workerClient:{request:async()=>{calls++;}}}),{code:'GROUP_DECISION_INPUT_LIMIT'});assert.equal(calls,0);
 const controller=new AbortController();let resolve,seen;
 const pending=decideGroupParticipation({...input(),signal:controller.signal,workerClient:{request:request=>{seen=request;return new Promise(done=>resolve=done);}}});
 await Promise.resolve();controller.abort(Object.assign(new Error('cancelled'),{code:'EXPLICIT_CANCEL'}));await assert.rejects(pending,{code:'EXPLICIT_CANCEL'});assert.equal(seen.signal.aborted,true);resolve({result:valid()});
});

test('nullable reply source uses only the current candidate batch and keeps participation on absent or invalid evidence', async () => {
 const channel = input();
 channel.sourceMessages.push(message('other-role-source', 2));
 channel.decisionWindow = { anchorMessageId: 'trigger', upperSequence: 2,
  messages: [message('history-only', 0), ...channel.sourceMessages] };
 channel.candidates[1].sourceIds = ['other-role-source'];
 const result = valid();
 result.decisions[1].shouldReply = true;
 result.decisions[1].replySourceId = 'trigger';
 const workerClient = { request: async request => {
  const schema = request.responseFormat.json_schema.schema.properties.decisions.items;
  assert(schema.required.includes('replySourceId'));
  assert.deepEqual(schema.properties.replySourceId.type, ['string', 'null']);
  return { result };
 } };
 for(const [given,expected] of [['trigger','trigger'],['history-only',null],['other-role-source',null],['123445',null],[null,null]]){
  result.decisions[0].replySourceId = given;
  const decision = await decideGroupParticipation({ ...channel, workerClient });
  assert.deepEqual(decision.characterIds, ['a','b']);
  assert.equal(decision.decisions[0].replySourceId, expected);
  assert.equal(decision.decisions[1].replySourceId, null);
 }
 delete result.decisions[0].replySourceId;
 const legacy = await decideGroupParticipation({ ...channel, workerClient });
 assert.deepEqual(legacy.characterIds, ['a','b']);
 assert.equal(legacy.decisions[0].replySourceId, undefined);
});
