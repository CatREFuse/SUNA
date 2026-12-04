import test from 'node:test';
import assert from 'node:assert/strict';
import {host,tick,message} from './timeline-render-host.mjs';
const owner={type:'human',id:'local-owner',name:'你'};
function labels(node){return [...(node.props?.class?.includes('outgoing-status-line')?[node.text]:[]),...(node.children??[]).flatMap(labels)];}
test('only the latest manual send has an in-flow receipt across persistence, admission, failure and conversation switch',async t=>{
 const first=message('first',{sender:owner}),latest=message('pending',{sender:owner,renderKey:'req',localPending:true,localStatus:'sending'});
 const f=await host(t,{messages:[first,latest]});assert.deepEqual(labels(f.root),['发送中']);
 f.props.messages[1]=message('durable',{sender:owner,renderKey:'req'});await tick();assert.deepEqual(labels(f.root),['已发送']);
 f.props.messages[1]={...f.props.messages[1],recipientReadAt:'2026-11-23T00:00:00Z'};await tick();assert.deepEqual(labels(f.root),['已读']);
 f.props.messages.push(message('err',{sender:owner,status:'failed'}));await tick();assert.deepEqual(labels(f.root),[]);
 f.props.conversation={...f.props.conversation,id:'b'};await tick();assert.deepEqual(labels(f.root),[]);
});
test('channel manual sends use platform delivery and never local read state; automatic messages do not steal the label',async t=>{
 const role={id:'role',type:'character',name:'角色'},manual=message('manual',{sender:role,source:{type:'manual',actorId:'local-owner'},status:'accepted',recipientReadAt:'local'});
 const f=await host(t,{conversation:{id:'a',kind:'direct',channel:'qq',participantIds:['role']},messages:[manual,message('auto',{sender:role})]});
 assert.deepEqual(labels(f.root),['发送中']);f.props.messages[0]={...manual,status:'delivered'};await tick();assert.deepEqual(labels(f.root),['已发送']);
});
test('private display receipt has its own deadline and never grants a runtime or a QQ read receipt',async()=>{
 const {outgoingStatus,privateDisplayReadAt}=await import('../src/ui/outgoing-message-status.mjs');
 const createdAt='2026-11-25T01:00:00.000Z',at=Date.parse(createdAt);
 for(const channel of ['desktop','qq']){
  const conversation={kind:'direct',channel},human=channel==='desktop'?owner:{id:'peer',type:'human'};
  const saved=message('saved',{sender:human,createdAt,...(channel==='qq'?{externalId:'42'}:{})});
  assert.equal(privateDisplayReadAt(saved,conversation),at+2000);
  assert.equal(outgoingStatus(saved,undefined,conversation,at+1999),'已发送');
  assert.equal(outgoingStatus(saved,undefined,conversation,at+2000),'已读');
  const next={...saved,createdAt:new Date(at+1200).toISOString()};
  assert.equal(outgoingStatus(next,undefined,conversation,at+2200),'已发送');
  assert.equal(outgoingStatus(saved,undefined,conversation,at+2200),'已读');
  assert.equal(outgoingStatus({...saved,status:'failed'},undefined,conversation,at+3000),'');
  assert.equal(saved.roleReadAt,undefined);assert.equal(saved.recipientReadAt,undefined);
 }
});

test('private processing appears at read + 500ms only for outstanding input in the selected conversation',async()=>{
 const {privateProcessingInput}=await import('../src/ui/outgoing-message-status.mjs');
 const createdAt='2026-11-25T01:00:00Z',at=Date.parse(createdAt);
 for(const channel of ['desktop','onebot']){
  const conversation={id:'a',kind:'direct',channel,participantIds:['r']};
  const saved=message('saved',{sender:channel==='desktop'?owner:{id:'peer',type:'human'},createdAt,externalId:channel==='onebot'?'123':undefined});
  const input={status:'queued',messageId:saved.id,characterId:'r',conversationId:'a'};
  const check=(delta,overrides={})=>privateProcessingInput({message:saved,conversation,input,activity:[],now:at+delta,...overrides});
  assert.equal(check(2499),undefined);
  assert.equal(check(2500),input);
  assert.equal(check(5000,{message:{...saved,id:'new'}}),undefined);
  assert.equal(check(5000,{conversation:{...conversation,id:'b'}}),undefined);
  for(const status of ['failed','cancelled','unknown','unconsumed','admitted'])
   assert.equal(check(5000,{input:{...input,status,runId:'ended'}}),undefined);
  const busy={...input,status:'admitted',runId:'live'};
  assert.equal(check(5000,{input:busy,activity:[{runId:'live',characterId:'r'}]}),busy);
  assert.equal(check(5000,{input:undefined}),undefined);
 }
});

test('an already visible private input keeps the same capsule across optimistic steer and receipt replacement',async t=>{
 const first=message('old',{sender:owner}),now=new Date().toISOString();
 const direct={id:'d1',requestId:'one',messageId:'old',conversationId:'a',characterId:'r',strategy:'steer',status:'queued',createdAt:now,updatedAt:now};
 const f=await host(t,{messages:[first],conversation:{id:'a',kind:'direct',channel:'desktop',participantIds:['r']},
   privateInputBatch:true,directInputs:[direct],characters:[{id:'r',name:'角色'}]});
 const find=node=>String(node.props?.class??'').split(' ').includes('timeline-status')?node:(node.children??[]).map(find).find(Boolean);
 const capsule=find(f.root);assert.ok(capsule);
 f.props.messages.push(message('new',{sender:owner,createdAt:now,localPending:true}));await tick();assert.equal(find(f.root),capsule);
 f.props.messages[1]={...f.props.messages[1],localPending:false};f.props.directInputs.push({...direct,id:'d2',requestId:'two',messageId:'new'});await tick();
 assert.equal(find(f.root),capsule);
 f.props.directInputs=f.props.directInputs.map(input=>({...input,status:'cancelled'}));await tick();assert.equal(find(f.root),undefined);
 f.props.conversation={...f.props.conversation,id:'other'};await tick();assert.equal(find(f.root),undefined);
});

test('read fade uses the existing footer once; refresh, history, navigation and reduced motion do not replay it',async t=>{
 for(const reduced of [false,true]){
  const old=message('one',{sender:owner}),f=await host(t,{messages:[old],reduced});
  const footer=f.api().element.querySelector('.outgoing-status-line');
  const calls=[];footer.animate=(frames,timing)=>{calls.push({frames,timing});return {cancel(){}}};
  f.props.messages[0]={...old,recipientReadAt:'read'};await tick();
  assert.equal(f.api().element.querySelector('.outgoing-status-line'),footer);
  assert.equal(calls.length,reduced?0:1);
  if(!reduced)assert.deepEqual(calls.map(x=>[x.frames[0].opacity,x.frames[1].opacity,x.timing.duration]),[[0.18,1,160]]);
  f.props.active=false;await tick();f.props.active=true;await tick();
  f.props.messages[0]={...f.props.messages[0]};await tick();assert.equal(calls.length,reduced?0:1);
  f.props.conversation={...f.props.conversation,id:'b'};f.props.messages=[{...old,conversationId:'b',recipientReadAt:'earlier'}];await tick();
  assert.equal(calls.length,reduced?0:1);
 }
});
