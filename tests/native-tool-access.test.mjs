import test from 'node:test';
import assert from 'node:assert/strict';
import {createNativeToolAccess,isNativeToolId} from '../src/core/native-tool-access.mjs';

const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
const request=(overrides={})=>({stage:'before',toolId:'native:read',callId:'call-1',rootCallId:'root-1',argsDigest:'a'.repeat(64),...overrides});
const continuing=(spec,grant,stage='recheck')=>({...spec,stage,leaseId:grant.leaseId,permissionRevision:grant.permissionRevision});
function fixture(t,overrides={}){
  const state={at:1000,enabled:true,allowed:true,revision:7,current:true};
  const checked={enabled:[],permissions:[],current:0};
  const access=createNativeToolAccess({
    isToolEnabled:async id=>{checked.enabled.push(id);return state.enabled;},
    checkPermission:id=>{checked.permissions.push(id);return {allowed:state.allowed,revision:state.revision};},
    assertCurrent:()=>{checked.current++;if(!state.current)throw Error('private stale subject detail');},
    now:()=>state.at,...overrides,
  });
  t.after(()=>access.close());return {access,state,checked};
}
const denied=(result,reason)=>{assert.deepEqual(result,{allowed:false,reason});};

test('a lease is bound to one call and renews for three seconds without changing its nonce',async t=>{
  const {access,state}=fixture(t),spec=request();
  const first=await access.authorize(spec);assert.equal(first.allowed,true);assert.match(first.leaseId,/^[a-f0-9-]{36}$/);assert.equal(first.permissionRevision,7);assert.equal(first.expiresAt,4000);
  state.at=3999;const renewed=await access.authorize(continuing(spec,first));
  assert.deepEqual(renewed,{...first,expiresAt:6999});
  state.at=6998;const finished=await access.authorize(continuing(spec,renewed,'after'));assert.deepEqual(finished,renewed);
  denied(await access.authorize(continuing(spec,renewed)),'NATIVE_AUTH_STALE');
  denied(await access.authorize(continuing(spec,renewed,'after')),'NATIVE_AUTH_STALE');
  denied(await access.authorize(spec),'NATIVE_AUTH_INVALID');
});

test('expiry is inclusive and an expired after consumes the lease permanently',async t=>{
  const {access,state}=fixture(t),spec=request(),grant=await access.authorize(spec);
  state.at=grant.expiresAt;denied(await access.authorize(continuing(spec,grant,'after')),'NATIVE_AUTH_STALE');
  state.at=1001;denied(await access.authorize(continuing(spec,grant)),'NATIVE_AUTH_STALE');
  denied(await access.authorize(spec),'NATIVE_AUTH_INVALID');
});

test('time spent in a pending enabled check cannot renew or finish an expired lease',async t=>{
  for(const stage of ['recheck','after']){
    const entered=deferred(),release=deferred();let hold=false;
    const {access,state}=fixture(t,{isToolEnabled:async()=>{if(hold){entered.resolve();await release.promise;}return true;}});
    const spec=request({callId:'pending-expiry-'+stage}),grant=await access.authorize(spec);state.at=grant.expiresAt-1;hold=true;
    const pending=access.authorize(continuing(spec,grant,stage));await entered.promise;state.at=grant.expiresAt;release.resolve();
    denied(await pending,'NATIVE_AUTH_STALE');hold=false;state.at=1001;
    denied(await access.authorize(continuing(spec,grant)),'NATIVE_AUTH_STALE');
  }
});

test('after consumes before permission, enabled-state and caller-signal denials',async t=>{
  for(const mode of ['permission','disabled','signal']){
    const {access,state}=fixture(t),spec=request({callId:'finish-'+mode}),grant=await access.authorize(spec),abort=new AbortController();
    if(mode==='permission')state.allowed=false;
    if(mode==='disabled')state.enabled=false;
    if(mode==='signal')abort.abort();
    const result=await access.authorize(continuing(spec,grant,'after'),{signal:abort.signal});
    denied(result,mode==='permission'?'NATIVE_PERMISSION_DENIED':mode==='disabled'?'NATIVE_TOOL_DISABLED':'NATIVE_AUTH_REVOKED');
    state.allowed=true;state.enabled=true;
    denied(await access.authorize(continuing(spec,grant)),'NATIVE_AUTH_STALE');
  }
});

test('only one concurrent after can consume a lease',async t=>{
  const entered=deferred(),release=deferred();let hold=false;
  const {access}=fixture(t,{isToolEnabled:async()=>{if(hold){entered.resolve();await release.promise;}return true;}});
  const spec=request(),grant=await access.authorize(spec);hold=true;
  const first=access.authorize(continuing(spec,grant,'after'));await entered.promise;
  const second=access.authorize(continuing(spec,grant,'after'));release.resolve();
  const results=await Promise.all([first,second]);assert.equal(results.filter(result=>result.allowed).length,1);assert.equal(results.filter(result=>result.reason==='NATIVE_AUTH_STALE').length,1);
});

