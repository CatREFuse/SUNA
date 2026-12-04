import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createNativeToolsTransport} from '../src/runtime/native-tools-transport.mjs';
import {createNativeToolAccess} from '../src/core/native-tool-access.mjs';

const base = () => ({targetId:'owned',generation:'generation',catalogRevision:'client-digest',bridgeCatalogRevision:'bridge-digest',status:'connected',tools:[{id:'native:read',available:true,effectiveEnabled:true}]});
const spec = (overrides={}) => ({stage:'before',toolId:'native:read',callId:'call-1',rootCallId:'call-1',argsDigest:'a'.repeat(64),...overrides});
const event = value => ({type:'native-tool-authorization',requestId:randomUUID(),spec:value});
async function until(check) {const end=Date.now()+2000;while(!check()){if(Date.now()>end)throw new Error('Fixture timed out');await new Promise(resolve=>setTimeout(resolve,2));}}
function fixture(t, options={}) {
  const holder={state:base(),at:10000,posts:[],checks:[],restricted:false};
  const core=createNativeToolAccess({now:()=>holder.at,checkPermission:()=>({allowed:true,revision:2}),isToolEnabled:async()=>true});
  const access=options.access??{signal:core.signal,authorize:async(value,control)=>{holder.checks.push(value);return core.authorize(value,control);}};
  const transport=createNativeToolsTransport({binding:base(),allow:['read'],access,policy:async()=>holder.state,post:async body=>{holder.posts.push(body);},restricted:()=>holder.restricted,now:()=>holder.at,...options});
  t.after(async()=>{await transport.close();core.close();});
  const send=async value=>{const request=event(value);transport.handle(request);await until(()=>holder.posts.some(post=>post.requestId===request.requestId));return holder.posts.find(post=>post.requestId===request.requestId).decision;};
  return {holder,core,access,transport,send};
}

test('private before/recheck/after uses the real Core lease gate and never publishes arguments',async t=>{
  const {holder,send}=fixture(t);
  const granted=await send(spec());assert.equal(granted.allowed,true);assert.equal(granted.permissionRevision,2);
  holder.at+=500;
  const renewed=await send(spec({stage:'recheck',leaseId:granted.leaseId,permissionRevision:2}));assert.equal(renewed.allowed,true);assert.equal(renewed.leaseId,granted.leaseId);assert.equal(renewed.expiresAt,holder.at+3000);
  const finished=await send(spec({stage:'after',leaseId:granted.leaseId,permissionRevision:2}));assert.equal(finished.allowed,true);
  assert.equal((await send(spec({stage:'recheck',leaseId:granted.leaseId,permissionRevision:2}))).allowed,false);
  assert.deepEqual(holder.checks.map(value=>value.stage),['before','recheck','after']);
  assert.ok(holder.posts.every(post=>!('args' in post)&&!('result' in post)));
});

test('a request nonce settles once, including concurrent duplicates',async t=>{
  const {holder,transport}=fixture(t);const request=event(spec());
  transport.handle(request);transport.handle(request);await until(()=>holder.posts.some(post=>post.requestId===request.requestId));transport.handle(request);
  assert.equal(holder.posts.filter(post=>post.requestId===request.requestId).length,1);assert.equal(holder.checks.length,1);
});

test('missing nativeAccess, unknown tools and invalid metadata fail closed without Core invocation',async t=>{
  const {holder,send}=fixture(t,{access:{}});
  assert.equal((await send(spec())).allowed,false);assert.equal(holder.checks.length,0);
  assert.equal((await send(spec({toolId:'native:bash'}))).allowed,false);
  assert.equal((await send({...spec(),args:{token:'fixture-private-argument'}})).reason,'NATIVE_AUTH_REQUEST_INVALID');
  assert.equal(JSON.stringify(holder.posts).includes('fixture-private-argument'),false);
});

