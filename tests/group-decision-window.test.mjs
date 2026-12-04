import test from 'node:test';import assert from 'node:assert/strict';
import {selectGroupDecisionWindow} from '../src/core/group-decision-window.mjs';
const message=(sequence,extra={})=>({id:`m${sequence}`,sequence,conversationId:'g',text:`message ${sequence}`,sender:{type:'human',id:'u'},...extra});
test('window retains exactly 16 before earliest anchor and every subsequent public message beyond 64',()=>{
  const rows=Array.from({length:120},(_,i)=>message(i+1));
  const window=selectGroupDecisionWindow(rows,{conversationId:'g',anchorIds:['m25','m50'],upperSequence:110});
  assert.equal(window.anchorMessageId,'m25');assert.equal(window.messages[0].id,'m9');assert.equal(window.messages.at(-1).id,'m110');assert.equal(window.messages.length,102);
  assert.notEqual(window.messages[0],rows[8]);window.messages[0].text='changed';assert.equal(rows[8].text,'message 9');
});
test('history admits public manual messages but excludes foreign/internal/failed/future rows',()=>{
  const rows=[message(1,{dispatchEligible:false}),message(2,{conversationId:'other'}),message(3,{source:{internal:true}}),message(4,{status:'failed'}),message(5,{sender:{type:'character',id:'role'},source:{type:'manual'}}),message(6),message(7)];
  assert.deepEqual(selectGroupDecisionWindow(rows,{conversationId:'g',anchorIds:['m6'],upperSequence:6}).messages.map(m=>m.id),['m1','m5','m6']);
});
test('missing and foreign anchors, malformed windows and ambiguous identities fail explicitly',()=>{
  for(const rows of [[],[message(1,{conversationId:'other'})],[message(1),message(2,{id:'m1'})],[message(1),message(1,{id:'different'})]])assert.throws(()=>selectGroupDecisionWindow(rows,{conversationId:'g',anchorIds:['m1'],upperSequence:3}),{code:'GROUP_DECISION_INPUT'});
  assert.throws(()=>selectGroupDecisionWindow([message(1)],{conversationId:'g',anchorIds:[],upperSequence:3}),{code:'GROUP_DECISION_INPUT'});
});