test('a valid nonce cannot be transferred to another tool, call, root call, arguments or permission revision',async t=>{
  const mutations=[{toolId:'native:write'},{callId:'other-call'},{rootCallId:'other-root'},{argsDigest:'b'.repeat(64)},{permissionRevision:8},{leaseId:'invented-lease'}];
  for(const [index,change]of mutations.entries()){
    const {access}=fixture(t),spec=request({callId:'scope-'+index}),grant=await access.authorize(spec);
    denied(await access.authorize({...continuing(spec,grant),...change}),'NATIVE_AUTH_STALE');
  }
});

test('permission revision changes invalidate the old lease even while permission remains allowed',async t=>{
  const {access,state}=fixture(t),spec=request(),grant=await access.authorize(spec);state.revision++;
  denied(await access.authorize(continuing(spec,grant)),'NATIVE_AUTH_STALE');state.revision--;
  denied(await access.authorize(continuing(spec,grant)),'NATIVE_AUTH_STALE');
  const fresh=await access.authorize(request({callId:'fresh-call'}));assert.equal(fresh.allowed,true);
});

test('run revocation is monotonic, aborts its public signal and rejects pending authorization',async t=>{
  const entered=deferred(),release=deferred();
  const {access,checked}=fixture(t,{isToolEnabled:async()=>{entered.resolve();await release.promise;return true;}});
  const pending=access.authorize(request());await entered.promise;access.revoke();assert.equal(access.signal.aborted,true);release.resolve();
  denied(await pending,'NATIVE_AUTH_REVOKED');assert.deepEqual(checked.permissions,[]);
  denied(await access.authorize(request({callId:'late'})),'NATIVE_AUTH_REVOKED');access.revoke();
});

test('already aborted and later aborted parent signals revoke the whole run',async t=>{
  for(const preAborted of [false,true]){
    const parent=new AbortController();if(preAborted)parent.abort();
    const {access}=fixture(t,{signal:parent.signal});
    let spec,grant;if(!preAborted){spec=request();grant=await access.authorize(spec);parent.abort();}
    assert.equal(access.signal.aborted,true);
    denied(await access.authorize(grant?continuing(spec,grant,'after'):request()),'NATIVE_AUTH_REVOKED');
  }
});

test('request cancellation during the asynchronous enabled check cannot issue a lease',async t=>{
  const entered=deferred(),release=deferred(),abort=new AbortController();let hold=true;
  const {access,checked}=fixture(t,{isToolEnabled:async()=>{if(hold){entered.resolve();await release.promise;}return true;}});
  const spec=request(),pending=access.authorize(spec,{signal:abort.signal});await entered.promise;abort.abort();release.resolve();
  denied(await pending,'NATIVE_AUTH_REVOKED');assert.equal(access.signal.aborted,false);assert.deepEqual(checked.permissions,[]);
  hold=false;assert.equal((await access.authorize(spec)).allowed,true,'Canceled check did not reserve a call id or revoke the run');
});

test('close is idempotent and no pending or later check can publish a lease',async t=>{
  const entered=deferred(),release=deferred();
  const {access}=fixture(t,{isToolEnabled:async()=>{entered.resolve();await release.promise;return true;}});
  const pending=access.authorize(request());await entered.promise;access.close();access.close();release.resolve();
  assert.equal(access.signal.aborted,true);denied(await pending,'NATIVE_AUTH_REVOKED');denied(await access.authorize(request()),'NATIVE_AUTH_REVOKED');
});

test('call ids stay spent after completion and concurrent duplicate before checks issue only one lease',async t=>{
  const release=deferred();const {access}=fixture(t,{isToolEnabled:async()=>{await release.promise;return true;}}),spec=request();
  const pending=[access.authorize(spec),access.authorize({...spec})];release.resolve();const results=await Promise.all(pending);
  assert.equal(results.filter(result=>result.allowed).length,1);denied(results.find(result=>!result.allowed),'NATIVE_AUTH_INVALID');
  const grant=results.find(result=>result.allowed);assert.equal((await access.authorize(continuing(spec,grant,'after'))).allowed,true);
  denied(await access.authorize({...spec,rootCallId:'new-root'}),'NATIVE_AUTH_INVALID');
});

test('leases and replay protection are private to a run and cannot be reused by a fresh instance',async t=>{
  const first=fixture(t),second=fixture(t),spec=request(),grant=await first.access.authorize(spec);
  denied(await second.access.authorize(continuing(spec,grant)),'NATIVE_AUTH_STALE');
  const other=await second.access.authorize(spec);assert.equal(other.allowed,true);assert.notEqual(other.leaseId,grant.leaseId);
  assert.equal((await first.access.authorize(continuing(spec,grant,'after'))).allowed,true);
});