test('lease renewal cannot substitute another tool, call, root, digest or revision',async t=>{
  const {send,holder}=fixture(t);const granted=await send(spec());
  for(const delta of [{callId:'other'},{rootCallId:'other'},{argsDigest:'b'.repeat(64)},{permissionRevision:3},{toolId:'native:bash'}])assert.equal((await send(spec({stage:'recheck',leaseId:granted.leaseId,permissionRevision:2,...delta}))).allowed,false);
  assert.equal(holder.checks.length,1);
});

test('expired leases are released and never resurrected by renewal',async t=>{
  const {send,holder}=fixture(t);const granted=await send(spec());holder.at+=3001;
  assert.equal((await send(spec({stage:'recheck',leaseId:granted.leaseId,permissionRevision:2}))).reason,'NATIVE_AUTH_EXPIRED');
  assert.deepEqual(holder.checks.map(value=>value.stage),['before','after']);
});

test('policy disable immediately revokes native scope, releases leases and never cancels ordinary Run',async t=>{
  const {send,holder,transport}=fixture(t);await send(spec());
  holder.state={...holder.state,tools:[{id:'native:read',available:true,effectiveEnabled:false}]};transport.policyChanged(holder.state);
  await until(()=>holder.posts.some(post=>post.action==='revoke'));assert.equal(transport.revoked,true);
  assert.equal((await send(spec({callId:'call-2',rootCallId:'call-2'}))).allowed,false);
  assert.ok(holder.posts.every(post=>post.action===undefined||post.action==='revoke'));
  await until(()=>holder.checks.some(value=>value.stage==='after'));
});

test('generation/catalog replacement rejects stale authorization before consulting Core',async t=>{
  const {send,holder}=fixture(t);holder.state={...holder.state,generation:'replacement'};
  assert.equal((await send(spec())).allowed,false);assert.equal(holder.checks.length,0);assert.ok(holder.posts.some(post=>post.action==='revoke'));
});

test('revocation while Core authorization awaits cannot send a late allow',async t=>{
  let finish;const controller=new AbortController();
  const {send,holder}=fixture(t,{access:{signal:controller.signal,authorize:async()=>new Promise(resolve=>finish=resolve)}});
  const pending=send(spec());await until(()=>finish);controller.abort();
  finish({allowed:true,leaseId:randomUUID(),permissionRevision:2,expiresAt:13000});
  assert.equal((await pending).allowed,false);assert.equal(holder.posts.some(post=>post.decision?.allowed),false);assert.ok(holder.posts.some(post=>post.action==='revoke'));
});

test('authorization deadline denies an unresponsive callback and preserves one-settlement semantics',async t=>{
  const {send,holder}=fixture(t,{timeoutMs:20,access:{authorize:async()=>new Promise(()=>{})}});
  assert.equal((await send(spec())).reason,'NATIVE_AUTH_TIMEOUT');assert.equal(holder.posts.filter(post=>post.decision).length,1);
});

test('restricted authority and malformed/oversized lease decisions never reach allowed replies',async t=>{
  const {send,holder}=fixture(t,{access:{authorize:async()=>({allowed:true,leaseId:randomUUID(),permissionRevision:2,expiresAt:999999,args:'secret'})}});
  assert.equal((await send(spec())).reason,'NATIVE_AUTH_DECISION_INVALID');holder.restricted=true;
  assert.equal((await send(spec({callId:'second'}))).allowed,false);assert.equal(JSON.stringify(holder.posts).includes('secret'),false);
});

test('close shares completion, aborts pending authority and does not add RPCs to legacy text-only Runs',async t=>{
  const posts=[];const transport=createNativeToolsTransport({post:async body=>posts.push(body)});
  const first=transport.close();assert.equal(first,transport.close());await first;assert.deepEqual(posts,[]);
  const {send,holder,transport:running}=fixture(t);await send(spec());const closed=running.close();assert.equal(closed,running.close());await closed;
  assert.equal(holder.posts.filter(post=>post.action==='revoke').length,1);
});