test('untrusted identity, raw arguments, accessors and non-plain protocol objects are rejected without callbacks',async t=>{
  const {access,checked}=fixture(t);let getterCalls=0;
  const accessor=request();Object.defineProperty(accessor,'stage',{enumerable:true,get(){getterCalls++;return 'before';}});
  const invalid=[null,[],new Date(),Object.assign(Object.create({foreign:true}),request()),accessor,...['characterId','conversationId','senderId','accountId','workspace','cwd','permission','args','signal'].map(key=>request({[key]:'forged'})),request({[Symbol('identity')]:'forged'}),request({stage:'execute'}),request({toolId:'bash'}),request({callId:''}),request({rootCallId:'root\nother'}),request({argsDigest:'A'.repeat(64)})];
  for(const spec of invalid)denied(await access.authorize(spec),'NATIVE_AUTH_INVALID');
  assert.equal(getterCalls,0);assert.deepEqual(checked,{enabled:[],permissions:[],current:0});
  for(const spec of [request({leaseId:'caller-created'}),request({permissionRevision:7})])denied(await access.authorize(spec),'NATIVE_AUTH_INVALID');
  assert.equal((await access.authorize(Object.assign(Object.create(null),request()))).allowed,true);
  assert.equal(isNativeToolId('native:read'),true);assert.equal(isNativeToolId('read'),false);
});

test('enabled status and current trusted identity are rechecked after the asynchronous boundary',async t=>{
  const entered=deferred(),release=deferred();
  const {access,state,checked}=fixture(t,{isToolEnabled:async()=>{entered.resolve();await release.promise;return true;}});
  const pending=access.authorize(request());await entered.promise;state.current=false;release.resolve();
  denied(await pending,'NATIVE_PERMISSION_DENIED');assert.deepEqual(checked.permissions,[]);
});

test('disabled, denied, malformed revisions and callback failures remain closed and disclose no errors',async t=>{
  for(const permission of [undefined,{allowed:false,revision:7},{allowed:true,revision:-1},{allowed:true,revision:1.5},{allowed:true,revision:NaN},{allowed:true}]){
    const {access}=fixture(t,{checkPermission:()=>permission});denied(await access.authorize(request()),'NATIVE_PERMISSION_DENIED');
  }
  const disabled=fixture(t);disabled.state.enabled=false;denied(await disabled.access.authorize(request()),'NATIVE_TOOL_DISABLED');
  for(const dependency of ['isToolEnabled','checkPermission','assertCurrent']){
    const {access}=fixture(t,{[dependency]:()=>{throw Error('private-token-and-workspace');}});
    const result=await access.authorize(request());denied(result,'NATIVE_PERMISSION_DENIED');assert.equal(JSON.stringify(result).includes('private-'),false);
  }
});

test('authorization responses expose only an opaque lease and revisions, never caller identity or raw permission data',async t=>{
  const secret='private-account-and-workspace';
  const {access}=fixture(t,{checkPermission:()=>({allowed:true,revision:7,secret,workspace:'/private/'+secret})});
  const grant=await access.authorize(request({callId:secret,rootCallId:secret}));
  assert.deepEqual(Object.keys(grant).sort(),['allowed','expiresAt','leaseId','permissionRevision']);assert.equal(JSON.stringify(grant).includes(secret),false);
  access.close();const text=JSON.stringify(access);assert.equal(text.includes(secret),false);assert.equal(text.includes(grant.leaseId),false);
});

test('the default replay budget remains bounded even after earlier leases were consumed',async t=>{
  const {access}=fixture(t);
  for(let index=0;index<128;index++){const spec=request({callId:'bounded-'+index}),grant=await access.authorize(spec);assert.equal(grant.allowed,true);assert.equal((await access.authorize(continuing(spec,grant,'after'))).allowed,true);}
  denied(await access.authorize(request({callId:'overflow'})),'NATIVE_AUTH_INVALID');
});

test('protocol identity cannot change while the enabled check is pending',async t=>{
  const entered=deferred(),release=deferred(),enabled=[],permissions=[];
  const {access}=fixture(t,{isToolEnabled:async id=>{enabled.push(id);entered.resolve();await release.promise;return id==='native:read';},checkPermission:id=>{permissions.push(id);return {allowed:true,revision:7};}});
  const spec=request(),pending=access.authorize(spec);await entered.promise;
  spec.toolId='native:write';spec.callId='mutated-call';spec.rootCallId='mutated-root';spec.argsDigest='b'.repeat(64);release.resolve();
  const result=await pending;
  if(result.allowed){assert.deepEqual(permissions,['native:read'],'An allowed lease must use the exact tool whose enabled status was checked');assert.equal((await access.authorize(continuing(request(),result,'after'))).allowed,true);}
  assert.deepEqual(enabled.slice(0,1),['native:read']);
});

test('a synchronous revoke from the final permission callback cannot publish a lease',async t=>{
  let access;
  access=createNativeToolAccess({isToolEnabled:async()=>true,checkPermission:()=>{access.revoke();return {allowed:true,revision:7};},now:()=>1000});t.after(()=>access.close());
  denied(await access.authorize(request()),'NATIVE_AUTH_REVOKED');assert.equal(access.signal.aborted,true);
});
